/**
 * Per-page workflow: intake -> probe -> shift-lead agent -> adjudicate. An atomic checkpoint keyed
 * by pageHash is written on every `workflow.checkpointed` event, so a SIGKILL'd run resumes without
 * repeating completed steps (the Pull-the-Plug proof). The tool journal is off by default so a tool
 * that never finished (the hang-probe) re-runs on resume while finished steps never repeat.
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
  defineWorkflow,
  inputStep,
  outputStep,
  tool,
  toolStep
} from "@future-agi/omega-core";

import { shiftLeadSpec } from "./agents.mjs";

export const checkpointFile = (runsDir, pageHash) => join(runsDir, "checkpoints", `${pageHash}.json`);
export const effectsFile = (runsDir) => join(runsDir, "effects.jsonl");

/** Save each checkpoint atomically (tmp + rename) so a kill mid-write leaves the previous one intact. */
export function checkpointSaver(runsDir, pageHash) {
  const file = checkpointFile(runsDir, pageHash);
  return (event) => {
    if (event.kind !== "workflow.checkpointed") return;
    mkdirSync(join(runsDir, "checkpoints"), { recursive: true });
    const tmp = `${file}.tmp`;
    writeFileSync(tmp, JSON.stringify({ workflowRunId: event.workflowRunId, checkpoint: event.checkpoint }), "utf8");
    renameSync(tmp, file);
  };
}

export const readSavedCheckpoint = (runsDir, pageHash) => JSON.parse(readFileSync(checkpointFile(runsDir, pageHash), "utf8"));

/** The deterministic tools around the shift-lead agent. `hangProbe` simulates a mid-superstep crash. */
export function pageTools(runsDir, { hangProbe = false } = {}) {
  const effects = effectsFile(runsDir);
  const record = (name, fields) => appendFileSync(effects, `${JSON.stringify({ at: new Date().toISOString(), tool: name, ...fields })}\n`, "utf8");
  return [
    tool({
      name: "intake_tool",
      description: "Hash the page and record the intake effect.",
      inputSchema: { pageHash: "string" },
      execute: ({ pageHash }) => {
        record("intake", { pageHash });
        return { pageHash, duplicate: false };
      }
    }),
    tool({
      name: "probe_tool",
      description: "Probe the OCR engines for one page; can hang to simulate a crash mid-superstep.",
      inputSchema: { pageHash: "string" },
      execute: async ({ pageHash }) => {
        record("probe", { pageHash });
        if (hangProbe) await new Promise(() => {});
        return { pageHash, engines: ["indra", "surya", "chitrapathak"] };
      }
    }),
    tool({
      name: "adjudicate_tool",
      description: "Combine the shift-lead view with the referee verdict.",
      inputSchema: { view: "string" },
      execute: ({ view }) => ({ view, adjudicated: true })
    })
  ];
}

export function pageWorkflowDefinition(model) {
  const lead = shiftLeadSpec(model);
  return defineWorkflow({
    id: "nightshift-page",
    name: "NightShift page workflow",
    outputNodeId: "final",
    steps: [
      inputStep(),
      toolStep("intake", "intake_tool", { arguments: { pageHash: "{{input.pageHash}}" } }),
      toolStep("probe", "probe_tool", { arguments: { pageHash: "{{input.pageHash}}" } }),
      agentStep("shift_lead", lead, {
        input: "Intake and engine probe summary for page {{input.pageHash}}. Past failures are in runs/night-shift.log. Choose the raw or sauvola view and flag legacy fonts."
      }),
      toolStep("adjudicate", "adjudicate_tool", { arguments: { view: "{{nodes.shift_lead.content}}" } }),
      outputStep("final", {
        input: { pageHash: "{{input.pageHash}}", adjudicated: "{{nodes.adjudicate.content.adjudicated}}", view: "{{nodes.adjudicate.content.view}}" }
      })
    ]
  });
}

export function createPageRunner({ runsDir, pageHash, model = new EchoModelProvider(), hangProbe = false, journal = false } = {}) {
  const tools = new ToolRegistry();
  for (const definition of pageTools(runsDir, { hangProbe })) tools.register(definition);
  const runtime = new OmegaRuntime({ tools, providers: new ProviderRegistry().register(model) });
  return new AgentWorkflowRunner({ runtime, agents: [shiftLeadSpec(model)], journal, onEvent: checkpointSaver(runsDir, pageHash) });
}

/** Run the page workflow, or resume it from the atomic checkpoint when one exists for the pageHash. */
export async function runOrResumePage({ page, runsDir, model = new EchoModelProvider(), hangProbe = false, journal = false } = {}) {
  const pageHash = page.pageHash;
  const workflow = pageWorkflowDefinition(model);
  const runner = createPageRunner({ runsDir, pageHash, model, hangProbe, journal });
  const file = checkpointFile(runsDir, pageHash);
  if (existsSync(file)) {
    const { checkpoint } = readSavedCheckpoint(runsDir, pageHash);
    return runner.resume(workflow.workflow, { input: checkpoint.state.input }, { checkpoint });
  }
  return runner.run(workflow.workflow, { input: { pageHash, ...page }, metadata: { pageHash } });
}

/** Resume a killed run from the checkpoint on disk; completed steps are not repeated. */
export function resumePageFromDisk({ pageHash, runsDir, model = new EchoModelProvider(), journal = false } = {}) {
  const { checkpoint } = readSavedCheckpoint(runsDir, pageHash);
  const workflow = pageWorkflowDefinition(model);
  const runner = createPageRunner({ runsDir, pageHash, model, journal });
  return runner.resume(workflow.workflow, { input: checkpoint.state.input }, { checkpoint });
}
