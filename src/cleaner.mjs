/**
 * Conservative line cleaning: whole-line drop rules with reason codes. Kept text is only
 * whitespace/bracket-cleaned; words are never rewritten, added or removed.
 */
import { cleanTextConservative, detectMatraClip, detectRepetition, devanagariScriptRatio } from "./devanagari.mjs";

export const DROP_CODES = ["matra_clip", "binarization_loss", "repetition", "layout_mismatch", "abstained", "legacy_font"];

/** Reason codes a line earns on its own merits (before engine/referee codes are merged in). */
export function dropReasonsFor(text, { policy = {}, expectedScript = "devanagari", inkRatio } = {}) {
  const reasons = new Set();
  if (detectMatraClip(text)) reasons.add("matra_clip");
  if (detectRepetition(text).repeated) reasons.add("repetition");
  const trimmed = String(text ?? "").trim();
  if (trimmed.length > 0 && expectedScript === "devanagari") {
    const rejectRatio = policy.devanagariRatioReject ?? 0.1;
    if (devanagariScriptRatio(trimmed) < rejectRatio) reasons.add("binarization_loss");
  }
  if (typeof policy.minInkConservation === "number" && typeof inkRatio === "number" && inkRatio < policy.minInkConservation) {
    reasons.add("binarization_loss");
  }
  return [...reasons];
}

/**
 * Split lines into kept (conservatively cleaned) and dropped (with reason codes). `lines` may hold
 * strings or `{ text, reasonCodes?, inkRatio? }` records; engine/referee codes pass through.
 */
export function cleanLines(lines, { policy = {} } = {}) {
  const kept = [];
  const dropped = [];
  for (const line of lines) {
    const record = typeof line === "string" ? { text: line } : line;
    const own = dropReasonsFor(record.text, { policy, inkRatio: record.inkRatio });
    const carried = (record.reasonCodes ?? []).filter((code) => DROP_CODES.includes(code));
    const reasons = [...new Set([...own, ...carried])].sort((a, b) => a.localeCompare(b));
    if (reasons.length > 0) dropped.push({ text: record.text, reasonCodes: reasons });
    else kept.push(cleanTextConservative(record.text));
  }
  return { kept, dropped };
}
