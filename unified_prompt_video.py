"""One-node MiniMax H3 pipeline: local Qwen prompt expansion + H3 context build.

This merges ``MiniMaxH3EasyLocalPromptOptimizer`` (the T8Enhancer prompt box)
and upstream ``MiniMaxH3Easy`` (the H3 context builder) into a single node:

    text idea + media bundle
        -> local GGUF Qwen vision model expands it into the official H3
           six-section prompt (or reuses ``optimized_text`` when filled)
        -> upstream MiniMaxH3Easy.generate() turns that prompt into
           MODEL + MINIMAX_H3_CONTEXT

Downstream wiring stays identical to the original pair: connect ``model`` to
the sampler path and ``h3_context`` to the output node.

Upstream code is never copied or modified here: the class is looked up from
ComfyUI's global node registry at execution time, so upstream updates keep
working. If upstream disappears the node raises a clear error instead of
silently degrading.
"""

import datetime
import json
import os
import re
import sys

import torch

try:
    from .bundle_parser import describe_media
    from .qwen_vision_engine import get_llm_model_list, get_mmproj_list, generate_optimized_prompt
    from . import official_skill
except ImportError:  # loaded as a top-level module rather than a package
    from bundle_parser import describe_media
    from qwen_vision_engine import get_llm_model_list, get_mmproj_list, generate_optimized_prompt
    import official_skill


EASY_CLASS_NAME = "MiniMaxH3Easy"

# Mirrors upstream ComfyUI-MiniMaxH3-Easy defaults so the merged node behaves
# like the original pair out of the box.
_MODE_REFERENCE = "reference"
_MODE_IMAGE = "image"
_MODE_DIGITAL_HUMAN = "digital_human"
# 界面/旧工作流里出现过中文模式名，这里同时接受中英文取值。
_MODE_ALIASES = {
    "image": _MODE_IMAGE,
    "文生视频": _MODE_IMAGE,
    "图生视频": _MODE_IMAGE,
    "reference": _MODE_REFERENCE,
    "参考生视频": _MODE_REFERENCE,
    "digital_human": _MODE_DIGITAL_HUMAN,
    "数字人": _MODE_DIGITAL_HUMAN,
}
_MODE_CHOICES = [
    _MODE_REFERENCE,
    _MODE_IMAGE,
    _MODE_DIGITAL_HUMAN,
    "参考生视频",
    "文生视频",
    "数字人",
]
_RESOLUTIONS = ("360P", "416P", "480P", "540P", "640P", "720P", "768P", "832P", "928P", "1024P", "1080P", "custom")
_ASPECT_RATIOS = ("1:1", "2:3", "3:2", "3:4", "4:3", "9:16", "16:9", "21:9")
_REF_IMAGE_SIZES = ("match", "1k", "1.5k", "2k", "original")


def _resolve_task_type(mode, picture_count):
    """把生成模式翻译成官方的提示词任务类型（六段式 / 三段式）。

    合并节点不再让用户单独选 task_type：它必须和实际出片路径一致，
    选错了提示词结构就和 H3 的绑定方式对不上（例如参考模式写成三段式，
    就没有 subject_definitions / retention_analysis 可供 <Subject N> 绑定）。

    素材统一从 media_bundle 进来，所以 image 模式下按图片数量判断：
    2 张（首+尾）用 FL2VA，1 张按首帧用 I2VA，没有图则是纯文生 T2VA。
    """
    mode = _MODE_ALIASES.get(str(mode), str(mode))
    if mode in (_MODE_REFERENCE, _MODE_DIGITAL_HUMAN):
        # 多图参考与数字人都走 ref2va 路径，用六段式全参考改写。
        return "Ref2VA"
    # image 模式走 fl2va。
    if picture_count >= 2:
        return "FL2VA"
    if picture_count == 1:
        return "I2VA"
    return "T2VA"


# ---------------------------------------------------------------------------
# 提示词存档
# ---------------------------------------------------------------------------
_SAVE_FORMATS = ("none", "txt", "md", "json")
_DEFAULT_SAVE_DIR = "prompts"

# 六段式字段 → 中文小标题，让 md 存档能直接读
_SECTION_TITLES = {
    "subject_definitions": "主体定义",
    "summary": "整体概述",
    "retention_analysis": "保留分析",
    "detailed_description": "分镜详细描述",
    "overall_soundscape": "环境声",
    "non_diegetic_music": "配乐",
}

_LOOSE_SECTION_RE = re.compile(
    r"(?m)^[ \t]*(" + "|".join(_SECTION_TITLES) + r")[ \t]*[:：][ \t]*"
)


