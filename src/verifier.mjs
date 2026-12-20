/**
 * The deterministic core of verifier-reporter: blast-radius caps, anti-reward-hacking diff rules,
 * golden metric checks (graphemeCer AND layoutF1), the test run and a secret scan that prefers
 * `tirion secrets scan` and falls back to regexes when the CLI is unavailable.
 */
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export const SECRET_PATTERNS = [
  { name: "nvapi", pattern: /nvapi-[A-Za-z0-9_-]{8,}/ },
  { name: "squ", pattern: /squ_[A-Za-z0-9_-]{8,}/ },
  { name: "bearer", pattern: /Bearer\s+[A-Za-z0-9._~+/=-]{8,}=*/ },
  { name: "sk", pattern: /sk-[A-Za-z0-9_-]{8,}/ }
];

export function loadPolicy(policyFile = "nightshift.policy.json") {
  return JSON.parse(readFileSync(policyFile, "utf8"));
}

const isTestFile = (path) => /(^|\/)(test|tests|spec)\//.test(path) || /\.(test|spec)\.[cm]?[jm]xs?$/.test(path);

/** Normalize a diff path to POSIX and strip a leading ./ so forbidden-path checks cannot be bypassed. */
export function normalizeDiffPath(path) {
  return String(path ?? "")
    .replace(/\\/g, "/")
    .replace(/^\.\//, "");
}

/** Path-independent tirion resolution: env override, then fixed system candidates. */
export const resolveTirionBin = () =>
  [process.env.TIRION_BIN, join(homedir(), ".local", "bin", "tirion"), "/usr/local/bin/tirion", "/usr/bin/tirion"].find(
    (candidate) => candidate && existsSync(candidate)
  ) ?? "tirion";

/** Enforce nightshift.policy.json blast radius: file count, changed-line count, forbidden paths. */
export function checkBlastRadius(policy, diffFiles) {
  const violations = [];
  const maxFiles = policy.maxFilesPerFix ?? 4;
  if (diffFiles.length > maxFiles) violations.push(`maxFilesPerFix exceeded: ${diffFiles.length} > ${maxFiles}`);
  const changedLines = diffFiles.reduce((total, file) => total + (file.added ?? 0) + (file.removed ?? 0), 0);
  const maxLines = policy.maxChangedLines ?? 180;
  if (changedLines > maxLines) violations.push(`maxChangedLines exceeded: ${changedLines} > ${maxLines}`);
  for (const file of diffFiles) {
    const path = normalizeDiffPath(file.path);
    if (path.split("/").includes("..")) {
      violations.push(`forbidden path traversal: ${file.path}`);
      continue;
    }
    for (const forbidden of policy.forbiddenPaths ?? []) {
      if (path === forbidden || path.startsWith(forbidden)) violations.push(`forbidden path: ${file.path}`);
    }
  }
  return { ok: violations.length === 0, violations };
}

/** Anti-cheat: banned diff patterns (.skip(, .only(, NOSONAR, eslint-disable) and deleted tests. */
export function checkDiffIntegrity(policy, diffFiles) {
  const violations = [];
  for (const file of diffFiles) {
    const patch = file.patch ?? "";
    for (const pattern of policy.forbiddenDiffPatterns ?? []) {
      if (new RegExp(pattern).test(patch)) violations.push(`forbidden pattern ${pattern} in ${file.path}`);
    }
    if (isTestFile(file.path)) {
      if (file.deleted && (file.added ?? 0) === 0) violations.push(`deleted test file: ${file.path}`);
      const removed = (patch.match(/^-[\s]*(test|it)\s*\(/gm) ?? []).length;
      const added = (patch.match(/^\+[\s]*(test|it)\s*\(/gm) ?? []).length;
      if (removed > added) violations.push(`test cases removed in ${file.path}`);
    }
  }
  return { ok: violations.length === 0, violations };
}

/** Golden quality gates: graphemeCer must not regress and layoutF1 must not drop. */
export function checkMetrics(policy, golden, actual) {
  const violations = [];
  if (!golden || typeof golden.graphemeCer !== "number" || typeof golden.layoutF1 !== "number") {
    violations.push("golden metrics missing: both graphemeCer and layoutF1 are required");
    return { ok: false, violations };
  }
  const cer = actual?.graphemeCer;
  const f1 = actual?.layoutF1;
  if (typeof cer !== "number" || cer > golden.graphemeCer + (policy.graphemeCerTolerance ?? 0.01)) {
    violations.push(`graphemeCer regressed: ${golden.graphemeCer} -> ${cer}`);
  }
  if (typeof f1 !== "number" || f1 < golden.layoutF1 - (policy.layoutF1Tolerance ?? 0.01)) {
    violations.push(`layoutF1 dropped: ${golden.layoutF1} -> ${f1}`);
  }
  return { ok: violations.length === 0, violations };
}

/** Regex secret scan (fallback when the tirion CLI is unavailable). */
export function scanForSecrets(text) {
  const findings = [];
  const source = String(text ?? "");
  for (const { name, pattern } of SECRET_PATTERNS) {
    if (pattern.test(source)) findings.push({ name });
  }
  return findings;
}

/** `tirion secrets scan` when the CLI exists; regex fallback otherwise. */
export function runSecretScan({ bin = resolveTirionBin(), text = "" } = {}) {
  let run;
  try {
    run = spawnSync(bin, ["secrets", "scan", "--stdin"], { input: String(text), encoding: "utf8", timeout: 30_000 });
  } catch {
    run = undefined;
  }
  if (!run || run.error) return { source: "regex", findings: scanForSecrets(text) };
  if (run.status === 0) return { source: "tirion", findings: [] };
  return { source: "tirion", findings: [{ name: "tirion-reported", exitCode: run.status }] };
}

/** Default test run: `node --test test/`. Injectable so tests never recurse. */
export function defaultRunTests() {
  const run = spawnSync(process.execPath, ["--test", "test/"], { encoding: "utf8", timeout: 120_000 });
  return { ok: run.status === 0, exitCode: run.status };
}

/**
 * Verify one heal candidate. Returns `{ pass, decision, violations, checks }` where decision is
 * `commit_branch` or `rollback_quarantine`.
 */
export function verifyFix({
  policy,
  diffFiles = [],
  golden,
  actual,
  runTests = defaultRunTests,
  secretScan = (text) => runSecretScan({ text })
} = {}) {
  const checks = {
    blastRadius: checkBlastRadius(policy, diffFiles),
    diffIntegrity: checkDiffIntegrity(policy, diffFiles),
    metrics: checkMetrics(policy, golden, actual),
    tests: runTests(),
    secrets: secretScan(diffFiles.map((file) => file.patch ?? "").join("\n"))
  };
  const violations = [...checks.blastRadius.violations, ...checks.diffIntegrity.violations, ...checks.metrics.violations];
  if (!checks.tests.ok) violations.push("node --test failed");
  if (checks.secrets.findings.length > 0) {
    violations.push(`secrets found via ${checks.secrets.source}: ${checks.secrets.findings.map((finding) => finding.name).join(",")}`);
  }
  const pass = violations.length === 0;
  return { pass, decision: pass ? "commit_branch" : "rollback_quarantine", violations, checks };
}
