#!/usr/bin/env node
/**
 * NightShift CLI: demo-crash, run-batch, shift, heal, report. `shift` is built for long nights on
 * Omega's durable createWorkQueue (JSONL) plus a lockfile, with clean SIGINT/SIGTERM handling.
 */
import { spawn } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { createWorkQueue } from "@future-agi/omega-core";

import { cleanLines } from "./cleaner.mjs";
import { buildDataset } from "./dataset.mjs";
import { MOCK_FIXTURE, createEngines, runEnginesForPage } from "./engines.mjs";
import { runHealWorkflow } from "./heal-workflow.mjs";
import { pageHash } from "./intake.mjs";
import { createLogger } from "./logger.mjs";
import { createNightshiftMemory } from "./memory.mjs";
import { effectsFile, resumePageFromDisk } from "./page-workflow.mjs";
import { refereeResults } from "./referee.mjs";
import { writeMorningReport } from "./report.mjs";
import { loadPolicy } from "./verifier.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const HANG_CHILD = join(HERE, "..", "scripts", "hang-probe-child.mjs");

/** Three deterministic demo pages so every command works keyless. */
export const DEMO_PAGES = [0, 1, 2].map((index) => ({
  pageHash: pageHash(`nightshift-demo-page-${index}`),
  text: `${MOCK_FIXTURE} (पृष्ठ ${index + 1})`
}));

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

function shiftContext({ runsDir }) {
  const policy = loadPolicy();
  return {
    policy,
    memory: createNightshiftMemory({ dir: runsDir, maxHealAttempts: policy.maxHealAttempts ?? 2 }),
    logger: createLogger({ runsDir }),
    engines: createEngines(),
    datasetPages: []
  };
}

async function processPage({ page, engines, policy, memory, logger, datasetPages }) {
  const { results } = await runEnginesForPage(engines, page);
  const verdict = refereeResults(results, policy);
  const { kept, dropped } = cleanLines(
    results.map((result) => ({ text: result.text ?? "", reasonCodes: verdict.decision === "accept" ? [] : verdict.reasonCodes })),
    { policy }
  );
  logger.event("page.verdict", { pageHash: page.pageHash, decision: verdict.decision, reasonCodes: verdict.reasonCodes });
  logger.event("agent.handoff", { from: "shift-lead", to: "referee-qa", note: `${verdict.decision}; kept ${kept.length}, dropped ${dropped.length}` });
  datasetPages.push({
    pageHash: page.pageHash,
    decision: verdict.decision,
    hardCase: verdict.decision !== "accept",
    reasonCodes: verdict.reasonCodes,
    lines: kept.map((text) => ({ text }))
  });
  return { verdict, kept, dropped };
}

/** Long-running shift: durable work queue, lockfile, clean signals, report on the way out. */
export async function cmdShift({ runsDir = "runs" } = {}) {
  const lock = acquireLock(runsDir);
  if (!lock) {
    console.error("another shift holds runs/shift.lock");
    process.exitCode = 1;
    return;
  }
  const { policy, memory, logger, engines, datasetPages } = shiftContext({ runsDir });
  const queue = createWorkQueue({ filePath: join(runsDir, "queue.jsonl") });
  for (const page of DEMO_PAGES) queue.enqueue({ idempotencyKey: `page-${page.pageHash}`, kind: "ocr-page", payload: page, tenantId: "nightshift" });
  let stopping = false;
  const onSignal = () => {
    stopping = true;
    logger.warn("stop requested; finishing the current page, then the report");
  };
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);
  try {
    while (!stopping) {
      const leased = queue.lease(`shift-${process.pid}`);
      if (!leased) break;
      try {
        await processPage({ page: leased.item.payload, engines, policy, memory, logger, datasetPages });
        queue.complete(leased.leaseId, { result: { done: true } });
      } catch (error) {
        queue.fail(leased.leaseId, String(error?.message ?? error));
      }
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

/** One sequential batch over the demo pages (no queue, no lock). */
export async function cmdRunBatch({ runsDir = "runs" } = {}) {
  const { policy, memory, logger, engines, datasetPages } = shiftContext({ runsDir });
  for (const page of DEMO_PAGES) await processPage({ page, engines, policy, memory, logger, datasetPages });
  buildDataset({ pages: datasetPages, outDir: join(runsDir, "dataset") });
  writeMorningReport({ runsDir, memory });
  logger.info(`run-batch finished: ${datasetPages.length} pages`);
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
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  const exited = new Promise((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) resolve({ code: child.exitCode, signal: child.signalCode });
    else child.once("exit", resolve);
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

/** Run the heal workflow over the demo hard cases. */
export async function cmdHeal({ runsDir = "runs" } = {}) {
  const policy = loadPolicy();
  const memory = createNightshiftMemory({ dir: runsDir, maxHealAttempts: policy.maxHealAttempts ?? 2 });
  const cases = DEMO_PAGES.map((page) => ({ pageHash: page.pageHash, reasonCodes: ["repetition"] }));
  const run = await runHealWorkflow({ healId: `heal-${Date.now()}`, cases, runsDir, memory });
  console.log(`heal: decision ${run.output.decision}`);
}

function runsDirFrom(rest) {
  const index = rest.indexOf("--runs");
  return index >= 0 && rest[index + 1] ? rest[index + 1] : "runs";
}

export async function main() {
  const [command, ...rest] = process.argv.slice(2);
  const options = { runsDir: runsDirFrom(rest) };
  if (command === "demo-crash") await cmdDemoCrash(options);
  else if (command === "run-batch") await cmdRunBatch(options);
  else if (command === "shift") await cmdShift(options);
  else if (command === "heal") await cmdHeal(options);
  else if (command === "report") {
    const policy = loadPolicy();
    const memory = createNightshiftMemory({ dir: options.runsDir, maxHealAttempts: policy.maxHealAttempts ?? 2 });
    writeMorningReport({ runsDir: options.runsDir, memory });
  } else {
    console.error("usage: node src/cli.mjs demo-crash|run-batch|shift|heal|report [--runs DIR]");
    process.exitCode = 1;
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) await main();
