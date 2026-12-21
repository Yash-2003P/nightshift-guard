#!/usr/bin/env node
/**
 * NightShift CLI: demo-crash, run-batch, shift, heal, report, import-results. `shift` is built for
 * long nights on Omega's durable createWorkQueue (JSONL) plus a lockfile, with clean SIGINT/SIGTERM
 * handling. Every path is resolved from flags or env (never a hardcoded user directory), and the
 * batch/shift commands run through `runOrResumePage` so a crash resumes from the atomic checkpoint.
 */
import { spawn } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { createWorkQueue } from "@future-agi/omega-core";

import { cleanLines } from "./cleaner.mjs";
import { buildDataset } from "./dataset.mjs";
import { MOCK_FIXTURE, createEngines } from "./engines.mjs";
import { runHealWorkflow } from "./heal-workflow.mjs";
import { hashFile, pageHash } from "./intake.mjs";
import { createLogger } from "./logger.mjs";
import { createNightshiftMemory } from "./memory.mjs";
import { effectsFile, resumePageFromDisk, runOrResumePage } from "./page-workflow.mjs";
import { doctorMain } from "./preflight.mjs";
import { refereeResults } from "./referee.mjs";
import { writeMorningReport } from "./report.mjs";
import { loadPolicy } from "./verifier.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const HANG_CHILD = join(HERE, "..", "scripts", "hang-probe-child.mjs");
const IMAGE_EXTENSIONS = [".jpg", ".jpeg", ".png", ".webp"];

/** Three deterministic demo pages so every command works keyless. */
export const DEMO_PAGES = [0, 1, 2].map((index) => ({
  pageHash: pageHash(`nightshift-demo-page-${index}`),
  // Page 1 keeps the bare fixture so its mild disagreement lands in the hard-case band; the rest
  // carry a page suffix. Either way every page yields chosen+rejected lines for the dataset.
  text: index === 1 ? MOCK_FIXTURE : `${MOCK_FIXTURE} (पृष्ठ ${index + 1})`
}));

/** Parse the shared CLI flags; integer flags use Number.parseInt, the hours budget a float. */
export function parseArgs(argv) {
  const flags = { input: null, runs: "runs", live: false, hours: 6.5, tickMinutes: 20, limit: 0, scriptMode: "hi-en", file: null };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--input") flags.input = argv[++i] ?? null;
    else if (arg === "--runs") flags.runs = argv[++i] ?? flags.runs;
    else if (arg === "--live") flags.live = true;
    else if (arg === "--hours") flags.hours = Number.parseFloat(argv[++i]);
    else if (arg === "--tick-minutes") flags.tickMinutes = Number.parseInt(argv[++i], 10);
    else if (arg === "--limit") flags.limit = Number.parseInt(argv[++i], 10);
    else if (arg === "--script-mode") flags.scriptMode = argv[++i] ?? flags.scriptMode;
    else if (arg === "--file") flags.file = argv[++i] ?? null;
  }
  return flags;
}

