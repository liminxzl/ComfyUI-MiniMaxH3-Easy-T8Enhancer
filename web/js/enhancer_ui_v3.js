import { app } from "/scripts/app.js";

const NODE_ID = "MiniMaxH3EasyLocalPromptOptimizer";
// 合并版节点（提示词扩写 + 视频生成一体）用的是同一个按钮和回填逻辑。
const UNIFIED_NODE_ID = "MiniMaxH3EasyUnifiedPromptToVideo";
const NODE_IDS = [NODE_ID, UNIFIED_NODE_ID];
const BUTTON_NAME = "▶ 运行提示词优化";
const BUTTON_TOOLTIP = "只提交本节点；不会运行下游视频生成";
const BUSY_LABEL = "⏳ 正在优化提示词（只跑本节点）…";
const MENU_LABEL = "▶ 只运行提示词优化（不跑下游视频）";

function fitNode(node) {
    const size = node.computeSize?.();
    if (size) {
        node.size[0] = Math.max(node.size[0], size[0]);
        node.size[1] = Math.max(node.size[1], size[1]);
    }
}

function isOptimizer(node) {
    if (!node) return false;
    const t = node.type || node.comfyClass;
    return NODE_IDS.includes(t);
}

function syncDownstreamEasyNode(optimizerNode, optimizedPrompt) {
    if (!app.graph?._nodes || !optimizerNode.outputs) return;

    // Find link ID for the optimized_prompt output. 旧节点固定是 slot 0；
    // 合并节点的 slot 0 是 model，必须按名字定位，否则会把权重当提示词塞下去。
    let outSlot = null;
    const named = optimizerNode.outputs.find((o) => o.name === "optimized_prompt");
    if (named) {
        outSlot = named;
    } else if ((optimizerNode.type || optimizerNode.comfyClass) === NODE_ID) {
        outSlot = optimizerNode.outputs[0];
    }
    if (!outSlot || !outSlot.links || outSlot.links.length === 0) return;

    for (const linkId of outSlot.links) {
        const link = app.graph.links?.[linkId];
        if (!link) continue;
        const targetNode = app.graph.getNodeById(link.target_id);
        if (!targetNode) continue;

        // If downstream is MiniMaxH3Easy
        if (targetNode.type === "MiniMaxH3Easy" || targetNode.comfyClass === "MiniMaxH3Easy") {
            const promptWidget = targetNode.widgets?.find((w) => w.name === "prompt");
            if (promptWidget) {
                promptWidget.value = optimizedPrompt;
                if (promptWidget._state) promptWidget._state.value = optimizedPrompt;
            }

            // Sync with Easy's custom rich editor if present
            if (targetNode.__h3Editor) {
                targetNode.__h3Editor.innerText = optimizedPrompt;
            }
            if (targetNode.properties) {
                targetNode.properties.minimax_h3_prompt_reference_doc = {
                    version: 1,
                    text: optimizedPrompt,
                    parts: [{ type: "text", text: optimizedPrompt }]
                };
            }

            targetNode.setDirtyCanvas?.(true, true);
        }
    }
}

/**
 * Submit the graph with an explicit `partial_execution_targets` list.
 *
 * The ComfyUI server only executes the OUTPUT nodes named in that list, so
 * passing this node's id makes it the sole output of the run: the media loader
 * and the optimizer execute, everything downstream is pruned.
 *
 * We post the prompt ourselves instead of going through `app.queuePrompt(...)`
 * because the third argument of that helper has changed shape across frontend
 * versions (`queueNodeIds` array -> options object), and when it is not
 * understood the call silently degrades to a full-workflow run.
 */