def _parse_prompt_sections(text):
    """把扩写结果解析成 {字段: 内容}。

    模型经常输出 `subject_definitions:` 这种宽松写法而不是严格 JSON，
    所以先试 JSON，失败再按已知字段名切分。都失败则返回 None。
    """
    raw = str(text or "").strip()
    if not raw:
        return None
    try:
        parsed = json.loads(raw)
        if isinstance(parsed, dict):
            return parsed
    except Exception:
        pass

    matches = list(_LOOSE_SECTION_RE.finditer(raw))
    if not matches:
        return None
    sections = {}
    for idx, match in enumerate(matches):
        start = match.end()
        end = matches[idx + 1].start() if idx + 1 < len(matches) else len(raw)
        sections[match.group(1)] = raw[start:end].strip()
    return sections or None


def _save_directories():
    """可选目录：output 下的子目录，外加一个默认的 prompts。"""
    try:
        import folder_paths

        base = folder_paths.get_output_directory()
    except Exception:
        return [_DEFAULT_SAVE_DIR]
    dirs = [_DEFAULT_SAVE_DIR]
    try:
        for name in sorted(os.listdir(base)):
            full = os.path.join(base, name)
            if os.path.isdir(full) and not name.startswith(".") and name != _DEFAULT_SAVE_DIR:
                dirs.append(name)
    except Exception:
        pass
    return dirs


def _prompt_to_markdown(text, source_prompt=""):
    """把扩写结果排成可读的 markdown；能解析出段落就按六段式分节。"""
    parsed = _parse_prompt_sections(text)

    lines = ["# MiniMax H3 提示词", ""]
    if source_prompt:
        lines += [f"**初始想法**：{' '.join(str(source_prompt).split())}", ""]
    lines += [f"**生成时间**：{datetime.datetime.now():%Y-%m-%d %H:%M:%S}", "", "---", ""]

    if parsed:
        for key, value in parsed.items():
            lines.append(f"## {_SECTION_TITLES.get(key, key)}")
            lines.append("")
            body = value if isinstance(value, str) else json.dumps(value, ensure_ascii=False, indent=2)
            lines.append(str(body).strip())
            lines.append("")
    else:
        lines.append(str(text).strip())
        lines.append("")
    return "\n".join(lines)


def _prompt_to_plain_text(text):
    """txt 存档用：把六段式摊成可读段落，而不是丢一坨 JSON。"""
    sections = _parse_prompt_sections(text)
    if not sections:
        return str(text).strip()
    blocks = []
    for key, value in sections.items():
        title = _SECTION_TITLES.get(key, key)
        body = value if isinstance(value, str) else json.dumps(value, ensure_ascii=False, indent=2)
        blocks.append(f"【{title}】\n{str(body).strip()}")
    return "\n\n".join(blocks)


def _save_prompt_to_disk(text, save_format, save_dir, name_prefix, source_prompt=""):
    """按所选格式落盘，返回写出的路径；格式为 none 时返回 None。"""
    fmt = str(save_format or "none").strip().lower()
    if fmt == "none" or fmt not in _SAVE_FORMATS:
        return None

    try:
        import folder_paths

        base = folder_paths.get_output_directory()
    except Exception:
        base = os.getcwd()

    target_dir = os.path.join(base, str(save_dir or _DEFAULT_SAVE_DIR).strip() or _DEFAULT_SAVE_DIR)
    os.makedirs(target_dir, exist_ok=True)

    # 毫秒级时间戳，连续点按钮也不会互相覆盖
    stamp = datetime.datetime.now().strftime("%Y%m%d_%H%M%S_%f")[:-3]
    safe_name = re.sub(r"[^\w\-.]+", "_", str(name_prefix or "prompt"), flags=re.UNICODE).strip("_") or "prompt"
    path = os.path.join(target_dir, f"{safe_name}_{stamp}.{fmt}")

    if fmt == "json":
        sections = _parse_prompt_sections(text)
        if sections:
            payload = sections
        else:
            payload = {
                "source_prompt": str(source_prompt or ""),
                "optimized_text": str(text),
            }
        with open(path, "w", encoding="utf-8") as handle:
            json.dump(payload, handle, ensure_ascii=False, indent=2)
    elif fmt == "md":
        with open(path, "w", encoding="utf-8") as handle:
            handle.write(_prompt_to_markdown(text, source_prompt))
    else:
        with open(path, "w", encoding="utf-8") as handle:
            handle.write(_prompt_to_plain_text(text))

    print(f"[Easy-T8Enhancer] 提示词已保存（{fmt}）: {path}")
    return path


