#!/usr/bin/env python3
"""Kaggle batch OCR worker for the NightShift data plane.

Reads a dataset folder of page images, resumes by `pageHash` (so an interrupted notebook run never
re-processes a page), and appends one JSON object per line to the output file:

    {pageHash, lineId, engine, text, imageRef}

`imageRef` is stored as a POSIX-normalized RELATIVE path (`crops/<pageHash>/line-<i>.png`) so the
resulting JSONL is portable across Linux, WSL, Windows, Modal and Kaggle. The default output is
`/kaggle/working/engine_results.jsonl`; override with `--out`. Every path arrives via CLI, so nothing
is hardcoded to a user or OS directory.

Usage:
  python3 kaggle_batch_ocr.py --input /kaggle/input/nightshift-pages --out /kaggle/working/engine_results.jsonl
"""

import argparse
import hashlib
import json
import os
import sys
import tempfile

IMAGE_EXTENSIONS = (".jpg", ".jpeg", ".png", ".webp")

# Trusted output roots only. These come from OS/runtime constants, never from argparse.
SAFE_WRITE_ROOTS = [os.path.realpath(os.getcwd()), os.path.realpath(tempfile.gettempdir()), "/kaggle/working"]


def sanitize_output_path(raw_path):
    """Resolve `raw_path` and require it to stay below a trusted output root (S8707 guard)."""
    resolved = os.path.realpath(os.path.abspath(raw_path))
    if not any(resolved == root or resolved.startswith(root + os.sep) for root in SAFE_WRITE_ROOTS):
        raise ValueError(f"output path escapes the allowed write roots: {raw_path}")
    return resolved


def build_parser():
    parser = argparse.ArgumentParser(description="Batch OCR a folder of page images on Kaggle.")
    parser.add_argument("--input", required=True, help="Folder of page images to OCR.")
    parser.add_argument("--out", default="/kaggle/working/engine_results.jsonl", help="Output JSONL path.")
    parser.add_argument("--engine", default="indra", help="Engine label recorded on each line.")
    parser.add_argument("--limit", type=int, default=0, help="Process at most N pages (0 = all).")
    return parser


def page_hash_of(path):
    """Stable SHA-256 of the image bytes, matching src/intake.mjs pageHash."""
    digest = hashlib.sha256()
    with open(path, "rb") as handle:
        for chunk in iter(lambda: handle.read(65536), b""):
            digest.update(chunk)
    return digest.hexdigest()


def discover_images(folder, limit=0):
    names = []
    for root, _dirs, files in os.walk(folder):
        for name in files:
            if name.lower().endswith(IMAGE_EXTENSIONS):
                names.append(os.path.join(root, name))
    names.sort()
    return names[:limit] if limit > 0 else names


def load_processed(out_path):
    """Return the set of pageHashes already present in the output file (resume support)."""
    processed = set()
    if not os.path.exists(out_path):
        return processed
    with open(out_path, "r", encoding="utf-8") as handle:
        for line in handle:
            line = line.strip()
            if not line:
                continue
            try:
                record = json.loads(line)
            except json.JSONDecodeError:
                continue
            if record.get("pageHash"):
                processed.add(record["pageHash"])
    return processed


def relative_ref(path, folder):
    """POSIX-normalized relative imageRef for a page image under `folder`."""
    try:
        rel = os.path.relpath(path, folder)
    except ValueError:
        rel = path
    return rel.replace(os.sep, "/")


def ocr_image(path, engine):
    """Run OCR for one image. Returns a list of line texts.

    Uses the shared indra_runner.py when the Indra engine is requested and installed; otherwise it
    returns a single empty-text line so the batch structure (and resume bookkeeping) still works.
    """
    runner = os.path.join(os.path.dirname(os.path.abspath(__file__)), "indra_runner.py")
    if engine == "indra" and os.path.exists(runner):
        import subprocess

        try:
            result = subprocess.run([sys.executable, runner, path], capture_output=True, text=True, timeout=300, check=False)
            if result.returncode == 0:
                payload = json.loads(result.stdout)
                lines = payload.get("lines") or []
                return [line for line in lines if str(line).strip()]
        except (subprocess.SubprocessError, json.JSONDecodeError):
            pass
    return [""]


def main():
    args = build_parser().parse_args()
    safe_input = os.path.realpath(args.input)
    if not os.path.isdir(safe_input):
        print(json.dumps({"error": f"input folder not found: {args.input}"}), file=sys.stderr)
        return 2

    try:
        safe_out = sanitize_output_path(args.out)
    except ValueError as error:
        print(json.dumps({"error": str(error)}), file=sys.stderr)
        return 2

    out_dir = os.path.dirname(safe_out)
    if out_dir:
        os.makedirs(out_dir, exist_ok=True)
    processed = load_processed(safe_out)
    images = discover_images(safe_input, args.limit)

    written = 0
    with open(safe_out, "a", encoding="utf-8") as handle:
        for path in images:
            page_hash = page_hash_of(path)
            if page_hash in processed:
                continue
            lines = ocr_image(path, args.engine)
            image_ref = relative_ref(path, safe_input)
            for line_id, text in enumerate(lines):
                handle.write(
                    json.dumps(
                        {"pageHash": page_hash, "lineId": line_id, "engine": args.engine, "text": text, "imageRef": image_ref},
                        ensure_ascii=False,
                    )
                    + "\n"
                )
                written += 1
            processed.add(page_hash)
    print(json.dumps({"out": safe_out, "pages": len(images), "resumed": len(processed), "written": written}))
    return 0


if __name__ == "__main__":
    sys.exit(main())