async function submitOptimizerOnly(node) {
    const built = await app.graphToPrompt();
    const graph = built?.output ?? built?.prompt ?? built;
    if (!graph || typeof graph !== "object" || Object.keys(graph).length === 0) {
        throw new Error("拿不到可提交的图（graphToPrompt 返回空）");
    }

    const clientId = app.api?.clientId ?? app.clientId ?? "";

    // 只跑本节点的话，接在 optimized_prompt 上的下游节点（SaveText /
    // ShowText 之类）不会执行，界面上就"看不到提示词"。
    // 把这些直接下游一起列进目标，让它们照常跑出预览/存档文件。
    const targets = [String(node.id)];
    const promptSlot = (node.outputs || []).findIndex((o) => o.name === "optimized_prompt");
    if (promptSlot >= 0) {
        const outLinks = node.outputs[promptSlot].links || [];
        for (const linkId of outLinks) {
            const link = app.graph?.links?.[linkId] ?? app.graph?.links?.get?.(linkId);
            const targetId = link?.target_id ?? link?.targetId;
            if (targetId != null && !targets.includes(String(targetId))) {
                targets.push(String(targetId));
            }
        }
    }
    if (targets.length > 1) {
        console.log("[Easy-T8Enhancer] 一并执行提示词下游节点:", targets.slice(1));
    }

    const payload = {
        client_id: clientId,
        prompt: graph,
        partial_execution_targets: targets,
    };
    // 合并节点的 run() 同时负责扩写与生成，必须告诉它"这次只扩写"。
    // 标记走 extra_data 隐藏通道，不塞进 inputs，避免改变节点签名 / 打乱参数对齐。
    const extraPngInfo = (built?.workflow) ? { workflow: built.workflow } : {};
    if ((node.type || node.comfyClass) === UNIFIED_NODE_ID) {
        extraPngInfo.optimizer_only = true;
    }
    payload.extra_data = { extra_pnginfo: extraPngInfo };

    const response = await fetch("/prompt", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
    });
    const text = await response.text();
    if (!response.ok) {
        let detail = text;
        try {
            const parsed = JSON.parse(text);
            detail = parsed?.error?.message || parsed?.error?.details || text;
        } catch (_) { /* keep raw text */ }
        throw new Error(detail);
    }
    try {
        return JSON.parse(text);
    } catch (_) {
        return {};
    }
}

async function runOptimizerOnly(node, runWidget) {
    const optimizedTextWidget = node.widgets?.find((w) => w.name === "optimized_text");
    const previousText = optimizedTextWidget?.value;
    // The node reuses `optimized_text` verbatim when it is non-empty, so clear
    // it first to force a real model call.
    if (optimizedTextWidget) optimizedTextWidget.value = "";

    const previousLabel = runWidget?.label;
    if (runWidget) runWidget.label = BUSY_LABEL;
    node.setDirtyCanvas?.(true, true);

    try {
        const info = await submitOptimizerOnly(node);
        console.log(
            "[Easy-T8Enhancer] submitted partial execution",
            { nodeId: String(node.id), prompt_id: info?.prompt_id },
        );
    } catch (error) {
        if (optimizedTextWidget && !optimizedTextWidget.value) {
            optimizedTextWidget.value = previousText;
        }
        console.error("[Easy-T8Enhancer] prompt optimization failed:", error);
        alert("只运行提示词优化失败：\n" + (error?.message ?? error));
    } finally {
        if (runWidget) runWidget.label = previousLabel ?? BUTTON_NAME;
        node.setDirtyCanvas?.(true, true);
    }
}

function addRunButton(node) {
    if (!isOptimizer(node) || !node.widgets) return;
    const existing = node.widgets.find((w) => w.type === "button" && w.name === BUTTON_NAME);
    if (existing) {
        // Workflows saved by older builds serialized the tooltip as the button's
        // value, which then overrides the label on load. Pin it back.
        existing.value = BUTTON_NAME;
        existing.label = BUTTON_NAME;
        return;
    }

    let queuing = false;
    const runWidget = node.addWidget(
        "button",
        BUTTON_NAME,
        BUTTON_NAME,
        async () => {
            if (queuing) return;
            queuing = true;
            try {
                await runOptimizerOnly(node, runWidget);
            } finally {
                queuing = false;
            }
        },
        { serialize: false },
    );
    runWidget.label = BUTTON_NAME;
    runWidget.tooltip = BUTTON_TOOLTIP;
    runWidget.serializeValue = () => undefined;
    // ComfyUI 新版不认 addWidget 的 { serialize: false }，按钮会被写进
    // widgets_values 末尾，导致工作流多出一项。这里直接钉死属性。
    runWidget.serialize = false;
    runWidget.serializeValue = () => undefined;
    fitNode(node);
    node.setDirtyCanvas?.(true, true);
}