def _matches_language(text, language):
    """判断已有扩写文本的语种是否符合选择。

    合并节点会复用非空的 optimized_text 以免重复跑本地大模型。但任务被取消时
    会留下半截（或上一次别的语种的）内容，直接复用就会「选中文出英文」。

    中文提示词里本来就有 <Subject N> / [Shot N] / 英文字段名，实测正常中文输出
    的中文字符占比约 80%，所以用比例分档：zh 要求中文过半，en 要求中文不超过三成。
    """
    zh = sum(1 for ch in text if "\u4e00" <= ch <= "\u9fff")
    en = sum(1 for ch in text if ch.isascii() and ch.isalpha())
    total = zh + en
    if total < 20:
        return True  # 太短无法判断，交给下游
    ratio = zh / total
    if str(language) == "zh":
        return ratio >= 0.5
    return ratio <= 0.3


def _get_easy_class():
    """Resolve upstream MiniMaxH3Easy from ComfyUI's global node registry."""
    try:
        import nodes as comfy_nodes  # type: ignore
    except Exception:
        comfy_nodes = sys.modules.get("nodes")

    mapping = getattr(comfy_nodes, "NODE_CLASS_MAPPINGS", None) if comfy_nodes else None
    if isinstance(mapping, dict):
        cls = mapping.get(EASY_CLASS_NAME)
        if cls is not None:
            return cls

    # Fallback: scan every loaded module that exposes a node mapping.
    for module in list(sys.modules.values()):
        candidate = getattr(module, "NODE_CLASS_MAPPINGS", None)
        if isinstance(candidate, dict) and EASY_CLASS_NAME in candidate:
            return candidate[EASY_CLASS_NAME]
    return None


