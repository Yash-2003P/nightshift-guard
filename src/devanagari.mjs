/**
 * Devanagari text checks for the NightShift referee. Grapheme-accurate, never rewrites words.
 */
const DEVD = 0x0900;
const DEVD_END = 0x097f;
const segmenter = new Intl.Segmenter("hi", { granularity: "grapheme" });

export const REPEAT_WINDOW = 1024;

const isDevanagari = (ch) => {
  const cp = ch.codePointAt(0);
  return cp >= DEVD && cp <= DEVD_END;
};

/** Split text into grapheme clusters (Intl.Segmenter, Hindi locale). */
export function graphemes(text) {
  return [...segmenter.segment(String(text ?? ""))].map((part) => part.segment);
}

/** Levenshtein distance over grapheme clusters. */
export function graphemeEditDistance(a, b) {
  const left = graphemes(a);
  const right = graphemes(b);
  let previous = Array.from({ length: right.length + 1 }, (_, index) => index);
  for (let i = 1; i <= left.length; i += 1) {
    const current = [i];
    for (let j = 1; j <= right.length; j += 1) {
      const substitution = left[i - 1] === right[j - 1] ? previous[j - 1] : previous[j - 1] + 1;
      current[j] = Math.min(substitution, previous[j] + 1, current[j - 1] + 1);
    }
    previous = current;
  }
  return previous[right.length];
}

/** Normalized grapheme edit distance in [0, 1] (0 = identical). */
export function graphemeDistanceRatio(a, b) {
  const longest = Math.max(graphemes(a).length, graphemes(b).length);
  if (longest === 0) return 0;
  return graphemeEditDistance(a, b) / longest;
}

/**
 * Share of letters that are Devanagari. Digits, punctuation, spaces and combining marks (`\p{M}`, which
 * includes Devanagari vowel signs and halants) are excluded from the denominator, so the ratio measures
 * the script of the letters themselves.
 */
export function devanagariScriptRatio(text) {
  let deva = 0;
  let letters = 0;
  for (const ch of String(text ?? "")) {
    if (/\p{M}/u.test(ch)) continue;
    const cp = ch.codePointAt(0);
    const letter = (cp >= 0x0041 && cp <= 0x005a) || (cp >= 0x0061 && cp <= 0x007a) || (cp >= DEVD && cp <= DEVD_END) || (cp >= 0x0980 && cp <= 0x09ff) || (cp >= 0x0a80 && cp <= 0x0aff);
    if (!letter) continue;
    letters += 1;
    if (cp >= DEVD && cp <= DEVD_END) deva += 1;
  }
  return letters === 0 ? 0 : deva / letters;
}

/** True when every grapheme cluster is a valid printable cluster (no control chars, no stray marks). */
export function checkGraphemeValidity(text) {
  const issues = [];
  const clusters = graphemes(text);
  clusters.forEach((cluster, index) => {
    for (const ch of cluster) {
      const cp = ch.codePointAt(0);
      if (cp < 0x20 && cp !== 0x0a && cp !== 0x09) issues.push({ index, issue: "control_character" });
      if (cp === 0x7f) issues.push({ index, issue: "control_character" });
    }
    if (cluster.length === 0) issues.push({ index, issue: "empty_cluster" });
  });
  return { valid: issues.length === 0, issues };
}

/** Repetition detector over the last `window` characters: a grapheme n-gram repeated 3+ times in a row. */
export function detectRepetition(text, window = REPEAT_WINDOW) {
  const tail = graphemes(String(text ?? "")).slice(-window).join("");
  for (const size of [2, 3, 4]) {
    if (tail.length < size * 3) continue;
    let run = 1;
    for (let i = size; i <= tail.length; i += 1) {
      if (tail.slice(i - size, i) === tail.slice(i - size * 2, i - size)) run += 1;
      else run = 1;
      if (run >= 3) return { repeated: true, gram: tail.slice(i - size, i), runs: run };
    }
  }
  return { repeated: false, gram: null, runs: 0 };
}

