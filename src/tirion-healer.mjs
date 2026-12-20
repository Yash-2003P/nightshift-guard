/**
 * healer-fixer: drives the headless `tirion` CLI as an Omega subagent (the Cookbook 52 pattern:
 * CommandSubagentRunner + SubagentSupervisor + LocalSandbox + FileSubagentSessionStore). Runs on an
 * isolated branch `nightshift/heal-<id>`; transient exit code 75 is retried up to 2 times.
 */
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import {
  CommandSubagentRunner,
  FileSubagentSessionStore,
  LocalSandbox,
  SubagentSupervisor,
  createShellSubagentProfile
} from "@future-agi/omega-core";

export const HEAL_TRANSIENT_EXIT = 75;
export const MAX_TRANSIENT_RETRIES = 2;

/** Path-independent git resolution: env override first, then fixed system candidates (no writable PATH trust). */
const resolveGitBin = () =>
  [process.env.GIT_BIN, "/usr/bin/git", "/bin/git", "/usr/local/bin/git"].find((candidate) => candidate && existsSync(candidate)) ?? "git";

/** Path-independent tirion resolution: env override, then fixed system candidates. */
const resolveTirionBin = () =>
  [process.env.TIRION_BIN, join(homedir(), ".local", "bin", "tirion"), "/usr/local/bin/tirion", "/usr/bin/tirion"].find(
    (candidate) => candidate && existsSync(candidate)
  ) ?? "tirion";

const GIT_BIN = resolveGitBin();

/** The exact headless tirion flags the healer is allowed to use. */
export const TIRION_FLAGS = [
  "--prompt",
  "-",
  "--in-process",
  "--mode",
  "build",
  "--access",
  "auto",
  "--prompt-permission-mode",
  "allow-and-record",
  "--shell-sandbox",
  "best-effort",
  "--max-model-requests",
  "12",
  "--timeout",
  "180",
  "--format",
  "result-json"
];

export const branchName = (pageHash) => `nightshift/heal-${String(pageHash).slice(0, 8)}`;

export function createHealProfile({ command = resolveTirionBin(), resultPath, timeoutMs = 200_000 } = {}) {
  return createShellSubagentProfile({
    id: "tirion-healer",
    name: "Tirion healer",
    command,
    args: [...TIRION_FLAGS, "--result-file", resultPath],
    timeoutMs
  });
}

/** Isolated sandbox: no ambient environment leaks into the healer (inheritEnv: false). */
export const createHealSandbox = (root) => new LocalSandbox({ mode: "local", root, inheritEnv: false });

export function ensureBranch(repoRoot, branch) {
  const out = spawnSync(GIT_BIN, ["checkout", "-B", branch], { cwd: repoRoot, encoding: "utf8" });
  return { created: out.status === 0, detail: String(out.stdout ?? out.stderr ?? "").trim() };
}

/**
 * Heal one page: start the durable session (SubagentSupervisor + FileSubagentSessionStore) or run
 * once through CommandSubagentRunner, retrying transient exit 75 up to `maxRetries` times.
 * `runnerFactory` is injectable for tests; `durable: false` skips the session store.
 */
export async function healPage({
  pageHash,
  briefText = "",
  repoRoot,
  runsDir = "runs",
  command,
  durable = true,
  runnerFactory,
  sandbox,
  maxRetries = MAX_TRANSIENT_RETRIES
} = {}) {
  const branch = branchName(pageHash);
  const resultPath = join(runsDir, "heal", `result-${branch.replace(/[^a-z0-9]/gi, "_")}.json`);
  const profile = createHealProfile({ command, resultPath });
  const box = sandbox ?? createHealSandbox(repoRoot ?? runsDir);
  const runner = runnerFactory ? runnerFactory() : new CommandSubagentRunner({ defaultTimeoutMs: 200_000 });
  const supervisor = durable
    ? new SubagentSupervisor({ store: new FileSubagentSessionStore(join(runsDir, "subagent-sessions.json")) })
    : null;
  if (repoRoot) ensureBranch(repoRoot, branch);
  try {
    let attempts = 0;
    let last = null;
    while (attempts <= maxRetries) {
      attempts += 1;
      const task = `You are healing a NightShift OCR failure on branch ${branch}. Repair brief: ${briefText}`;
      const input = { task, profile, sandbox: box };
      last = supervisor ? (await supervisor.wait((await supervisor.start(input)).id)).result : await runner.run(input);
      if (!last || last.exitCode !== HEAL_TRANSIENT_EXIT) break;
    }
    const status = last?.exitCode === 0 ? "healed" : last?.exitCode === HEAL_TRANSIENT_EXIT ? "exhausted-retries" : "failed";
    return { pageHash, branch, attempts, status, result: last };
  } finally {
    supervisor?.dispose();
  }
}