/** Second entry point: right-click the node -> menu item. */
function patchContextMenu() {
    if (patchContextMenu.done) return;
    const proto = globalThis.LiteGraph?.LGraphNode?.prototype;
    if (!proto) return;
    patchContextMenu.done = true;

    const original = proto.getExtraMenuOptions;
    proto.getExtraMenuOptions = function (canvas, options) {
        original?.apply(this, arguments);
        if (!isOptimizer(this)) return;
        options.push({
            content: MENU_LABEL,
            callback: async () => {
                const runWidget = this.widgets?.find((w) => w.name === BUTTON_NAME);
                await runOptimizerOnly(this, runWidget);
            },
        });
    };
}

// ---------------------------------------------------------------------------
// 分辨率 → 宽高联动（仅合并节点）
//
// 后端 comfy_extras/nodes_minimax_h3.py 的真实算法：
//   megapixels 按档位取（360P=0.2 … 1080P=2.0）
//   scale = sqrt(megapixels*1024*1024 / (ratioW*ratioH))
//   宽 = align32(ratioW*scale)、高 = align32(ratioH*scale)，CANVAS_MULTIPLE=32
// resolution="custom" 时后端直接读 width/height。
// ---------------------------------------------------------------------------
const CANVAS_MULTIPLE = 32;
const RESOLUTION_MEGAPIXELS = {
    "360P": 0.2, "416P": 0.3, "480P": 0.4, "540P": 0.5, "640P": 0.7,
    "720P": 0.9, "768P": 1.0, "832P": 1.2, "928P": 1.5, "1024P": 1.8, "1080P": 2.0,
};
const ASPECT_RATIO_PAIRS = {
    "1:1": [1, 1], "2:3": [2, 3], "3:2": [3, 2], "3:4": [3, 4], "4:3": [4, 3],
    "9:16": [9, 16], "16:9": [16, 9], "21:9": [21, 9],
};

function alignCanvasDimension(value) {
    return Math.max(CANVAS_MULTIPLE, Math.round(value / CANVAS_MULTIPLE) * CANVAS_MULTIPLE);
}

function computeCanvasSize(resolution, aspectRatio) {
    const megapixels = RESOLUTION_MEGAPIXELS[resolution];
    const ratio = ASPECT_RATIO_PAIRS[aspectRatio] || ASPECT_RATIO_PAIRS["16:9"];
    if (!megapixels) return null; // custom 或未知档位：保留用户手填值
    const totalPixels = megapixels * 1024 * 1024;
    const scale = Math.sqrt(totalPixels / (ratio[0] * ratio[1]));
    return [alignCanvasDimension(ratio[0] * scale), alignCanvasDimension(ratio[1] * scale)];
}

function getNodeWidget(node, name) {
    return node?.widgets?.find((w) => w.name === name);
}

function writeWidgetValue(widget, value) {
    if (!widget || widget.value === value) return;
    widget.value = value;
    // 新版前端把真实值放在 _state 里，老版直接读 value
    if (widget._state) widget._state.value = value;
}

// 把扩写结果写进 optimized_text 并刷新显示。
// 新版前端的 multiline STRING 是 DOM textarea：只改 value 不会刷新屏幕，
// 必须同时同步 _state / element，否则「值写进去了但看不见」。
function applyOptimizedPrompt(node, text) {
    if (!node || !text) return false;
    const widget = node.widgets?.find((w) => w.name === "optimized_text");
    if (!widget) {
        console.log("[Easy-T8Enhancer] 找不到 optimized_text 控件，现有:", (node.widgets || []).map((w) => w.name));
        return false;
    }
    widget.value = text;
    if (widget._state) widget._state.value = text;
    const dom = widget.element || widget.inputEl;
    if (dom && "value" in dom) dom.value = text;
    if (typeof widget.setValue === "function") {
        try { widget.setValue(text); } catch (e) { /* 只读实现忽略 */ }
    }
    fitNode(node);
    node.setDirtyCanvas?.(true, true);
    syncDownstreamEasyNode(node, text);
    app.graph?.setDirtyCanvas?.(true, true);
    return true;
}