class MiniMaxH3EasyUnifiedPromptToVideo:
    CATEGORY = "MiniMax H3 Easy"
    FUNCTION = "run"
    # 标记为输出节点：① 服务端才会接受 partial_execution_targets 只跑本节点
    # （execution.validate_prompt 只把 OUTPUT_NODE 计入 outputs，否则报
    #  "Prompt has no outputs"）；② 才会把 ui.optimized_prompt 回传给前端。
    OUTPUT_NODE = True
    RETURN_TYPES = ("MODEL", "MINIMAX_H3_CONTEXT", "STRING")
    RETURN_NAMES = ("model", "h3_context", "optimized_prompt")
    DESCRIPTION = (
        "提示词扩写 + H3 上下文构建 一体化节点：本地 Qwen 视觉模型把一句话想法扩写成官方六段式提示词，"
        "随后直接构建 MiniMax H3 的 MODEL / h3_context。"
        "optimized_text 非空时跳过本地大模型推理，直接复用已有提示词。"
    )

    @classmethod
    def INPUT_TYPES(cls):
        models = get_llm_model_list()
        preferred_models = [
            "Qwen-Image-2.1-PE-I2I.Q4_K_M.gguf",
            "Qwen3.8-9B-heretic-uncensored.i1-Q6_K.gguf",
        ]
        default_model = models[0]
        for name in preferred_models:
            if name in models:
                default_model = name
                break

        mmprojs = get_mmproj_list()
        default_mmproj = (
            "Qwen-Image-2.1-PE-I2I.mmproj-bf16.gguf"
            if "Qwen-Image-2.1-PE-I2I.mmproj-bf16.gguf" in mmprojs
            else (mmprojs[1] if len(mmprojs) > 1 else mmprojs[0])
        )

        return {
            "required": {
                # ---- H3 生成侧 ----
                "h3_bundle": ("MINIMAX_H3_BUNDLE",),
                "prompt": ("STRING", {"multiline": True, "default": "", "dynamicPrompts": True}),
                "optimized_text": ("STRING", {"multiline": True, "default": "", "dynamicPrompts": True}),
                "mode": (list(_MODE_CHOICES), {"default": _MODE_REFERENCE}),
                "resolution": (list(_RESOLUTIONS), {"default": "480P"}),
                "aspect_ratio": (list(_ASPECT_RATIOS), {"default": "16:9"}),
                "width": ("INT", {"default": 1344, "min": 32, "max": 16384, "step": 32}),
                "height": ("INT", {"default": 768, "min": 32, "max": 16384, "step": 32}),
                "seconds": ("FLOAT", {"default": 5.0, "min": 1.0, "max": 60.0, "step": 0.1}),
                "fps": ("FLOAT", {"default": 24.0, "min": 1.0, "max": 120.0, "step": 1.0}),
                "ref_image_size": (list(_REF_IMAGE_SIZES), {"default": "1k"}),
                # ---- 本地提示词扩写侧 ----
                "language": (["zh", "en"], {"default": "zh"}),
                "local_model": (models, {"default": default_model}),
                "local_mmproj": (mmprojs, {"default": default_mmproj}),
                "shot_count": (["AUTO", "1", "2", "3", "4", "5"], {"default": "AUTO"}),
                "rewrite_mode": (["balanced", "strict", "creative"], {"default": "balanced"}),
                "output_style": (
                    list(official_skill.OUTPUT_STYLES),
                    {"default": official_skill.DEFAULT_OUTPUT_STYLE},
                ),
                "local_context_size": ("INT", {"default": 32768, "min": 2048, "max": 65536, "step": 1024}),
                "local_max_tokens": ("INT", {"default": 4096, "min": 256, "max": 8192, "step": 256}),
                "seed": ("INT", {"default": 0, "min": 0, "max": 0xFFFFFFFFFFFFFFFF}),
                "local_unload_policy": (["unload_after_run", "keep_loaded"], {"default": "unload_after_run"}),
                # ---- 提示词存档（可选）----
                "save_format": (
                    list(_SAVE_FORMATS),
                    {"default": "none", "tooltip": "把 optimized_text 存成文件；none 表示不保存"},
                ),
                "save_dir": (
                    _save_directories(),
                    {"default": _DEFAULT_SAVE_DIR, "tooltip": "相对 ComfyUI/output 的子目录"},
                ),
                "save_name": (
                    "STRING",
                    {"default": "prompt", "multiline": False, "tooltip": "文件名前缀，实际文件名会追加时间戳与序号"},
                ),
            },
            "optional": {
                # 素材唯一入口：Media Loader / Media Bridge 产出的 bundle。
                # 不再提供 image / first_frame / last_frame 单独插槽——上游禁止
                # bundle 与虚拟 media 槽混用，同时给会静默失效，反而误导。
                "media_bundle": ("MINIMAX_H3_MEDIA_BUNDLE",),
            },
            # 隐藏通道：前端"只运行提示词优化"按钮通过 extra_data 传标记，
            # 不占用任何 widget 位置，因此不会影响工作流里 widgets_values 的对齐。
            "hidden": {
                "extra_pnginfo": "EXTRA_PNGINFO",
            },
        }

    def run(
        self,
        h3_bundle,
        prompt,
        optimized_text,
        mode,
        resolution,
        aspect_ratio,
        width,
        height,
        seconds,
        fps,
        ref_image_size,
        language,
        local_model,
        local_mmproj,
        shot_count,
        rewrite_mode,
        output_style,
        local_context_size,
        local_max_tokens,
        seed,
        local_unload_policy,
        save_format,
        save_dir,
        save_name,
        media_bundle=None,
        extra_pnginfo=None,
    ):
        easy_cls = _get_easy_class()
        if easy_cls is None:
            raise RuntimeError(
                "找不到 upstream 节点 MiniMaxH3Easy。请确认 ComfyUI-MiniMaxH3-Easy 已安装并在本次启动中成功加载后重启 ComfyUI。"
            )

        # 旧工作流可能存的是中文模式名，统一归一化后再交给上游。
        mode = _MODE_ALIASES.get(str(mode), str(mode))

        media = describe_media(media_bundle=media_bundle)

        # task_type 不再让用户选：直接由生成模式 + 实际素材数量推导，
        # 保证提示词段落结构和 H3 的绑定方式永远一致。
        task_type = _resolve_task_type(mode, media["pictures"])
        _style_note = "六段式全参考" if task_type == "Ref2VA" else "三段式"
        print(f"[Easy-T8Enhancer] mode={mode} -> task_type={task_type}（{_style_note}）")

        # H3 的帧数只能是 17n+5，所以填的秒数会被舍入；提前告知，避免成片时长意外。
        _target = max(5.0, float(seconds) * float(fps))
        _blocks = max(0, round((_target - 5) / 17))
        _frames = _blocks * 17 + 5
        print(
            f"[Easy-T8Enhancer] 时长：填 {seconds}s × {fps}fps = 目标 {_target:.0f} 帧 → "
            f"实际 {_frames} 帧 = {_frames / float(fps):.2f}s（H3 帧数须为 17n+5）"
        )

        # 已有扩写结果就直接复用，跳过整段本地大模型推理（省掉一次 150 秒模型加载）。
        # 但必须先确认语种对得上，否则取消任务留下的异语残留会被当成成品直接用。
        reuse_optimized = bool(optimized_text.strip())
        if reuse_optimized and not _matches_language(optimized_text, language):
            print(
                f"[Easy-T8Enhancer] optimized_text 与所选语言（{language}）不符，"
                f"判定为上次中断的残留，已忽略并重新扩写。"
            )
            reuse_optimized = False

        if reuse_optimized:
            enhanced = optimized_text
        else:
            if media["violations"]:
                raise ValueError(
                    "素材箱超出 MiniMax H3 单次参考上限（9 张图 / 3 段视频 / 3 条音频，合计 15 个媒体资源）："
                    + "；".join(media["violations"])
                    + "。请先删减素材再运行。"
                )
            enhanced = generate_optimized_prompt(
                prompt=prompt,
                reference_images=[item["image"] for item in media["vision_items"]],
                vision_items=media["vision_items"],
                media_inventory=media,
                model_name=local_model,
                mmproj_name=local_mmproj,
                language=language,
                task_type=task_type,
                duration_seconds=int(round(float(seconds))),
                shot_count=shot_count,
                rewrite_mode=rewrite_mode,
                output_style=output_style,
                context_size=local_context_size,
                max_tokens=local_max_tokens,
                seed=seed,
                unload_after_run=(local_unload_policy == "unload_after_run"),
            )

        # 存档：无论"只跑提示词"还是完整出片，扩写完成后都可以落一份文件。
        saved_path = _save_prompt_to_disk(
            enhanced,
            save_format=save_format,
            save_dir=save_dir,
            name_prefix=save_name,
            source_prompt=prompt,
        )

        # 前端"▶ 运行提示词优化"走的是 partial execution：只跑本节点。
        # 标记走 extra_data 的隐藏通道（不占 widget，不会打乱工作流参数对齐）。
        # 此时只需要把扩写结果回填给界面，不必再构建 H3 上下文（那会白加载一次文本编码器）。
        optimizer_only = bool(
            isinstance(extra_pnginfo, dict) and extra_pnginfo.get("optimizer_only")
        )
        if optimizer_only:
            ui_payload = {"optimized_prompt": [enhanced]}
            if saved_path:
                ui_payload["saved_prompt_path"] = [saved_path]
            return {"ui": ui_payload, "result": (None, None, enhanced)}

        # 把素材交给上游的生成侧。
        # 优先 media_bundle（工作流里的 Media Loader）；没有 bundle 时，image 走
        # 普通 media，首/尾帧走虚拟 media 槽，保证关键帧不会在合并后丢失。
        generate_kwargs = {
            "h3_bundle": h3_bundle,
            "mode": mode,
            "prompt": enhanced,
            "resolution": resolution,
            "aspect_ratio": aspect_ratio,
            "width": width,
            "height": height,
            "seconds": seconds,
            # 上游 generate() 的签名里有 advanced，但函数体完全不用它（纯前端折叠开关）。
            # 本节点没有那套折叠 UI，所以固定传 False，不对外暴露。
            "advanced": False,
            "fps": fps,
            "ref_image_size": ref_image_size,
            # keyframe_role / reference_mention_mode 已从界面移除：
            # 前者只在 image 模式（首尾帧）由 _keyframes() 读取，参考生视频
            # 与数字人模式都不走那条分支，固定按首帧即可；
            # 后者 generate() 函数体零引用，只是签名占位。
            "keyframe_role": "first",
            "reference_mention_mode": "index",
            # 提示词已经由本节点扩写完成，告诉上游不要再跑一次它自己的优化器。
            "prompt_optimizer_prompt_connected": True,
        }
        if media_bundle is not None:
            generate_kwargs["media"] = media_bundle

        result = easy_cls.generate(**generate_kwargs)

        if isinstance(result, dict):
            model, context = result["result"][0], result["result"][1]
        else:
            model, context = result[0], result[1]

        ui_payload = {"optimized_prompt": [enhanced]}
        if saved_path:
            ui_payload["saved_prompt_path"] = [saved_path]
        return {
            "ui": ui_payload,
            "result": (model, context, enhanced),
        }


NODE_CLASS_MAPPINGS = {
    "MiniMaxH3EasyUnifiedPromptToVideo": MiniMaxH3EasyUnifiedPromptToVideo,
}

NODE_DISPLAY_NAME_MAPPINGS = {
    "MiniMaxH3EasyUnifiedPromptToVideo": "MiniMax H3 一体化（提示词扩写 + 视频生成）",
}
