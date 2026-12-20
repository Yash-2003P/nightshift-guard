/**
 * Conservative line cleaning: whole-line drop rules with reason codes. Kept text is only
 * whitespace/bracket-cleaned; words are never rewritten, added or removed.
 */
import { cleanTextConservative, detectMatraClip, detectRepetition, scriptRatioFor } from "./devanagari.mjs";

export const DROP_CODES = ["matra_clip", "binarization_loss", "repetition", "layout_mismatch", "abstained", "legacy_font"];

/** Reason codes a line earns on its own merits (before engine/referee codes are merged in). */
export function dropReasonsFor(text, { policy = {}, expectedScript = "devanagari", inkRatio, scriptMode } = {}) {
  const mode = scriptMode ?? policy.scriptMode ?? (expectedScript === "devanagari" ? "hi" : expectedScript);
  const reasons = new Set();
  if (detectMatraClip(text)) reasons.add("matra_clip");
  if (detectRepetition(text).repeated) reasons.add("repetition");
  const trimmed = String(text ?? "").trim();
  if (trimmed.length > 0 && mode !== "en") {
    const rejectRatio = policy.devanagariRatioReject ?? 0.1;
    if (scriptRatioFor(trimmed, mode) < rejectRatio) reasons.add("binarization_loss");
  }
  if (typeof policy.minInkConservation === "number" && typeof inkRatio === "number" && inkRatio < policy.minInkConservation) {
    reasons.add("binarization_loss");
  }
  return [...reasons].sort((a, b) => a.localeCompare(b));
}

/**
 * Split lines into kept (conservatively cleaned) and dropped (with reason codes). `lines` may hold
 * strings or `{ text, reasonCodes?, inkRatio? }` records; engine/referee codes pass through.
 */
const splitLineItems = (text) =>
  String(text ?? "")
    .split("\n")
    .map((part) => part.trim())
    .filter((part) => part.length > 0);

const normalizeForDedupe = (text) => String(text ?? "").replace(/\s+/g, " ").trim();

export function cleanLines(lines, { policy = {}, scriptMode } = {}) {
  const mode = scriptMode ?? policy.scriptMode ?? "hi";
  const seen = new Set();
  const kept = [];
  const dropped = [];
  for (const line of lines) {
    const record = typeof line === "string" ? { text: line } : line;
    for (const item of splitLineItems(record.text)) {
      const own = dropReasonsFor(item, { policy, scriptMode: mode, inkRatio: record.inkRatio });
      const carried = (record.reasonCodes ?? []).filter((code) => DROP_CODES.includes(code));
      const reasons = [...new Set([...own, ...carried])].sort((a, b) => a.localeCompare(b));
      if (reasons.length > 0) {
        dropped.push({ text: item, reasonCodes: reasons });
        continue;
      }
      const key = normalizeForDedupe(item);
      if (seen.has(key)) continue;
      seen.add(key);
      kept.push(cleanTextConservative(item));
    }
  }
  return { kept, dropped };
}
