import { app } from "/scripts/app.js";

const NODE_ID = "H3PromptOutputBox";
const UNIFIED_ID = "MiniMaxH3EasyUnifiedPromptToVideo";
const LOCAL_OPTIMIZER_ID = "MiniMaxH3EasyLocalPromptOptimizer";

/** 找到带 optimized_text 的优化节点（v2 一体化 / v1 纯优化都支持） */
function findOptimizerNode() {
    const nodes = app.graph?._nodes || [];
    return nodes.find((n) =>
        n.type === UNIFIED_ID || n.comfyClass === UNIFIED_ID ||
        n.type === LOCAL_OPTIMIZER_ID || n.comfyClass === LOCAL_OPTIMIZER_ID);
}

/**
 * 把第二个文本框的手工稿同步到 v2 的 optimized_text。
 * 这样用户在第二个框里改词后，v2 读到非空 optimized_text → 跳过本地大模型，直接复用。
 */
function syncTextToOptimizer(value) {
    const opt = findOptimizerNode();
    if (!opt) return;
    const w = opt.widgets?.find((x) => x.name === "optimized_text");
    if (!w) return;
    const text = String(value ?? "");
    if (String(w.value ?? "") === text) return;
    w.value = text;
    if (w._state) w._state.value = text;
    opt.setDirtyCanvas?.(true, true);
    console.log("[H3OutputBox] 已把手工稿同步到优化判断框，长度", text.length);
}

/**
 * 把上游 optimized_prompt 回填到第二个文本框。
 * 关键：框里已有内容时不覆盖——用户在框里改过的稿子优先。
 */
function applyIncoming(node, incoming) {
    if (!incoming || typeof incoming !== "string") return;
    const textWidget = node.widgets?.find((w) => w.name === "text");
    if (!textWidget) return;
    const current = String(textWidget.value ?? "").trim();
    if (current) {
        console.log("[H3OutputBox] 第二个框已有内容，保留手工修改，不覆盖");
        return;
    }
    textWidget.value = incoming;
    node.setDirtyCanvas?.(true, true);
    console.log("[H3OutputBox] 已回填上游提示词到第二个框，长度", incoming.length);
}

function extractIncoming(message) {
    if (!message || typeof message !== "object") return null;
    const v = message?.output?.incoming?.[0] ?? message?.incoming?.[0];
    return typeof v === "string" && v ? v : null;
}

/** 给 text widget 挂上"用户改动即同步"的回调（只挂一次） */
function hookTextWidget(node) {
    const tw = node.widgets?.find((w) => w.name === "text");
    if (!tw || tw.__h3SyncHooked) return;
    tw.__h3SyncHooked = true;
    const origCb = tw.callback;
    tw.callback = function (value, ...args) {
        // 不同前端版本可能传事件对象或直接传值
        const raw = value?.target?.value !== undefined ? value.target.value : value;
        if (typeof raw === "string") syncTextToOptimizer(raw);
        return origCb?.apply(this, [value, ...args]);
    };
}

app.registerExtension({
    name: "H3.PromptOutputBox",
    async beforeRegisterNodeDef(nodeType, nodeData) {
        if (nodeData.name !== NODE_ID) return;

        const originalExecuted = nodeType.prototype.onExecuted;
        nodeType.prototype.onExecuted = function (message) {
            originalExecuted?.apply(this, arguments);
            const inc = extractIncoming(message);
            if (inc) applyIncoming(this, inc);
        };

        const origCreated = nodeType.prototype.onNodeCreated;
        nodeType.prototype.onNodeCreated = function () {
            origCreated?.apply(this, arguments);
            setTimeout(() => hookTextWidget(this), 0);
            setTimeout(() => hookTextWidget(this), 300);
        };

        const origConfigure = nodeType.prototype.onConfigure;
        nodeType.prototype.onConfigure = function (info) {
            origConfigure?.apply(this, arguments);
            setTimeout(() => hookTextWidget(this), 0);
            setTimeout(() => hookTextWidget(this), 300);
        };
    },
    async setup() {
        if (!app.api?.addEventListener) return;
        app.api.addEventListener("executed", (event) => {
            const detail = event?.detail ?? event;
            const nodeId = detail?.display_node ?? detail?.node;
            if (nodeId == null) return;
            const node = app.graph?.getNodeById?.(nodeId);
            if (!node || node.type !== NODE_ID) return;
            const inc = extractIncoming(detail);
            if (inc) applyIncoming(node, inc);
        });
    },
});
