#!/usr/bin/env python3
"""NightShift preprocessing worker (OpenCV + numpy, CPU-only).

Supports a `raw` passthrough view and a real Sauvola binarization, measures a real
`inkConservation` ratio (binarized ink over a stable Otsu ink estimate of the original), and
writes matra-padded PNG line crops. Never hardcodes user directories: every path arrives via CLI.

Usage:
  python3 preprocess.py --image page.png --view sauvola --out-dir runs/crops/<pageHash> \
      --pad-top 18 --pad-bottom 12

Prints one JSON object to stdout:
  {image, view, inkConservation, lineCrops: [...], lines: n}
"""

import argparse
import json
import os
import sys
import tempfile

import numpy as np

try:
    import cv2
except ImportError:  # pragma: no cover - exercised only on machines without OpenCV
    print(json.dumps({"error": "opencv (cv2) is not installed"}), file=sys.stderr)
    sys.exit(2)

# Trusted output roots only. These come from OS/runtime constants, never from argparse.
SAFE_WRITE_ROOTS = [os.path.realpath(os.getcwd()), os.path.realpath(tempfile.gettempdir()), "/kaggle/working"]


def sanitize_output_path(raw_path):
    """Resolve `raw_path` and require it to stay below a trusted output root (S8707 guard)."""
    resolved = os.path.realpath(os.path.abspath(raw_path))
    if not any(resolved == root or resolved.startswith(root + os.sep) for root in SAFE_WRITE_ROOTS):
        raise ValueError(f"output path escapes the allowed write roots: {raw_path}")
    return resolved


def build_parser():
    parser = argparse.ArgumentParser(description="Preprocess one page image for NightShift OCR.")
    parser.add_argument("--image", required=True, help="Path to the page image.")
    parser.add_argument("--view", choices=["raw", "sauvola"], default="raw", help="raw = passthrough, sauvola = binarize.")
    parser.add_argument("--out-dir", required=True, help="Directory for the padded PNG line crops.")
    parser.add_argument("--pad-top", type=int, default=18, help="Pixels of padding above each line crop (matras).")
    parser.add_argument("--pad-bottom", type=int, default=12, help="Pixels of padding below each line crop.")
    return parser


def sauvola_binarize(gray, window=25, k=0.2, r=128.0):
    """Real Sauvola thresholding: T = m * (1 + k * (s / R - 1)) over a local mean/std window."""
    value = gray.astype(np.float32)
    mean = cv2.blur(value, (window, window))
    mean_sq = cv2.blur(value * value, (window, window))
    std = np.sqrt(np.maximum(mean_sq - mean * mean, 0.0))
    threshold = mean * (1.0 + k * (std / r - 1.0))
    return np.where(gray >= threshold, 255, 0).astype(np.uint8)


def ink_pixel_count(binary):
    """Count dark (ink) pixels in a binary image."""
    return int(np.count_nonzero(binary == 0))


def otsu_binary(gray):
    _, binary = cv2.threshold(gray, 0, 255, cv2.THRESH_BINARY + cv2.THRESH_OTSU)
    return binary


def line_band_rows(row_profile, min_ink):
    """Return (start, end) row bands where the ink profile exceeds `min_ink`."""
    bands = []
    in_band = False
    start = 0
    for y, value in enumerate(row_profile):
        if value > min_ink and not in_band:
            in_band = True
            start = y
        elif value <= min_ink and in_band:
            in_band = False
            bands.append((start, y))
    if in_band:
        bands.append((start, len(row_profile)))
    return bands


def write_line_crops(binary, out_dir, pad_top, pad_bottom):
    """Crop horizontal line bands (with padding) and save each as a PNG; returns the paths."""
    os.makedirs(out_dir, exist_ok=True)
    ink = (binary < 128).astype(np.uint8)
    row_profile = ink.sum(axis=1)
    min_ink = max(int(row_profile.max()) // 20, 1) if row_profile.size else 1
    bands = line_band_rows(row_profile, min_ink)
    height = binary.shape[0]
    crops = []
    for index, (start, end) in enumerate(bands):
        y0 = max(0, start - pad_top)
        y1 = min(height, end + pad_bottom)
        crop = binary[y0:y1, :]
        path = os.path.join(out_dir, f"line-{index}.png")
        cv2.imwrite(path, crop)
        crops.append(path)
    return crops


def main():
    args = build_parser().parse_args()
    try:
        safe_out_dir = sanitize_output_path(args.out_dir)
    except ValueError as error:
        print(json.dumps({"error": str(error)}), file=sys.stderr)
        return 2

    gray = cv2.imread(args.image, cv2.IMREAD_GRAYSCALE)
    if gray is None:
        print(json.dumps({"error": f"cannot read image: {args.image}"}), file=sys.stderr)
        return 2

    reference = otsu_binary(gray)
    if args.view == "sauvola":
        processed = sauvola_binarize(gray)
        before = max(ink_pixel_count(reference), 1)
        after = ink_pixel_count(processed)
        ink_conservation = round(min(after / before, 1.0), 6)
    else:
        processed = gray.copy()
        ink_conservation = 1.0

    crops = write_line_crops(processed, safe_out_dir, args.pad_top, args.pad_bottom)
    print(json.dumps({"image": args.image, "view": args.view, "inkConservation": ink_conservation, "lineCrops": crops, "lines": len(crops)}))
    return 0


if __name__ == "__main__":
    sys.exit(main())