// 从各种可能的消息结构里挖出扩写文本
function extractOptimizedPrompt(message) {
    if (!message) return null;
    const buckets = [message.output, message, message.detail];
    for (const bucket of buckets) {
        const candidate = bucket?.optimized_prompt;
        if (Array.isArray(candidate) && candidate.length) return candidate[0];
        if (typeof candidate === "string" && candidate) return candidate;
    }
    return null;
}

function isUnifiedNode(node) {
    return node && (node.type === UNIFIED_NODE_ID || node.comfyClass === UNIFIED_NODE_ID);
}

function linkResolutionToCanvas(node) {
    if (!isUnifiedNode(node) || node.__h3ResolutionLinked) return;
    const resolution = getNodeWidget(node, "resolution");
    const aspectRatio = getNodeWidget(node, "aspect_ratio");
    const widthWidget = getNodeWidget(node, "width");
    const heightWidget = getNodeWidget(node, "height");
    if (!resolution || !aspectRatio || !widthWidget || !heightWidget) return;
    node.__h3ResolutionLinked = true;

    const applySize = () => {
        const size = computeCanvasSize(resolution.value, aspectRatio.value);
        if (!size) return; // custom：不动用户手填的宽高
        writeWidgetValue(widthWidget, size[0]);
        writeWidgetValue(heightWidget, size[1]);
        node.setDirtyCanvas?.(true, true);
    };

    const hook = (widget, handler) => {
        if (!widget) return;
        const original = widget.callback;
        widget.callback = function (...args) {
            const result = original?.apply(this, args);
            handler();
            return result;
        };
    };

    // 换档位 / 换画幅：重算宽高
    hook(resolution, applySize);
    hook(aspectRatio, () => {
        if (resolution.value !== "custom") applySize();
    });

    // 手改宽高：自动切到 custom，否则后端仍按档位算，手填值会被无声忽略
    const switchToCustom = () => {
        if (resolution.value !== "custom") {
            writeWidgetValue(resolution, "custom");
            node.setDirtyCanvas?.(true, true);
        }
    };
    hook(widthWidget, switchToCustom);
    hook(heightWidget, switchToCustom);

    // 首次绑定就对齐一次：工作流里常见「档位是 360P 但宽高还留着旧值」的错配，
    // 不同步的话后端会按档位覆盖，界面上看到的数字就是假的。
    applySize();
}

// ---------------------------------------------------------------------------
// 参数错位自愈（仅合并节点）
//
// ComfyUI 是「先按位置把 widgets_values 写进控件，再调用 onConfigure」，
// 所以在 onConfigure 里删存档已经太晚。旧工作流存的是 25 个值
// （含已删除的 advanced / task_type / keyframe_role / reference_mention_mode），
// 遇到现在 21 个控件会从 fps 起整体右移：
//   fps=1、ref_image_size=24、language=first、local_model=original …
// 最终报「缺失模型」。这里用一个可靠判据做整体修复：
// local_model 的值不在模型下拉选项里 → 必然是错位。
// ---------------------------------------------------------------------------
const UNIFIED_DEFAULTS = {
    mode: "reference",
    resolution: "custom",
    aspect_ratio: "16:9",
    width: 1312,
    height: 736,
    seconds: 4,
    fps: 24,
    ref_image_size: "original",
    language: "zh",
    shot_count: "AUTO",
    rewrite_mode: "balanced",
    output_style: "official_skill",
    local_context_size: 32768,
    local_max_tokens: 4096,
    seed: 0,
    local_unload_policy: "unload_after_run",
};
// seed 后面那个"生成后控制"控件，值只允许 fixed / increment / decrement / randomize。
// 错位时会被喂进 output_style 的 "h3_standard" 之类的值。
const CONTROL_AFTER_GENERATE = "fixed";
const CONTROL_AFTER_GENERATE_VALUES = ["fixed", "increment", "decrement", "randomize"];
const PREFERRED_MODEL = "Qwen-Image-2.1-PE-I2I.Q4_K_M.gguf";
const PREFERRED_MMPROJ = "Qwen-Image-2.1-PE-I2I.mmproj-bf16.gguf";

