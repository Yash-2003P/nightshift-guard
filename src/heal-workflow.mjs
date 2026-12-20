/**
 * Heal workflow: referee-qa clusters the hard cases, a deterministic triage decides, healer_fix
 * records attempts and heals each case on its isolated branch, verify_fix runs the deterministic
 * verifier, and a decisionStep + workflowEdge route PASS to commit_branch, anything else to
 * rollback_quarantine. The reporter LLM can never override verify_fix. `dryRun: true` (or an
 * injected `healer`/`verifier`) makes the workflow testable without the real tirion/verifier.
 * Checkpoints are atomic and keyed by heal id.
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import {
  AgentWorkflowRunner,
  EchoModelProvider,
  OmegaRuntime,
  ProviderRegistry,
  ToolRegistry,
  agentStep,
  decisionStep,
  defineWorkflow,
  inputStep,
  outputStep,
  tool,
  toolStep,
  workflowEdge
} from "@future-agi/omega-core";

import { createWriteRepairBriefTool, qaClusterSpec, reporterSpec } from "./agents.mjs";
import { healPage } from "./tirion-healer.mjs";
import { loadPolicy, verifyFix } from "./verifier.mjs";

export const healCheckpointFile = (runsDir, healId) => join(runsDir, "checkpoints", `heal-${healId}.json`);

const clusterClasses = ["matra_clip", "binarization_loss", "repetition", "layout_mismatch", "abstained", "legacy_font"];

const clusterOf = (cases) => {
  const clusters = {};
  for (const item of cases) {
    for (const code of item.reasonCodes ?? []) {
      const klass = clusterClasses.includes(code) ? code : "repetition";
      (clusters[klass] ??= []).push(item.pageHash);
    }
  }
  return clusters;
};

/** The deterministic tools of the heal workflow: triage, heal, verify, commit record and rollback. */
export function healTools({
  runsDir,
  memory,
  maxHealAttempts = 2,
  dryRun = false,
  healer,
  verifier,
  policy,
  golden,
  actual
} = {}) {
  const quarantineFile = join(runsDir, "heal", "quarantine.jsonl");
  const commitsDir = join(runsDir, "heal", "commits");
  return [
    tool({
      name: "qa_triage",
      description: "Deterministic triage: PASS when every hard case is under the attempt cap and healable.",
      inputSchema: { cases: "string" },
      execute: ({ cases }) => {
        const list = JSON.parse(cases);
        const overCap = list.some((item) => (memory?.attemptsFor(item.pageHash) ?? 0) >= maxHealAttempts);
        const unhealable = list.some((item) => (item.reasonCodes ?? []).includes("grapheme_valid"));
        return { decision: list.length === 0 || overCap || unhealable ? "FAIL" : "PASS", clusters: clusterOf(list) };
      }
    }),
    tool({
      name: "healer_fix",
      description: "Record a heal attempt per case and heal it on its isolated branch (dry-run or injected healer in tests).",
      inputSchema: { cases: "string", triage: "string" },
      execute: async ({ cases, triage }) => {
        const list = JSON.parse(cases);
        if (String(triage ?? "").trim() !== "PASS") return { verdict: "FAIL", reason: "triage-failed", healed: [] };
        const healed = [];
        for (const item of list) {
          memory?.recordAttempt(item.pageHash, (item.reasonCodes ?? [])[0] ?? null);
          const result = healer
            ? await healer(item)
            : dryRun
              ? { status: "healed" }
              : await healPage({ pageHash: item.pageHash, runsDir, briefText: item.notes ?? "" });
          healed.push({ pageHash: item.pageHash, status: result?.status ?? "failed" });
        }
        const verdict = healed.length > 0 && healed.every((entry) => entry.status === "healed") ? "PASS" : "FAIL";
        return { verdict, healed };
      }
    }),
    tool({
      name: "verify_fix",
      description: "Run the deterministic verifier over the healed batch; PASS only when every check passes.",
      inputSchema: { healed: "array" },
      execute: async ({ healed }) => {
        const list = Array.isArray(healed) ? healed : JSON.parse(String(healed ?? "[]"));
        if (list.length === 0 || list.some((entry) => entry.status !== "healed")) {
          return { verdict: "FAIL", reason: "heal-failed", violations: [] };
        }
        const result = verifier
          ? await verifier()
          : dryRun
            ? { pass: true, violations: [] }
            : verifyFix({ policy: policy ?? loadPolicy(), golden, actual });
        return { verdict: result.pass ? "PASS" : "FAIL", violations: result.violations ?? [] };
      }
    }),
    tool({
      name: "commit_branch",
      description: "Record the heal commit decision for a verified fix.",
      inputSchema: { healId: "string", decision: "string" },
      execute: ({ healId, decision }) => {
        mkdirSync(commitsDir, { recursive: true });
        const file = join(commitsDir, `${healId}.json`);
        writeFileSync(file, JSON.stringify({ healId, decision, at: new Date().toISOString() }, null, 2), "utf8");
        return { committed: true, file };
      }
    }),
    tool({
      name: "rollback_quarantine",
      description: "Roll back the heal branch and quarantine every hard case in the batch.",
      inputSchema: { healId: "string", cases: "string" },
      execute: ({ healId, cases }) => {
        const list = JSON.parse(cases);
        for (const item of list) memory?.quarantine(item.pageHash, `heal-failed:${healId}`);
        mkdirSync(join(runsDir, "heal"), { recursive: true });
        appendFileSync(quarantineFile, `${JSON.stringify({ healId, pageHashes: list.map((item) => item.pageHash) })}\n`, "utf8");
        return { quarantined: list.map((item) => item.pageHash) };
      }
    })
  ];
}