/** Recursively discover page images (.jpg/.jpeg/.png/.webp) under `dir`, sorted with localeCompare. */
export function discoverImages(dir, limit = 0) {
  if (!dir || !existsSync(dir)) return [];
  const found = [];
  const walk = (current) => {
    let entries = [];
    try {
      entries = readdirSync(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = join(current, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (IMAGE_EXTENSIONS.some((ext) => entry.name.toLowerCase().endsWith(ext))) found.push(resolve(full));
    }
  };
  walk(dir);
  found.sort((a, b) => a.localeCompare(b));
  return limit > 0 ? found.slice(0, limit) : found;
}

/** Build the page records for a run: discovered images under --input, else the demo pages. */
function pagesForRun(flags) {
  if (flags.input) {
    return discoverImages(flags.input, flags.limit).map((imagePath) => ({ pageHash: hashFile(imagePath), imagePath }));
  }
  return flags.limit > 0 ? DEMO_PAGES.slice(0, flags.limit) : DEMO_PAGES;
}

const pidAlive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/** Exclusive lockfile; a stale lock from a dead pid is reclaimed. */
function acquireLock(runsDir) {
  mkdirSync(runsDir, { recursive: true });
  const file = join(runsDir, "shift.lock");
  if (existsSync(file)) {
    const pid = Number.parseInt(readFileSync(file, "utf8"), 10);
    if (pid > 0 && pidAlive(pid)) return null;
    unlinkSync(file);
  }
  const fd = openSync(file, "wx");
  closeSync(fd);
  writeFileSync(file, String(process.pid));
  return file;
}

function shiftContext({ runsDir, flags }) {
  const policy = loadPolicy();
  return {
    policy,
    memory: createNightshiftMemory({ dir: runsDir, maxHealAttempts: policy.maxHealAttempts ?? 2 }),
    logger: createLogger({ runsDir }),
    engines: createEngines({ mode: flags.live ? "live" : "mock" }),
    datasetPages: []
  };
}

/** Process one page through the durable page workflow and collect its dataset record. */
async function processPage({ page, runsDir, flags, context, datasetPages, logger }) {
  const run = await runOrResumePage({
    page,
    runsDir,
    live: flags.live,
    engines: context.engines,
    policy: context.policy,
    memory: context.memory,
    scriptMode: flags.scriptMode
  });
  const output = run.output ?? {};
  const decision = output.decision ?? "hard_case";
  logger.event("page.verdict", { pageHash: page.pageHash, decision, reasonCodes: output.reasonCodes ?? [] });
  logger.event("agent.handoff", { from: "shift-lead", to: "decision-router", note: `${decision}; action ${output.action ?? "QUEUE_HARD_CASE"}` });
  datasetPages.push({
    pageHash: page.pageHash,
    decision,
    hardCase: decision !== "accept",
    reasonCodes: output.reasonCodes ?? [],
    lines: output.lines ?? []
  });
  return run;
}

/** Long-running shift: durable work queue, lockfile, clean signals, report refreshed after each tick. */
export async function cmdShift({ runsDir = "runs", flags } = {}) {
  const lock = acquireLock(runsDir);
  if (!lock) {
    console.error("another shift holds runs/shift.lock");
    process.exitCode = 1;
    return;
  }
  const context = shiftContext({ runsDir, flags });
  const { policy, memory, logger, datasetPages } = context;
  const queue = createWorkQueue({ filePath: join(runsDir, "queue.jsonl") });
  for (const page of pagesForRun(flags)) {
    queue.enqueue({ idempotencyKey: `page-${page.pageHash}`, kind: "ocr-page", payload: page, tenantId: "nightshift" });
  }
  let stopping = false;
  const onSignal = () => {
    stopping = true;
    logger.warn("stop requested; finishing the current page, then the report");
  };
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);
  const deadline = Date.now() + (Number.isFinite(flags.hours) ? flags.hours : 6.5) * 3600 * 1000;
  try {
    while (!stopping && Date.now() < deadline) {
      const leased = queue.lease(`shift-${process.pid}`);
      if (!leased) break;
      try {
        await processPage({ page: leased.item.payload, runsDir, flags, context, datasetPages, logger });
        queue.complete(leased.leaseId, { result: { done: true } });
      } catch (error) {
        queue.fail(leased.leaseId, String(error?.message ?? error));
      }
      writeMorningReport({ runsDir, memory });
    }
    if (datasetPages.length > 0) buildDataset({ pages: datasetPages, outDir: join(runsDir, "dataset") });
    writeMorningReport({ runsDir, memory });
  } finally {
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
    unlinkSync(lock);
  }
  logger.info(`shift finished: ${datasetPages.length} pages`);
}

/**
 * One sequential batch over the pages (no queue, no lock), through the resumable page workflow.
 * A failing page never kills the batch: the error is logged and collected, and a JSON summary
 * (`pages`, `sft`, `dpo`, `hardCases`, `errors`) always reaches stdout so live runs are never silent.
 */
export async function cmdRunBatch({ runsDir = "runs", flags } = {}) {
  const context = shiftContext({ runsDir, flags });
  const pages = pagesForRun(flags);
  const errors = [];
  for (const [index, page] of pages.entries()) {
    console.log(`batch: page ${index + 1}/${pages.length} ${page.pageHash}`);
    try {
      await processPage({ page, runsDir, flags, context, datasetPages: context.datasetPages, logger: context.logger });
    } catch (error) {
      const message = String(error?.message ?? error);
      errors.push({ pageHash: page.pageHash, error: message });
      context.logger.error("batch page failed", { pageHash: page.pageHash, error: message });
      console.error(`batch: page ${page.pageHash} failed: ${message}`);
    }
  }
  const built = buildDataset({ pages: context.datasetPages, outDir: join(runsDir, "dataset") });
  writeMorningReport({ runsDir, memory: context.memory });
  const summary = {
    pages: pages.length,
    succeeded: context.datasetPages.length,
    failed: errors.length,
    sft: context.datasetPages.reduce((sum, entry) => sum + entry.lines.length, 0),
    dpo: context.datasetPages.reduce((sum, entry) => sum + entry.lines.filter((line) => line.rejectedText).length, 0),
    hardCases: context.datasetPages.filter((entry) => entry.hardCase).length,
    splits: built.counts,
    errors
  };
  console.log(`run-batch summary: ${JSON.stringify(summary)}`);
  context.logger.info(`run-batch finished: ${context.datasetPages.length}/${pages.length} pages`);
  if (errors.length > 0) process.exitCode = 1;
}

/** Pull-the-Plug proof: hang a child mid-superstep, SIGKILL it, resume, prove zero repeats. */
export async function cmdDemoCrash({ runsDir = "runs" } = {}) {
  mkdirSync(runsDir, { recursive: true });
  const logger = createLogger({ runsDir });
  const page = DEMO_PAGES[0];
  const child = spawn(process.execPath, [HANG_CHILD, runsDir, JSON.stringify(page)], { stdio: "ignore" });
  const effects = effectsFile(runsDir);
  for (const started = Date.now(); !(existsSync(effects) && readFileSync(effects, "utf8").includes('"probe"')); ) {
    if (child.exitCode !== null || Date.now() - started > 30_000) throw new Error("demo child never reached the probe");
    await new Promise((resolveWait) => setTimeout(resolveWait, 50));
  }
  const exited = new Promise((resolveExit) => {
    if (child.exitCode !== null || child.signalCode !== null) resolveExit({ code: child.exitCode, signal: child.signalCode });
    else child.once("exit", resolveExit);
  });
  child.kill("SIGKILL");
  await exited;
  logger.event("crash.killed", { pageHash: page.pageHash, signal: "SIGKILL" });
  const resumed = await resumePageFromDisk({ pageHash: page.pageHash, runsDir });
  logger.event("crash.resumed", { pageHash: page.pageHash, status: resumed.status });
  const intakeRuns = readFileSync(effects, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line))
    .filter((event) => event.tool === "intake" && event.pageHash === page.pageHash).length;
  writeMorningReport({ runsDir });
  console.log(`demo-crash: killed with SIGKILL during the probe; resumed: ${resumed.status}; intake steps for the page: ${intakeRuns} (must be 1)`);
  if (intakeRuns !== 1 || resumed.status !== "succeeded") process.exitCode = 1;
}

