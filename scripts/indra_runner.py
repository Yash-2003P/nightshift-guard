#!/usr/bin/env python3
"""Indra OCR runner for the NightShift data plane.

Calls the default `indra_ocr.load(threads=4, words=True)` and prints one JSON object
with `blocks`, `reading_order`, `lines` and `legacy_font_suspect` to stdout.
Indra is the layout + reading-order + tables + legacy-font audit engine and the cheap
voter; it is CPU-only (ONNX) and never the tiny model for Hindi.

Usage: python3 indra_runner.py <image-path> [--threads 4]
"""

import argparse
import json
import sys


def build_parser():
    parser = argparse.ArgumentParser(description="Run Indra OCR on one page image.")
    parser.add_argument("image", help="Path to the page image.")
    parser.add_argument("--threads", type=int, default=4, help="ONNX threads (default 4).")
    return parser


def extract_text(block):
    """Indra returns text on different keys across 1.2/1.3; accept any of them."""
    for key in ("text", "utext", "content"):
        value = block.get(key)
        if isinstance(value, str):
            return value
    return ""


def legacy_font_suspect(lines):
    """A text layer full of private-use-area or replacement chars means a legacy font map."""
    joined = "".join(lines)
    suspects = sum(1 for ch in joined if 0xE000 <= ord(ch) <= 0xF8FF or ch == "\ufffd")
    return bool(joined) and suspects / max(len(joined), 1) > 0.05


def main():
    args = build_parser().parse_args()
    try:
        import indra_ocr
    except ImportError:
        print(json.dumps({"error": "indra_ocr is not installed"}), file=sys.stderr)
        return 2

    indra_ocr.load(threads=args.threads, words=True)
    engine = indra_ocr.Indra()
    output = engine.run_ocr(args.image) if hasattr(engine, "run_ocr") else engine(args.image)

    parsed_blocks = output.get("parsed_blocks", output.get("blocks", []))
    lines = [extract_text(block) for block in parsed_blocks]
    lines = [line for line in lines if line.strip()]
    reading_order = [block.get("block_id", index) for index, block in enumerate(parsed_blocks)]

    print(
        json.dumps(
            {
                "blocks": parsed_blocks,
                "reading_order": reading_order,
                "lines": lines,
                "legacy_font_suspect": legacy_font_suspect(lines),
            }
        )
    )
    return 0


if __name__ == "__main__":
    sys.exit(main())
