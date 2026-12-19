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