function widgetOptions(widget) {
    const values = widget?.options?.values;
    if (Array.isArray(values)) return values;
    return [];
}

function pickOption(widget, preferred) {
    const options = widgetOptions(widget);
    if (!options.length) return widget?.value;
    if (options.includes(widget.value)) return widget.value; // 现有值合法就保留
    if (preferred && options.includes(preferred)) return preferred;
    return options[0];
}

function repairMisalignedWidgets(node) {
    if (!isUnifiedNode(node) || !node.widgets) return;
    const modelWidget = getNodeWidget(node, "local_model");
    const mmprojWidget = getNodeWidget(node, "local_mmproj");
    const options = widgetOptions(modelWidget);
    if (!options.length) return; // 下拉选项还没就绪，等下一次
    if (options.includes(modelWidget.value)) return; // 合法，没错位，不碰用户设置

    console.warn(
        `[Easy-T8Enhancer] 检测到参数错位（local_model=${modelWidget.value} 不在模型列表内），` +
        `已按默认值整体修复，请确认后重新设置。`
    );
    for (const [name, value] of Object.entries(UNIFIED_DEFAULTS)) {
        const widget = getNodeWidget(node, name);
        if (widget) writeWidgetValue(widget, value);
    }
    if (modelWidget) writeWidgetValue(modelWidget, pickOption(modelWidget, PREFERRED_MODEL));
    if (mmprojWidget) writeWidgetValue(mmprojWidget, pickOption(mmprojWidget, PREFERRED_MMPROJ));

    // seed 的"生成后控制"也一起纠正，否则它会保留邻居的值（如 h3_standard）
    const controlWidget = node.widgets.find(
        (w) => w.name === "control_after_generate" || w.name === "生成后控制"
    );
    if (controlWidget && !CONTROL_AFTER_GENERATE_VALUES.includes(controlWidget.value)) {
        writeWidgetValue(controlWidget, CONTROL_AFTER_GENERATE);
    }
    node.setDirtyCanvas?.(true, true);
    app.graph?.setDirtyCanvas?.(true, true);
}

// 旧画布快照里还留着 image / first_frame / last_frame 三个素材槽
// （当前定义只保留 media_bundle）。它们和 media_bundle 同时给会静默失效，
// 所以从画布上剪掉；带连线的不动，避免破坏用户已有的连接。
const STALE_MEDIA_INPUTS = ["image", "first_frame", "last_frame"];

function pruneStaleMediaInputs(node) {
    if (!isUnifiedNode(node) || !Array.isArray(node.inputs)) return;
    const stale = node.inputs.filter(
        (input) => STALE_MEDIA_INPUTS.includes(input.name) && (input.link === null || input.link === undefined)
    );
    if (!stale.length) return;
    console.warn(
        `[Easy-T8Enhancer] 移除 ${stale.length} 个过时素材槽（${stale.map((i) => i.name).join(", ")}），` +
        `素材统一走 media_bundle。`
    );
    node.inputs = node.inputs.filter(
        (input) => !(STALE_MEDIA_INPUTS.includes(input.name) && (input.link === null || input.link === undefined))
    );
    node.setSize?.(node.computeSize?.() ?? node.size);
    node.setDirtyCanvas?.(true, true);
    app.graph?.setDirtyCanvas?.(true, true);
}

function scan() {
    patchContextMenu();
    for (const node of app.graph?._nodes || []) {
        pruneStaleMediaInputs(node);
        addRunButton(node);
        linkResolutionToCanvas(node);
        repairMisalignedWidgets(node);
    }
}

