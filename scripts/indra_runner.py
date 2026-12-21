#!/usr/bin/env python3
"""Indra OCR runner for the NightShift data plane.

Calls `indra_ocr.load(threads=4, words=True)`, whose `Converter.convert(image)` is a generator
yielding `(idx, page)`, and prints one JSON object with `text`, `blocks`, `reading_order`, `lines`,
`lineObjects` and `legacy_font_suspect` to stdout. Indra is the layout + reading-order + tables +
legacy-font audit engine and the cheap voter; it is CPU-only (ONNX) and never the tiny model for
Hindi.

Usage: python3 indra_runner.py <image-path> [--threads 4]
"""

import argparse
import json
import os
import sys
import tempfile

# Trusted input roots only. These come from OS/runtime constants, never from argparse.
SAFE_READ_ROOTS = [
    os.path.realpath(os.getcwd()),
    os.path.realpath(os.path.expanduser("~")),
    os.path.realpath(tempfile.gettempdir()),
    "/mnt",
    "/kaggle",
]


def sanitize_image_path(raw_path):
    """Resolve `raw_path` and require it to stay below a trusted input root (S8707 guard)."""
    resolved = os.path.realpath(raw_path)
    for root in SAFE_READ_ROOTS:
        real_root = os.path.realpath(root)
        if resolved == real_root or resolved.startswith(real_root + os.sep):
            return resolved
    raise ValueError(f"image path escapes the allowed input roots: {raw_path}")


def build_parser():
    parser = argparse.ArgumentParser(description="Run Indra OCR on one page image.")
    parser.add_argument("image", help="Path to the page image.")
    parser.add_argument("--threads", type=int, default=4, help="ONNX threads (default 4).")
    return parser


def jsonable(value):
    """Coerce numpy scalars, tuples and plain objects into JSON-serializable values."""
    if value is None or isinstance(value, (bool, int, float, str)):
        return value
    if isinstance(value, dict):
        return {str(key): jsonable(item) for key, item in value.items()}
    if isinstance(value, (list, tuple)):
        return [jsonable(item) for item in value]
    tolist = getattr(value, "tolist", None)
    if callable(tolist):
        return jsonable(tolist())
    if hasattr(value, "__dict__"):
        return {str(key): jsonable(item) for key, item in vars(value).items() if not str(key).startswith("_")}
    return str(value)


def legacy_font_suspect(line_texts):
    """A text layer full of private-use-area or replacement chars means a legacy font map."""
    joined = "".join(line_texts)
    suspects = sum(1 for ch in joined if 0xE000 <= ord(ch) <= 0xF8FF or ch == "\ufffd")
    return bool(joined) and suspects / max(len(joined), 1) > 0.05


def main():
    args = build_parser().parse_args()
    try:
        import indra_ocr
    except ImportError:
        print(json.dumps({"error": "indra_ocr is not installed"}), file=sys.stderr)
        return 2

    try:
        safe_image = sanitize_image_path(args.image)
    except ValueError as error:
        print(json.dumps({"error": str(error)}), file=sys.stderr)
        return 2

    try:
        conv = indra_ocr.load(threads=args.threads, words=True)
        page = None
        for _idx, yielded in conv.convert(safe_image):
            page = yielded
            break
    except Exception as error:  # noqa: BLE001 - report any engine failure as structured JSON
        print(json.dumps({"error": f"indra convert failed: {error}"}), file=sys.stderr)
        return 2

    if page is None:
        print(json.dumps({"error": f"indra produced no page for {safe_image}"}), file=sys.stderr)
        return 2

    text = getattr(page, "text", None)
    if text is None:
        text = getattr(page, "markdown", None)
    text = "" if text is None else str(text)

    raw_blocks = list(getattr(page, "blocks", None) or [])
    blocks = [jsonable(block) for block in raw_blocks]

    raw_lines = list(getattr(page, "lines", None) or [])
    line_objects = [
        {
            "text": str(getattr(line, "text", "") or ""),
            "box": list(getattr(line, "box", None) or []),
            "conf": getattr(line, "conf", None),
        }
        for line in raw_lines
    ]
    line_texts = [line.text for line in raw_lines if str(getattr(line, "text", "") or "").strip()]

    reading_order = getattr(page, "reading_order", None)
    if reading_order is None:
        reading_order = [
            block.get("block_id", index) if isinstance(block, dict) else index for index, block in enumerate(raw_blocks)
        ]

    print(
        json.dumps(
            jsonable(
                {
                    "text": text,
                    "blocks": blocks,
                    "reading_order": reading_order,
                    "lines": line_texts,
                    "lineObjects": line_objects,
                    "legacy_font_suspect": legacy_font_suspect(line_texts),
                }
            ),
            ensure_ascii=False,
        )
    )
    return 0


if __name__ == "__main__":
    sys.exit(main())
