# -*- coding: utf-8 -*-
"""可编辑、可保存的提示词输出文本框。

接在 MiniMaxH3EasyUnifiedPromptToVideo 的 optimized_prompt 输出后面，
把优化后的提示词显示在多行文本框里，允许手工修改，并可保存成 .txt。

规则：
- 文本框里已有内容时，以手工修改的内容为准（不会被上游输出覆盖）。
- 清空文本框后，下次运行会重新接收上游输出。
- incoming 不连线时，节点就是一个纯手工便签框，一样可改可保存。
"""

import datetime
import os

import folder_paths


class H3PromptOutputBox:
    @classmethod
    def INPUT_TYPES(cls):
        return {
            "required": {},
            "optional": {
                "incoming": (
                    "STRING",
                    {
                        "forceInput": True,
                        "tooltip": "接 v2 节点的 optimized_prompt 输出；不接也可，当手工便签框用",
                    },
                ),
                "text": (
                    "STRING",
                    {
                        "default": "",
                        "multiline": True,
                        "dynamicPrompts": False,
                        "tooltip": "提示词正文，可直接在这里修改",
                    },
                ),
                "filename_prefix": (
                    "STRING",
                    {"default": "H3_prompt", "tooltip": "保存文件名前缀"},
                ),
                "output_dir": (
                    "STRING",
                    {
                        "default": "prompts",
                        "tooltip": "保存目录：相对 ComfyUI/output 的子目录（如 prompts、我的项目），或填绝对路径",
                    },
                ),
                "file_format": (
                    ["txt", "md", "json"],
                    {"default": "txt", "tooltip": "保存格式：txt 纯文本 / md 带标题 / json 结构化"},
                ),
                "save_to_file": (
                    "BOOLEAN",
                    {"default": False, "tooltip": "勾选后把文本框内容保存到文件"},
                ),
            },
        }

    RETURN_TYPES = ("STRING",)
    RETURN_NAMES = ("text",)
    FUNCTION = "process"
    OUTPUT_NODE = True
    CATEGORY = "H3/Utilities"

    def process(self, incoming=None, text="", filename_prefix="H3_prompt",
                output_dir="prompts", file_format="txt", save_to_file=False):
        edited = (text or "").strip()
        final = edited or (incoming or "")

        saved_path = ""
        if save_to_file and final:
            try:
                import json as _json

                d = (output_dir or "prompts").strip() or "prompts"
                # 绝对路径直接用；相对路径当作 ComfyUI/output 下的子目录
                out_dir = d if os.path.isabs(d) else os.path.join(folder_paths.get_output_directory(), d)
                os.makedirs(out_dir, exist_ok=True)
                stamp = datetime.datetime.now().strftime("%Y%m%d_%H%M%S")
                safe_prefix = "".join(
                    c for c in str(filename_prefix or "H3_prompt")
                    if c not in '\\/:*?"<>|'
                ) or "H3_prompt"
                fmt = str(file_format or "txt").strip().lower()
                if fmt not in ("txt", "md", "json"):
                    fmt = "txt"
                path = os.path.join(out_dir, f"{safe_prefix}_{stamp}.{fmt}")
                if fmt == "json":
                    payload = {
                        "prompt": final,
                        "source": "edited" if edited else "upstream",
                        "created_at": datetime.datetime.now().isoformat(timespec="seconds"),
                    }
                    content = _json.dumps(payload, ensure_ascii=False, indent=2)
                elif fmt == "md":
                    content = "# H3 Prompt\n\n%s\n" % final
                else:
                    content = final
                with open(path, "w", encoding="utf-8") as fh:
                    fh.write(content)
                saved_path = path
            except Exception as exc:  # 保存失败不应中断生成
                saved_path = "ERROR: %s" % exc

        return {
            "ui": {"incoming": [incoming or ""], "saved_path": [saved_path]},
            "result": (final,),
        }


NODE_CLASS_MAPPINGS = {"H3PromptOutputBox": H3PromptOutputBox}
NODE_DISPLAY_NAME_MAPPINGS = {"H3PromptOutputBox": "H3 提示词输出框（可编辑/可保存）"}