app.registerExtension({
    name: "ComfyUI.MiniMaxH3EasyT8Enhancer",

    async setup() {
        setTimeout(scan, 300);
        setTimeout(scan, 1000);
        setTimeout(scan, 2500);

        // 兜底：直接监听后端 executed 事件。
        // 新版前端未必回调 node.onExecuted，这条路不依赖它。
        const onExecutedEvent = (event) => {
            const detail = event?.detail ?? event;
            if (!detail) return;
            const nodeId = detail.display_node ?? detail.node;
            if (nodeId == null) return;
            const node = app.graph?.getNodeById?.(nodeId);
            if (!isUnifiedNode(node)) return;
            const text = extractOptimizedPrompt(detail);
            if (text) {
                console.log("[Easy-T8Enhancer] 经 WebSocket 回填提示词，长度", text.length);
                applyOptimizedPrompt(node, text);
            }
        };
        if (app.api?.addEventListener) {
            app.api.addEventListener("executed", onExecutedEvent);
        } else {
            console.warn("[Easy-T8Enhancer] 拿不到 app.api，无法监听 executed 事件");
        }
    },

    async nodeCreated(node) {
        if (!isOptimizer(node)) return;
        setTimeout(() => addRunButton(node), 300);
        setTimeout(() => addRunButton(node), 1000);
        setTimeout(() => linkResolutionToCanvas(node), 300);
        setTimeout(() => linkResolutionToCanvas(node), 1000);
    },

    async beforeRegisterNodeDef(nodeType, nodeData) {
        if (!NODE_IDS.includes(nodeData.name)) return;

        const originalConfigure = nodeType.prototype.onConfigure;
        const originalExecuted = nodeType.prototype.onExecuted;

        nodeType.prototype.onConfigure = function (info) {
            const count = this.widgets?.length;
            const saved = info?.widgets_values?.length;
            // 只有「存档比控件多」才会整体右移、必须丢弃：
            //   旧版 25 项 vs 现在 21 个控件 → 丢
            // 存档比控件少是正常情况（后面新增了参数），ComfyUI 会让多出的控件
            // 保持默认值，前面照样对得上，所以不能丢。
            // 容差 1：control_after_generate 在部分前端版本不计入 widgets。
            const misaligned =
                typeof count === "number" &&
                typeof saved === "number" &&
                count > 0 &&
                saved > count + 1;
            if (misaligned) {
                console.warn(
                    `[Easy-T8Enhancer] 存档参数数量不匹配（存档 ${saved} 个 vs 当前控件 ${count} 个），` +
                    `已忽略存档值以避免参数错位，请重新确认节点参数。`
                );
                delete info.widgets_values;
            }
            originalConfigure?.apply(this, arguments);
            // 参数变多后存档尺寸可能不够高，新控件会被裁在可视区外（表现为"没有保存地址"）。
            // 这里强制按当前控件重新算一次高度。
            const expandToFit = () => {
                const need = this.computeSize?.();
                if (!need) return;
                if (!this.size) this.size = [need[0], need[1]];
                if (this.size[0] < need[0]) this.size[0] = need[0];
                if (this.size[1] < need[1]) this.size[1] = need[1];
                this.setDirtyCanvas?.(true, true);
            };
            setTimeout(expandToFit, 200);
            setTimeout(expandToFit, 800);
            // ComfyUI 先赋值再回调，所以还要在回调之后再查一次实际值是否错位。
            setTimeout(() => pruneStaleMediaInputs(this), 300);
            setTimeout(() => repairMisalignedWidgets(this), 300);
            setTimeout(() => repairMisalignedWidgets(this), 1200);
            setTimeout(() => addRunButton(this), 300);
            setTimeout(() => addRunButton(this), 1000);
            setTimeout(() => linkResolutionToCanvas(this), 300);
            setTimeout(() => linkResolutionToCanvas(this), 1000);
        };

        nodeType.prototype.onExecuted = function (message) {
            originalExecuted?.apply(this, arguments);

            const optimizedPrompt = extractOptimizedPrompt(message);
            if (!optimizedPrompt) {
                // 没拿到就打印结构，方便定位是格式变了还是根本没触发
                if (message && typeof message === "object") {
                    console.log("[Easy-T8Enhancer] onExecuted 未取到 optimized_prompt，消息键:", Object.keys(message));
                }
                return;
            }

            applyOptimizedPrompt(this, optimizedPrompt);

            // 服务端按 save_format 落盘后会把路径回传，这里log出来方便定位文件
            const savedPath = message?.output?.saved_prompt_path?.[0] ?? message?.saved_prompt_path?.[0];
            if (savedPath) {
                console.log(`[Easy-T8Enhancer] 提示词已保存: ${savedPath}`);
            }
        };
    },
});
