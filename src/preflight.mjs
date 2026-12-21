#!/usr/bin/env node
/** Deterministic NightShift preflight/doctor checks. Never runs an engine or writes dataset artifacts. */
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { resolveLlamaServerBin, resolvePythonBin } from "./engines.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, "..");
const REQUIRED_FILES = [
  "nightshift.policy.json",
  "scripts/preprocess.py",
  "scripts/kaggle_batch_ocr.py",
  "scripts/modal_ocr.py",
  "scripts/modal_patram.py",
  "golden/sample-golden.json"
];
const PYTHON_SOURCES = ["scripts/preprocess.py", "scripts/kaggle_batch_ocr.py", "scripts/modal_ocr.py", "scripts/modal_patram.py"];

/** Default repo-relative GGUF weights the live engines look for (override via the .env keys). */
const GGUF_MODELS = [
  ["models.surya", "SURYA_GGUF_MODEL", "models/surya-2.5/surya-2.5-Q8_0.gguf"],
  ["models.indicOcr", "INDIC_OCR_GGUF_MODEL", "models/indic-ocr/IndicBlockOCR-Q8_0.gguf"],
  ["models.chitrapathak", "CHITRAPATHAK_GGUF_MODEL", "models/chitrapathak-2/Chitrapathak-2.Q5_K_M.gguf"],
  ["models.chandra", "CHANDRA_GGUF_MODEL", "models/chandra-2/chandra-ocr-2.Q4_K_M.gguf"]
];

/** Run every deterministic check and return `{ ok, checks }`; no engine is started. */
export function runDoctor() {
  const checks = [];
  const add = (name, ok, detail) => checks.push({ name, ok: Boolean(ok), detail: String(detail ?? "") });

  for (const relative of REQUIRED_FILES) {
    const path = join(ROOT, relative);
    add(`file:${relative}`, existsSync(path), existsSync(path) ? "present" : "missing");
  }

  try {
    const policy = JSON.parse(readFileSync(join(ROOT, "nightshift.policy.json"), "utf8"));
    add("policy:parse", policy && typeof policy === "object", "nightshift.policy.json parsed");
  } catch (error) {
    add("policy:parse", false, error instanceof Error ? error.message : String(error));
  }

  const pythonBin = resolvePythonBin();
  const compile = spawnSync(pythonBin, ["-m", "py_compile", ...PYTHON_SOURCES.map((file) => join(ROOT, file))], {
    cwd: ROOT,
    encoding: "utf8",
    timeout: 30_000
  });
  add(
    "python:compile",
    compile.status === 0,
    compile.status === 0 ? `${pythonBin} compiled ${PYTHON_SOURCES.length} workers` : String(compile.stderr || compile.error || compile.status).trim()
  );

  // Environment status reports: they describe what is configured and never fail the preflight,
  // because a keyless/mock checkout legitimately has none of these.
  const status = (name, ok, detail) => checks.push({ name, ok: Boolean(ok), detail: String(detail ?? ""), informational: true });
  const llamaBin = resolveLlamaServerBin();
  status("llamaServer", llamaBin !== "llama-server" || existsSync(llamaBin), existsSync(llamaBin) ? llamaBin : "not found; falls back to PATH");
  for (const [name, envKey, defaultRelative] of GGUF_MODELS) {
    const configured = process.env[envKey] ?? "";
    const modelPath = configured || join(ROOT, defaultRelative);
    status(name, existsSync(modelPath), configured ? `${envKey}=${configured}` : `default ${defaultRelative}`);
  }
  status("nimConfigured", Boolean(process.env.NVIDIA_NIM_API_KEY), process.env.NVIDIA_NIM_API_KEY ? "true" : "false");

  const blocking = checks.filter((check) => !check.informational);
  return { ok: blocking.every((check) => check.ok), checks };
}

/** Print the doctor result and return its process exit code. */
export function doctorMain(argv = process.argv.slice(2)) {
  const result = runDoctor();
  console.log(JSON.stringify(result, null, 2));
  return result.ok ? 0 : 1;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const [command] = process.argv.slice(2);
  if (command !== "doctor") {
    console.error("usage: node src/preflight.mjs doctor");
    process.exitCode = 1;
  } else {
    process.exitCode = doctorMain();
  }
}
