#!/usr/bin/env node
/** Deterministic NightShift preflight/doctor checks. Never runs an engine or writes dataset artifacts. */
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { resolvePythonBin } from "./engines.mjs";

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

  return { ok: checks.every((check) => check.ok), checks };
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
