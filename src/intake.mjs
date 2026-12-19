/**
 * Page intake: content hash, duplicate skip, legacy-font text-layer audit and matra-safe bbox padding.
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

import { devanagariScriptRatio } from "./devanagari.mjs";

/** SHA-256 of a page: bytes when given, otherwise the stable text of the page record. */
export function pageHash(bytes) {
  const buffer = Buffer.isBuffer(bytes) ? bytes : Buffer.from(String(bytes ?? ""), "utf8");
  return createHash("sha256").update(buffer).digest("hex");
}

export function hashFile(filePath) {
  return pageHash(readFileSync(filePath));
}

/**
 * A non-empty text layer whose script does not match the page's expected script suggests the PDF
 * embedded a legacy (non-Unicode) font mapping: the text layer lies, so flag it for the shift lead.
 */
export function auditLegacyFont({ textLayer = "", policy = {} } = {}) {
  const scriptRatio = devanagariScriptRatio(textLayer);
  const rejectRatio = policy.devanagariRatioReject ?? 0.1;
  const nonEmpty = String(textLayer).trim().length > 0;
  return { scriptRatio, legacy_font_suspect: nonEmpty && scriptRatio < rejectRatio };
}

/** Pad a bbox upward and downward so matras above and below the line survive the crop. */
export function expandMatraBbox(bbox, policy = {}) {
  const top = policy.matraPadTop ?? 18;
  const bottom = policy.matraPadBottom ?? 12;
  return { x: bbox.x, y: bbox.y - top, width: bbox.width, height: bbox.height + top + bottom };
}

/** Intake gate for one page: hash it, skip known duplicates, audit its text layer, pad its bboxes. */
export function intakePage({ page, memory, policy = {} }) {
  const hash = page.pageHash ?? pageHash(page.bytes ?? page.path ?? page.text ?? "");
  if (memory?.isKnownPage(hash)) return { pageHash: hash, duplicate: true };
  const audit = auditLegacyFont({ textLayer: page.textLayer ?? "", policy });
  memory?.markPage(hash);
  return {
    pageHash: hash,
    duplicate: false,
    scriptRatio: audit.scriptRatio,
    legacy_font_suspect: audit.legacy_font_suspect,
    matraPadded: (page.bboxes ?? []).map((bbox) => expandMatraBbox(bbox, policy))
  };
}