export function healWorkflowDefinition(model, { memory, runsDir = "runs", maxHealAttempts = 2, dryRun = false, healer, verifier, policy, golden, actual } = {}) {
  return defineWorkflow({
    id: "nightshift-heal",
    name: "NightShift heal workflow",
    outputNodeId: "final",
    steps: [
      inputStep(),
      agentStep("qa_cluster", qaClusterSpec(model), { input: "Cluster these hard cases into the six failure classes: {{input.cases}}" }),
      toolStep("qa_triage", "qa_triage", { arguments: { cases: "{{input.cases}}" } }),
      toolStep("healer_fix", "healer_fix", { arguments: { cases: "{{input.cases}}", triage: "{{nodes.qa_triage.content.decision}}" } }),
      toolStep("verify_fix", "verify_fix", { arguments: { healed: "{{nodes.healer_fix.content.healed}}" } }),
      decisionStep("decide", { input: { decision: "{{nodes.verify_fix.content.verdict}}" } }),
      toolStep("commit_branch", "commit_branch", { arguments: { healId: "{{input.healId}}", decision: "{{nodes.verify_fix.content.verdict}}" } }),
      toolStep("rollback_quarantine", "rollback_quarantine", { arguments: { healId: "{{input.healId}}", cases: "{{input.cases}}" } }),
      agentStep("report", reporterSpec(model), { input: "Heal verdict: {{nodes.decide.content.decision}}. Summarize the clusters and the Needs You table." }),
      outputStep("final", {
        input: {
          healId: "{{input.healId}}",
          decision: "{{nodes.verify_fix.content.verdict}}",
          report: "{{nodes.report.content}}"
        }
      })
    ],
    edges: [
      workflowEdge("input", "qa_cluster"),
      workflowEdge("qa_cluster", "qa_triage"),
      workflowEdge("qa_triage", "healer_fix"),
      workflowEdge("healer_fix", "verify_fix"),
      workflowEdge("verify_fix", "decide"),
      workflowEdge("decide", "commit_branch", { kind: "branch", condition: { path: "output.decision", equals: "PASS" } }),
      workflowEdge("decide", "rollback_quarantine", { kind: "fallback" }),
      workflowEdge("commit_branch", "report"),
      workflowEdge("rollback_quarantine", "report"),
      workflowEdge("report", "final")
    ]
  });
}

export function healCheckpointSaver(runsDir, healId) {
  const file = healCheckpointFile(runsDir, healId);
  return (event) => {
    if (event.kind !== "workflow.checkpointed") return;
    mkdirSync(join(runsDir, "checkpoints"), { recursive: true });
    const tmp = `${file}.tmp`;
    writeFileSync(tmp, JSON.stringify({ workflowRunId: event.workflowRunId, checkpoint: event.checkpoint }), "utf8");
    renameSync(tmp, file);
  };
}

export function createHealRunner({
  runsDir,
  healId,
  model = new EchoModelProvider(),
  memory,
  briefsDir = "briefs",
  maxHealAttempts = 2,
  dryRun = false,
  healer,
  verifier,
  policy,
  golden,
  actual,
  journal = false
} = {}) {
  const tools = new ToolRegistry();
  for (const definition of [
    ...healTools({ runsDir, memory, maxHealAttempts, dryRun, healer, verifier, policy, golden, actual }),
    createWriteRepairBriefTool({ briefsDir })
  ]) {
    tools.register(definition);
  }
  const runtime = new OmegaRuntime({ tools, providers: new ProviderRegistry().register(model) });
  return new AgentWorkflowRunner({
    runtime,
    agents: [qaClusterSpec(model), reporterSpec(model)],
    journal,
    onEvent: healCheckpointSaver(runsDir, healId)
  });
}

/** Run (or resume) one heal batch. `cases` is a list of `{ pageHash, reasonCodes }` records. */
export async function runHealWorkflow({
  healId,
  cases,
  runsDir,
  model = new EchoModelProvider(),
  memory,
  briefsDir = "briefs",
  maxHealAttempts = 2,
  dryRun = false,
  healer,
  verifier,
  policy,
  golden,
  actual,
  journal = false
} = {}) {
  const input = { healId, cases: typeof cases === "string" ? cases : JSON.stringify(cases) };
  const workflow = healWorkflowDefinition(model, { memory, runsDir, maxHealAttempts, dryRun, healer, verifier, policy, golden, actual });
  const runner = createHealRunner({
    runsDir,
    healId,
    model,
    memory,
    briefsDir,
    maxHealAttempts,
    dryRun,
    healer,
    verifier,
    policy,
    golden,
    actual,
    journal
  });
  const file = healCheckpointFile(runsDir, healId);
  if (existsSync(file)) {
    const saved = JSON.parse(readFileSync(file, "utf8"));
    return runner.resume(workflow.workflow, { input: saved.checkpoint.state.input }, { checkpoint: saved.checkpoint });
  }
  return runner.run(workflow.workflow, { input, metadata: { healId } });
}