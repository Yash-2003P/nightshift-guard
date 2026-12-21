/**
 * Keyless node:test suite for NightShift: Devanagari checks, the Referee, the SIGKILL
 * Pull-the-Plug resume proof, the 4-agent workflow wiring, anti-cheat Verifier rules, dataset
 * splits, secret redaction, memory, the healer and the Morning Report.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { EchoModelProvider, createWorkQueue } from "@future-agi/omega-core";

import { createModelProvider, qaClusterSpec, shiftLeadSpec } from "../src/agents.mjs";
import { checkBlastRadius, checkDiffIntegrity, checkMetrics, loadPolicy, scanForSecrets, verifyFix } from "../src/verifier.mjs";
import { cleanLines } from "../src/cleaner.mjs";
import {
  checkGraphemeValidity,
  cleanTextConservative,
  detectRepetition,
  devanagariScriptRatio,
  graphemeDistanceRatio,
  graphemeEditDistance
} from "../src/devanagari.mjs";
import { MOCK_FIXTURE, createMockEngines, runEnginesForPage, runIndicOcr, runIndraOcr, runPatramOptional } from "../src/engines.mjs";
import { runHealWorkflow } from "../src/heal-workflow.mjs";
import { auditLegacyFont, expandMatraBbox, intakePage, pageHash } from "../src/intake.mjs";
import { createLogger } from "../src/logger.mjs";
import { createNightshiftMemory } from "../src/memory.mjs";
import { effectsFile, runOrResumePage } from "../src/page-workflow.mjs";
import { refereeResults, DECISIONS } from "../src/referee.mjs";
import { writeMorningReport } from "../src/report.mjs";
import { branchName, healPage } from "../src/tirion-healer.mjs";
import { buildDataset, splitForPage } from "../src/dataset.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const HANG_CHILD = join(HERE, "..", "scripts", "hang-probe-child.mjs");
const tempRuns = () => mkdtempSync(join(tmpdir(), "nightshift-test-"));
const clean = (dir) => rmSync(dir, { recursive: true, force: true });
const countEffect = (runsDir, tool) =>
  readFileSync(effectsFile(runsDir), "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line))
    .filter((event) => event.tool === tool).length;

test("devanagari: script ratio excludes combining marks", () => {
  assert.equal(devanagariScriptRatio("हिन्दी"), 1);
  assert.equal(devanagariScriptRatio("abc"), 0);
  assert.equal(devanagariScriptRatio("ाि ु"), 0);
  const mixed = devanagariScriptRatio("नमस्ते hello");
  assert.ok(mixed > 0 && mixed < 1);
});

test("devanagari: grapheme edit distance and validity", () => {
  assert.equal(graphemeEditDistance("किताब", "किताब"), 0);
  assert.equal(graphemeEditDistance("किताब", "कितोब"), 1);
  assert.ok(graphemeDistanceRatio("abc", "abd") > 0);
  assert.equal(checkGraphemeValidity("नमस्ते").valid, true);
  assert.equal(checkGraphemeValidity("नम\u0007ते").valid, false);
});

test("devanagari: repetition and conservative cleaning never rewrite words", () => {
  assert.equal(detectRepetition("हा हा हा हा हा हा").repeated, true);
  assert.equal(detectRepetition("नमस्ते दुनिया").repeated, false);
  assert.equal(cleanTextConservative("[abc]"), "abc");
  assert.equal(cleanTextConservative("न[म]स्ते"), "न[म]स्ते");
  const words = "पृष्ठ १२ पर तस्वीर है";
  assert.equal(cleanTextConservative(words), words);
});

test("referee: agreeing engines accept", () => {
  const verdict = refereeResults([
    { engine: "indra", text: "नमस्ते दोस्तों" },
    { engine: "surya", text: "नमस्ते दोस्तों" },
    { engine: "chitrapathak", text: "नमस्ते दोस्तों" }
  ]);
  assert.equal(verdict.decision, DECISIONS.ACCEPT);
});

test("referee: an abstaining engine makes a hard case", () => {
  const verdict = refereeResults([
    { engine: "indra", text: "परीक्षण पाठ" },
    { engine: "patram", abstained: true, text: "" }
  ]);
  assert.equal(verdict.decision, DECISIONS.HARD_CASE);
  assert.ok(verdict.reasonCodes.includes("abstained"));
});

test("referee: mid-band disagreement is a hard case", () => {
  const base = "कखगघनचछजझटठपफबभमयरलवश";
  const variant = base.slice(0, 18) + "ढण";
  const verdict = refereeResults([
    { engine: "indra", text: base },
    { engine: "surya", text: variant }
  ]);
  assert.equal(verdict.decision, DECISIONS.HARD_CASE);
  assert.ok(verdict.metrics.maxPairwiseDistance > 0.05);
});

test("referee: rejects repetition, layout mismatch and off-script text", () => {
  const repeated = refereeResults([{ engine: "indra", text: "हा हा हा हा हा हा" }]);
  assert.equal(repeated.decision, DECISIONS.REJECT);
  assert.ok(repeated.reasonCodes.includes("repetition"));

  const mismatch = refereeResults([{ engine: "indra", text: "अ" }, { engine: "surya", text: "अ".repeat(20) }]);
  assert.equal(mismatch.decision, DECISIONS.REJECT);
  assert.ok(mismatch.reasonCodes.includes("layout_mismatch"));

  const offScript = refereeResults([{ engine: "indra", text: "hello world" }]);
  assert.equal(offScript.decision, DECISIONS.REJECT);
  assert.ok(offScript.reasonCodes.includes("script_ratio"));
});

test("cleaner: drops with reason codes and keeps clean lines untouched", () => {
  const { kept, dropped } = cleanLines(["नमस्ते दोस्तों", "हा हा हा हा हा हा", " totally english "], {
    policy: { ...loadPolicy(), scriptMode: "hi" }
  });
  assert.deepEqual(kept, ["नमस्ते दोस्तों"]);
  assert.equal(dropped.length, 2);
  assert.ok(dropped.some((line) => line.reasonCodes.includes("repetition")));
  assert.ok(dropped.some((line) => line.reasonCodes.includes("binarization_loss")));
});

test("memory: attempt counts and quarantine persist atomically", () => {
  const dir = tempRuns();
  const memory = createNightshiftMemory({ dir });
  assert.equal(memory.recordAttempt("p1", "repetition"), 1);
  assert.equal(memory.canAttempt("p1", 2), true);
  memory.recordAttempt("p1", "repetition");
  assert.equal(memory.canAttempt("p1", 2), false);
  memory.quarantine("p1", "heal-failed");
  const reloaded = createNightshiftMemory({ dir });
  assert.equal(reloaded.attemptsFor("p1"), 2);
  assert.ok(reloaded.isQuarantined("p1"));
  clean(dir);
});

test("intake: hash, duplicate skip, matra padding, legacy-font audit", () => {
  const hash = pageHash("page-bytes");
  assert.equal(hash, pageHash("page-bytes"));
  const dir = tempRuns();
  const memory = createNightshiftMemory({ dir });
  const policy = loadPolicy();
  const first = intakePage({ page: { pageHash: hash, textLayer: "hello world" }, memory, policy });
  assert.equal(first.duplicate, false);
  assert.equal(first.legacy_font_suspect, true);
  assert.equal(intakePage({ page: { pageHash: hash }, memory }).duplicate, true);
  const padded = expandMatraBbox({ x: 0, y: 100, width: 50, height: 20 }, policy);
  assert.equal(padded.y, 82);
  assert.equal(padded.height, 50);
  assert.equal(auditLegacyFont({ textLayer: "", policy }).legacy_font_suspect, false);
  clean(dir);
});

test("mock engines: indic-ocr agrees, patram is skipped (never abstained), chandra skipped, one mild disagreement line", async () => {
  const engines = createMockEngines();
  const { results, disagreement } = await runEnginesForPage(engines, { pageHash: "mock-page" });
  assert.equal(results.length, 5); // indra, surya, indic-ocr, chitrapathak, patram; chandra not run: the mild disagreement is below the 0.15 threshold
  const patram = results.find((result) => result.engine === "patram");
  assert.equal(patram.skipped, true);
  assert.equal(patram.abstained, undefined);
  const indra = results.find((result) => result.engine === "indra");
  const surya = results.find((result) => result.engine === "surya");
  const indicOcr = results.find((result) => result.engine === "indic-ocr");
  const chitrapathak = results.find((result) => result.engine === "chitrapathak");
  assert.equal(indra.text, surya.text);
  assert.equal(indicOcr.text, indra.text);
  assert.notEqual(indra.text, chitrapathak.text);
  assert.ok(disagreement > 0.05 && disagreement <= 0.15);
  assert.ok(chitrapathak.lines.some((line) => line.includes("टिप्पणियों।")));
});

test("indic-ocr: unconfigured is skipped (never abstained), mock text agrees with the pool", async () => {
  const savedGguf = process.env.INDIC_OCR_GGUF_MODEL;
  const savedUrl = process.env.INDIC_OCR_URL;
  delete process.env.INDIC_OCR_GGUF_MODEL;
  delete process.env.INDIC_OCR_URL;
  try {
    const skipped = await runIndicOcr({ imagePath: "" });
    assert.equal(skipped.engine, "indic-ocr");
    assert.equal(skipped.skipped, true);
    assert.equal(skipped.abstained, undefined);
    assert.equal(skipped.text, "");
  } finally {
    if (savedGguf !== undefined) process.env.INDIC_OCR_GGUF_MODEL = savedGguf;
    if (savedUrl !== undefined) process.env.INDIC_OCR_URL = savedUrl;
  }
  const mock = await createMockEngines().runIndicOcr({});
  assert.equal(mock.engine, "indic-ocr");
  assert.equal(mock.text, MOCK_FIXTURE);
});

test("patram: an [ABSTAINED] reply abstains, plain text scores, unconfigured stays skipped", async () => {
  const abstained = await runPatramOptional({ imagePath: "" }, { adapter: async () => "[ABSTAINED] परीक्षण पाठ" });
  assert.equal(abstained.engine, "patram");
  assert.equal(abstained.abstained, true);
  assert.equal(abstained.text, "");
  const normal = await runPatramOptional({ imagePath: "" }, { adapter: async () => "परीक्षण पाठ" });
  assert.equal(normal.text, "परीक्षण पाठ");
  assert.equal(normal.abstained, undefined);
  assert.equal(normal.skipped, undefined);
  const savedGguf = process.env.PATRAM_GGUF_MODEL;
  const savedUrl = process.env.PATRAM_OCR_URL;
  delete process.env.PATRAM_GGUF_MODEL;
  delete process.env.PATRAM_OCR_URL;
  try {
    const skipped = await runPatramOptional({ imagePath: "" });
    assert.equal(skipped.engine, "patram");
    assert.equal(skipped.skipped, true);
    assert.equal(skipped.abstained, undefined);
  } finally {
    if (savedGguf !== undefined) process.env.PATRAM_GGUF_MODEL = savedGguf;
    if (savedUrl !== undefined) process.env.PATRAM_OCR_URL = savedUrl;
  }
});

test("indra: runIndraOcr falls back to joined lines when the runner omits text", async () => {
  const dir = tempRuns();
  const fakePython = join(dir, "fake-indra-python");
  writeFileSync(fakePython, "#!/bin/sh\nprintf '%s\\n' '{\"blocks\":[],\"lines\":[\"पंक्ति एक\",\"पंक्ति दो\"],\"legacy_font_suspect\":false}'\n");
  chmodSync(fakePython, 0o755);
  const saved = process.env.INDRA_PYTHON;
  process.env.INDRA_PYTHON = fakePython;
  try {
    const result = await runIndraOcr({ imagePath: join(dir, "page.png") });
    assert.equal(result.engine, "indra");
    assert.equal(result.text, "पंक्ति एक\nपंक्ति दो");
    assert.deepEqual(result.lines, ["पंक्ति एक", "पंक्ति दो"]);
    assert.equal(result.legacy_font_suspect, false);
  } finally {
    if (saved === undefined) delete process.env.INDRA_PYTHON;
    else process.env.INDRA_PYTHON = saved;
    clean(dir);
  }
});

test("model factory: echo without a key, NIM with one", () => {
  assert.equal(createModelProvider({}).id, "echo");
  assert.equal(createModelProvider({ NVIDIA_NIM_API_KEY: "test-key" }).id, "nim");
});

test("agent specs: least-privilege tool scopes", () => {
  const echo = new EchoModelProvider();
  assert.deepEqual(shiftLeadSpec(echo).tools, []);
  assert.deepEqual(qaClusterSpec(echo).tools, ["write_repair_brief"]);
});

test("page workflow: shift-lead agent runs a page end to end", async () => {
  const runsDir = tempRuns();
  const run = await runOrResumePage({ page: { pageHash: pageHash("wire-page"), text: "तस्वीर" }, runsDir });
  assert.equal(run.status, "succeeded");
  assert.equal(countEffect(runsDir, "intake"), 1);
  clean(runsDir);
});

test("SIGKILL pull-the-plug: resume repeats zero completed steps", async () => {
  const runsDir = tempRuns();
  const page = { pageHash: pageHash("crash-page"), text: "परीक्षण" };
  const child = spawn(process.execPath, [HANG_CHILD, runsDir, JSON.stringify(page)], { stdio: "ignore" });
  const effects = effectsFile(runsDir);
  for (const started = Date.now(); !(existsSync(effects) && readFileSync(effects, "utf8").includes('"probe"')); ) {
    if (child.exitCode !== null || Date.now() - started > 20_000) throw new Error("child never reached the probe");
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  const exited = new Promise((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) resolve({ code: child.exitCode, signal: child.signalCode });
    else child.once("exit", resolve);
  });
  child.kill("SIGKILL");
  await exited;
  const { resumePageFromDisk } = await import("../src/page-workflow.mjs");
  const resumed = await resumePageFromDisk({ pageHash: page.pageHash, runsDir });
  assert.equal(resumed.status, "succeeded");
  assert.equal(countEffect(runsDir, "intake"), 1); // the completed step did not repeat
  clean(runsDir);
});

test("heal workflow: PASS commits, fallback quarantines", async () => {
  const runsDir = tempRuns();
  const memory = createNightshiftMemory({ dir: runsDir });
  const pass = await runHealWorkflow({ healId: "heal-pass", cases: [{ pageHash: "aaa", reasonCodes: ["repetition"] }], runsDir, memory, dryRun: true });
  assert.equal(pass.output.decision, "PASS");
  assert.ok(existsSync(join(runsDir, "heal", "commits", "heal-pass.json")));
  memory.recordAttempt("bbb", "repetition");
  memory.recordAttempt("bbb", "repetition");
  const fail = await runHealWorkflow({ healId: "heal-fail", cases: [{ pageHash: "bbb", reasonCodes: ["repetition"] }], runsDir, memory, dryRun: true });
  assert.equal(fail.output.decision, "FAIL");
  assert.ok(memory.isQuarantined("bbb"));
  clean(runsDir);
});

test("verifier: anti-cheat rejects .skip, NOSONAR, forbidden paths and deleted tests", () => {
  const policy = loadPolicy();
  const base = { path: "src/devanagari.mjs", added: 2, removed: 1, patch: "+ const x = 1\n" };
  assert.equal(checkDiffIntegrity(policy, [{ ...base, patch: "+ test('x', () => {}).skip('y')\n" }]).ok, false);
  assert.equal(checkDiffIntegrity(policy, [{ ...base, patch: "+ // NOSONAR\n" }]).ok, false);
  assert.equal(checkBlastRadius(policy, [{ path: ".env", added: 1, removed: 0 }]).ok, false);
  assert.equal(checkBlastRadius(policy, [{ path: "LICENSE", added: 1, removed: 0 }]).ok, false);
  const deletedTest = checkDiffIntegrity(policy, [{ path: "test/old.test.mjs", deleted: true, added: 0, removed: 10, patch: "" }]);
  assert.equal(deletedTest.ok, false);
});

test("verifier: golden metrics gate layoutF1 and graphemeCer", () => {
  const policy = loadPolicy();
  const golden = { graphemeCer: 0.05, layoutF1: 0.9 };
  assert.equal(checkMetrics(policy, golden, { graphemeCer: 0.04, layoutF1: 0.9 }).ok, true);
  assert.equal(checkMetrics(policy, golden, { graphemeCer: 0.04, layoutF1: 0.7 }).ok, false);
  assert.equal(checkMetrics(policy, golden, { graphemeCer: 0.2, layoutF1: 0.9 }).ok, false);
});

test("verifier: clean fix passes, dirty fix rolls back", () => {
  const policy = loadPolicy();
  const cleanFix = verifyFix({
    policy,
    diffFiles: [{ path: "src/devanagari.mjs", added: 2, removed: 1, patch: "+ const y = 2\n" }],
    golden: { graphemeCer: 0.05, layoutF1: 0.9 },
    actual: { graphemeCer: 0.05, layoutF1: 0.9 },
    runTests: () => ({ ok: true }),
    secretScan: () => ({ source: "regex", findings: [] })
  });
  assert.equal(cleanFix.pass, true);
  assert.equal(cleanFix.decision, "commit_branch");
  const dirty = verifyFix({
    policy,
    diffFiles: [{ path: "src/devanagari.mjs", added: 2, removed: 1, patch: "+ it.skip('x', () => {}); // NOSONAR\n" }],
    golden: { graphemeCer: 0.05, layoutF1: 0.9 },
    actual: { graphemeCer: 0.05, layoutF1: 0.9 },
    runTests: () => ({ ok: true }),
    secretScan: () => ({ source: "regex", findings: [] })
  });
  assert.equal(dirty.pass, false);
  assert.equal(dirty.decision, "rollback_quarantine");
});

test("verifier: secret scan regex fallback", () => {
  const findings = scanForSecrets("key " + "nv" + "api-" + "abc123456789" + " and Bearer " + "squ" + "_abcdef12345" + " here");
  assert.ok(findings.some((finding) => finding.name === "nvapi"));
  assert.ok(findings.some((finding) => finding.name === "bearer"));
  assert.deepEqual(scanForSecrets("nothing to see"), []);
});

test("dataset: deterministic split by pageHash with a manifest", () => {
  const outDir = tempRuns();
  const pages = ["a", "b", "c", "d", "e", "f"].map((seed) => ({
    pageHash: pageHash(seed),
    lines: [{ text: "पंक्ति" }],
    decision: "accept"
  }));
  const built = buildDataset({ pages, outDir });
  assert.equal(built.counts.train + built.counts.val + built.counts.test, 6);
  const again = buildDataset({ pages, outDir: tempRuns() });
  assert.deepEqual(again.counts, built.counts);
  const manifest = JSON.parse(readFileSync(join(outDir, "manifest.json"), "utf8"));
  assert.equal(manifest.splitPolicy.trainUntil, 70);
  assert.ok(existsSync(join(outDir, "page_level.json")));
  assert.ok(existsSync(join(outDir, "line_level_sft.jsonl")));
  assert.ok(existsSync(join(outDir, "dpo.jsonl")));
  assert.ok(existsSync(join(outDir, "grpo_specs.jsonl")));
  assert.ok(existsSync(join(outDir, "hard_cases.jsonl")));
  for (const page of pages) assert.ok(["train", "val", "test"].includes(splitForPage(page.pageHash)));
  clean(outDir);
});

test("logger: redacts nvapi, squ and bearer tokens in log and events", () => {
  const runsDir = tempRuns();
  const logger = createLogger({ runsDir });
  logger.info("token " + "nv" + "api-" + "abc123456789xyz" + " used", { key: "" + "Bea" + "rer " + "abcdefgh12345678" + "" });
  const log = readFileSync(logger.logFile, "utf8");
  const events = readFileSync(logger.eventsFile, "utf8");
  assert.ok(!log.includes("" + "nv" + "api-" + "abc123456789xyz" + ""));
  assert.ok(log.includes("[REDACTED:nvapi]"));
  assert.ok(!events.includes("" + "nv" + "api-" + "abc123456789xyz" + ""));
  assert.ok(!events.includes("abcdefghijklmnop"));
  assert.ok(events.includes("Bearer [REDACTED]"));
  clean(runsDir);
});

test("healer: branch naming and exit-75 retry", async () => {
  const runsDir = tempRuns();
  assert.equal(branchName("abcdef1234567890"), "nightshift/heal-abcdef12");
  const exits = [75, 75, 0];
  let calls = 0;
  const heal = await healPage({
    pageHash: "abcdef1234567890",
    runsDir,
    durable: false,
    runnerFactory: () => ({
      run: async () => {
        calls += 1;
        return { exitCode: exits[calls - 1], stdout: "" };
      }
    })
  });
  assert.equal(calls, 3);
  assert.equal(heal.status, "healed");
  assert.equal(heal.attempts, 3);
  assert.equal(heal.branch, "nightshift/heal-abcdef12");
  clean(runsDir);
});

test("work queue: JSONL durability across restarts", () => {
  const dir = tempRuns();
  const file = join(dir, "queue.jsonl");
  const queue = createWorkQueue({ filePath: file });
  queue.enqueue({ idempotencyKey: "k1", kind: "ocr-page", payload: { pageHash: "h1" }, tenantId: "nightshift" });
  const leased = queue.lease("worker-1");
  queue.complete(leased.leaseId, { result: { ok: true } });
  const reopened = createWorkQueue({ filePath: file });
  assert.equal(reopened.list().length, 1);
  clean(dir);
});

test("morning report: honest MD + styled HTML from artifacts", () => {
  const runsDir = tempRuns();
  const memory = createNightshiftMemory({ dir: runsDir });
  memory.quarantine("page-x", "test-quarantine");
  const { md, html } = writeMorningReport({ runsDir, memory });
  const mdText = readFileSync(md, "utf8");
  assert.ok(mdText.startsWith("# NightShift Morning Report"));
  assert.ok(mdText.includes("Needs You"));
  assert.ok(mdText.includes("page-x"));
  const htmlText = readFileSync(html, "utf8");
  assert.ok(htmlText.startsWith("<!doctype html>"));
  assert.ok(htmlText.includes("<style>"));
  assert.ok(htmlText.includes("page-x"));
  clean(runsDir);
});
