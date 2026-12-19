/**
 * Heal workflow: referee-qa clusters the hard cases, a deterministic triage decides, and a
 * decisionStep + workflowEdge route PASS to commit_branch, anything else to rollback_quarantine.
 * The verifier-reporter agent summarizes either way. Checkpoints are atomic and keyed by heal id.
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

/** The deterministic tools of the heal workflow: triage, commit record and rollback+quarantine. */
export function healTools({ runsDir, memory, maxHealAttempts = 2 } = {}) {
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

export function healWorkflowDefinition(model, { memory, runsDir = "runs", maxHealAttempts = 2 } = {}) {
  return defineWorkflow({
    id: "nightshift-heal",
    name: "NightShift heal workflow",
    outputNodeId: "final",
    steps: [
      inputStep(),
      agentStep("qa_cluster", qaClusterSpec(model), { input: "Cluster these hard cases into the six failure classes: {{input.cases}}" }),
      toolStep("qa_triage", "qa_triage", { arguments: { cases: "{{input.cases}}" } }),
      decisionStep("decide", { input: { decision: "{{nodes.qa_triage.content.decision}}" } }),
      toolStep("commit_branch", "commit_branch", { arguments: { healId: "{{input.healId}}", decision: "{{nodes.qa_triage.content.decision}}" } }),
      toolStep("rollback_quarantine", "rollback_quarantine", { arguments: { healId: "{{input.healId}}", cases: "{{input.cases}}" } }),
      agentStep("report", reporterSpec(model), { input: "Heal verdict: {{nodes.decide.content.decision}}. Summarize the clusters and the Needs You table." }),
      outputStep("final", {
        input: {
          healId: "{{input.healId}}",
          decision: "{{nodes.qa_triage.content.decision}}",
          report: "{{nodes.report.content}}"
        }
      })
    ],
    edges: [
      workflowEdge("input", "qa_cluster"),
      workflowEdge("qa_cluster", "qa_triage"),
      workflowEdge("qa_triage", "decide"),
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
  journal = false
} = {}) {
  const tools = new ToolRegistry();
  for (const definition of [...healTools({ runsDir, memory, maxHealAttempts }), createWriteRepairBriefTool({ briefsDir })]) {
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
  journal = false
} = {}) {
  const input = { healId, cases: typeof cases === "string" ? cases : JSON.stringify(cases) };
  const workflow = healWorkflowDefinition(model, { memory, runsDir, maxHealAttempts });
  const runner = createHealRunner({ runsDir, healId, model, memory, briefsDir, maxHealAttempts, journal });
  const file = healCheckpointFile(runsDir, healId);
  if (existsSync(file)) {
    const saved = JSON.parse(readFileSync(file, "utf8"));
    return runner.resume(workflow.workflow, { input: saved.checkpoint.state.input }, { checkpoint: saved.checkpoint });
  }
  return runner.run(workflow.workflow, { input, metadata: { healId } });
}