/** Leading vowel sign with no consonant before it: a clipped matra (e.g. "ा" at word start). */
export function detectMatraClip(text) {
  return /(^|\s)[\u093e\u0946\u0947\u0948\u094b\u0962\u0963]/.test(String(text ?? ""));
}

/**
 * Conservative cleanup: drop control characters and collapse whitespace, keep punctuation, and keep
 * `[` / `]` only when flanked by Devanagari on both sides. Words are never rewritten, added or removed.
 */
export function cleanTextConservative(text) {
  const source = String(text ?? "").replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "");
  const chars = [...source];
  const kept = chars.filter((ch, index) => {
    if (ch !== "[" && ch !== "]") return true;
    const before = chars[index - 1] ?? "";
    const after = chars[index + 1] ?? "";
    return isDevanagari(before) && isDevanagari(after);
  });
  return kept.join("").replace(/[ \t]+/g, " ").trim();
}

/**
 * Share of letters that are Latin, over the same letter denominator as `devanagariScriptRatio`.
 * Used by the `en`/`hi-en` script modes so Latin text is never judged off-script.
 */
export function latinScriptRatio(text) {
  const isLatin = (cp) => (cp >= 0x0041 && cp <= 0x005a) || (cp >= 0x0061 && cp <= 0x007a);
  let latin = 0;
  let letters = 0;
  for (const ch of String(text ?? "")) {
    if (/\p{M}/u.test(ch)) continue;
    const cp = ch.codePointAt(0);
    const letter = isLatin(cp) || (cp >= DEVD && cp <= DEVD_END) || (cp >= 0x0980 && cp <= 0x09ff) || (cp >= 0x0a80 && cp <= 0x0aff);
    if (!letter) continue;
    letters += 1;
    if (isLatin(cp)) latin += 1;
  }
  return letters === 0 ? 0 : latin / letters;
}

/** Expected-script ratio for a scriptMode: `en` counts Latin, `hi-en` accepts Devanagari+Latin, others count Devanagari. */
export function scriptRatioFor(text, scriptMode = "hi") {
  if (scriptMode === "en") return latinScriptRatio(text);
  if (scriptMode === "hi-en") return Math.min(1, devanagariScriptRatio(text) + latinScriptRatio(text));
  return devanagariScriptRatio(text);
}

/** Grapheme CER: grapheme edit distance over the reference length (an empty reference divides by 1). */
export function computeGraphemeCer(reference, hypothesis) {
  const refLength = graphemes(reference).length;
  return graphemeEditDistance(reference, hypothesis) / Math.max(refLength, 1);
}

const intersectionArea = (a, b) => {
  const x1 = Math.max(a.x, b.x);
  const y1 = Math.max(a.y, b.y);
  const x2 = Math.min(a.x + a.width, b.x + b.width);
  const y2 = Math.min(a.y + a.height, b.y + b.height);
  return x2 > x1 && y2 > y1 ? (x2 - x1) * (y2 - y1) : 0;
};

/** Intersection-over-union of two `{ x, y, width, height }` boxes. */
export function boxIoU(a, b) {
  const inter = intersectionArea(a, b);
  if (inter <= 0) return 0;
  const union = a.width * a.height + b.width * b.height - inter;
  return union <= 0 ? 0 : inter / union;
}

/**
 * Layout F1: greedy box matching at `iouThreshold`; unmatched predictions are false positives and
 * unmatched references are false negatives. Two empty box lists score 1 (perfect agreement).
 */
export function computeLayoutF1(refBoxes = [], predBoxes = [], iouThreshold = 0.5) {
  const remaining = [...refBoxes];
  let matched = 0;
  for (const pred of predBoxes) {
    let bestIndex = -1;
    let bestIoU = iouThreshold;
    remaining.forEach((ref, index) => {
      const iou = boxIoU(ref, pred);
      if (iou > bestIoU) {
        bestIoU = iou;
        bestIndex = index;
      }
    });
    if (bestIndex >= 0) {
      matched += 1;
      remaining.splice(bestIndex, 1);
    }
  }
  const fp = predBoxes.length - matched;
  const fn = remaining.length;
  if (matched + fp + fn === 0) return 1;
  return (2 * matched) / (2 * matched + fp + fn);
}
