/**
 * Dataset builder: deterministic train/val/test split by pageHash (SHA-256 bucket), plus page-level
 * JSON, line-level SFT JSONL, DPO pairs, GRPO specs, hard cases and a manifest. Same input hash ->
 * same split, forever. Image references are stored as POSIX-normalized RELATIVE paths so datasets
 * work across Linux, WSL, Windows, Modal and Kaggle.
 */
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";

export const SPLITS = { TRAIN: "train", VAL: "val", TEST: "test" };
export const TRAIN_UNTIL = 70;
export const VAL_UNTIL = 85;

const SFT_SYSTEM = "You are a conservative OCR cleaner for printed Devanagari. Never rewrite words.";

/** Map a page hash to its deterministic split: 70% train, 15% val, 15% test. */
export function splitForPage(pageHash) {
  const digest = createHash("sha256").update(String(pageHash ?? "")).digest("hex");
  const bucket = Number.parseInt(digest.slice(0, 8), 16) % 100;
  if (bucket < TRAIN_UNTIL) return SPLITS.TRAIN;
  if (bucket < VAL_UNTIL) return SPLITS.VAL;
  return SPLITS.TEST;
}

/**
 * Normalize an image reference to a POSIX-style path. When it is absolute and inside `rootDir`, it
 * is made relative to that root (e.g. `crops/<pageHash>/line-0.png`); otherwise it is only
 * POSIX-normalized. Never returns a bare Windows path.
 */
export function toPosixRelative(imageRef, rootDir) {
  const posix = String(imageRef ?? "").replace(/\\/g, "/");
  if (!posix) return "";
  if (!rootDir) return posix;
  const abs = resolve(rootDir, posix);
  const rel = relative(resolve(rootDir), abs);
  if (!rel || rel.startsWith("..") || isAbsolute(rel)) return posix;
  return rel.replace(/\\/g, "/");
}

const writeJsonl = (file, rows) => writeFileSync(file, rows.map((row) => JSON.stringify(row)).join("\n") + (rows.length ? "\n" : ""), "utf8");

/**
 * Build the dataset from page records `{ pageHash, decision?, hardCase?, reasonCodes?, lines? }`
 * where a line is `{ text, rejectedText?, imageRef? }`. Writes all six artifacts into `outDir`
 * and returns `{ outDir, counts, manifest }`.
 */
export function buildDataset({ pages, outDir = "dataset", generatedAt = new Date().toISOString() } = {}) {
  mkdirSync(outDir, { recursive: true });
  const sorted = [...pages].sort((a, b) => String(a.pageHash).localeCompare(String(b.pageHash)));
  const counts = { train: 0, val: 0, test: 0 };
  const pageLevel = [];
  const sft = [];
  const dpo = [];
  const grpo = [];
  const hardCases = [];

  for (const page of sorted) {
    const split = splitForPage(page.pageHash);
    counts[split] += 1;
    const lines = page.lines ?? [];
    pageLevel.push({ pageHash: page.pageHash, split, lines: lines.length, decision: page.decision ?? "accept", hardCase: Boolean(page.hardCase) });
    for (const line of lines) {
      const userContent = line.imageRef ? { type: "image", path: toPosixRelative(line.imageRef, outDir) } : String(line.imageRef ?? page.pageHash);
      sft.push({ split, messages: [{ role: "system", content: SFT_SYSTEM }, { role: "user", content: userContent }, { role: "assistant", content: line.text }] });
      const rejected = String(line.rejectedText ?? "");
      if (rejected && rejected !== String(line.text ?? "")) {
        dpo.push({ split, prompt: toPosixRelative(line.imageRef ?? "", outDir) || String(page.pageHash), chosen: line.text, rejected: rejected });
      }
      if (page.hardCase) hardCases.push({ split, pageHash: page.pageHash, reasonCodes: page.reasonCodes ?? [], text: line.text });
    }
    grpo.push({
      split,
      pageHash: page.pageHash,
      reward: { graphemeCerTarget: 0.02, layoutF1Target: 0.9, reasonCodes: page.reasonCodes ?? [], hardCase: Boolean(page.hardCase) }
    });
  }

  writeFileSync(join(outDir, "page_level.json"), JSON.stringify(pageLevel, null, 2), "utf8");
  writeJsonl(join(outDir, "line_level_sft.jsonl"), sft);
  writeJsonl(join(outDir, "dpo.jsonl"), dpo);
  writeJsonl(join(outDir, "grpo_specs.jsonl"), grpo);
  writeJsonl(join(outDir, "hard_cases.jsonl"), hardCases);
  const manifest = {
    generatedAt,
    splitPolicy: { hash: "sha256(pageHash)", bucket: "first 8 hex chars % 100", trainUntil: TRAIN_UNTIL, valUntil: VAL_UNTIL },
    counts,
    files: ["page_level.json", "line_level_sft.jsonl", "dpo.jsonl", "grpo_specs.jsonl", "hard_cases.jsonl"]
  };
  writeFileSync(join(outDir, "manifest.json"), JSON.stringify(manifest, null, 2), "utf8");
  return { outDir, counts, manifest };
}