/** Run the heal workflow over the demo hard cases (dry-run keeps it keyless). */
export async function cmdHeal({ runsDir = "runs", flags } = {}) {
  const policy = loadPolicy();
  const memory = createNightshiftMemory({ dir: runsDir, maxHealAttempts: policy.maxHealAttempts ?? 2 });
  const cases = DEMO_PAGES.map((page) => ({ pageHash: page.pageHash, reasonCodes: ["repetition"] }));
  const run = await runHealWorkflow({ healId: `heal-${Date.now()}`, cases, runsDir, memory, dryRun: !flags.live });
  console.log(`heal: decision ${run.output.decision}`);
}

/** Ingest Kaggle JSONL engine results into the Referee, Cleaner and Dataset. */
export async function cmdImportResults({ runsDir = "runs", flags } = {}) {
  const file = flags.file;
  if (!file || !existsSync(file)) {
    console.error("import-results requires --file <jsonl>");
    process.exitCode = 1;
    return;
  }
  const policy = loadPolicy();
  const memory = createNightshiftMemory({ dir: runsDir, maxHealAttempts: policy.maxHealAttempts ?? 2 });
  const logger = createLogger({ runsDir });
  const rows = readFileSync(file, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      try {
        return JSON.parse(line);
      } catch {
        return null;
      }
    })
    .filter(Boolean);
  const byPage = new Map();
  for (const row of rows) {
    const key = row.pageHash ?? "unknown";
    if (!byPage.has(key)) byPage.set(key, []);
    byPage.get(key).push(row);
  }
  const datasetPages = [];
  for (const [hash, pageRows] of [...byPage.entries()].sort((a, b) => String(a[0]).localeCompare(String(b[0])))) {
    const results = pageRows.map((row) => ({ engine: row.engine ?? "kaggle", text: row.text ?? "", lines: [row.text ?? ""] }));
    const verdict = refereeResults(results, policy);
    const { kept } = cleanLines(
      results.map((result) => ({ text: result.text ?? "", reasonCodes: verdict.decision === "accept" ? [] : verdict.reasonCodes })),
      { policy, scriptMode: flags.scriptMode }
    );
    const lines = kept.map((text, index) => ({ text, imageRef: pageRows[index]?.imageRef || `crops/${hash}/line-${index}.png` }));
    datasetPages.push({ pageHash: hash, decision: verdict.decision, hardCase: verdict.decision !== "accept", reasonCodes: verdict.reasonCodes, lines });
    logger.event("import.page", { pageHash: hash, decision: verdict.decision, lines: kept.length });
  }
  buildDataset({ pages: datasetPages, outDir: join(runsDir, "dataset") });
  writeMorningReport({ runsDir, memory });
  console.log(`import-results: ${datasetPages.length} pages from ${file}`);
}

export async function main() {
  try {
    process.loadEnvFile(".env");
  } catch {
    // No .env (or an older Node): run keyless with the offline echo model and mock engines.
  }
  const [command, ...rest] = process.argv.slice(2);
  const flags = parseArgs(rest);
  const options = { runsDir: flags.runs, flags };
  if (command === "doctor") process.exitCode = doctorMain();
  else if (command === "demo-crash") await cmdDemoCrash(options);
  else if (command === "run-batch" || command === "batch") await cmdRunBatch(options);
  else if (command === "shift") await cmdShift(options);
  else if (command === "heal") await cmdHeal(options);
  else if (command === "report") {
    const policy = loadPolicy();
    const memory = createNightshiftMemory({ dir: options.runsDir, maxHealAttempts: policy.maxHealAttempts ?? 2 });
    writeMorningReport({ runsDir: options.runsDir, memory });
  } else if (command === "import-results") await cmdImportResults(options);
  else {
    console.error("usage: node src/cli.mjs doctor|demo-crash|run-batch|shift|heal|report|import-results [--input DIR] [--runs DIR] [--live] [--hours N] [--tick-minutes M] [--limit N] [--script-mode MODE] [--file PATH]");
    process.exitCode = 1;
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) await main();