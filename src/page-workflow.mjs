/**
 * Per-page workflow: input -> intake -> preprocess_probe -> shift_lead -> ocr_engines -> referee
 * -> decision_router -> clean -> output. An atomic checkpoint keyed by pageHash is written on every
 * `workflow.checkpointed` event, so a SIGKILL'd run resumes without repeating completed steps (the
 * Pull-the-Plug proof). The shift-lead and decision-router agent replies are strictly validated and
 * fall back safely (view -> "raw", action -> deterministic Referee decision) when invalid.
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

import { createModelProvider, decisionRouterSpec, shiftLeadSpec } from "./agents.mjs";
import { cleanLines } from "./cleaner.mjs";
import { createEngines, runEnginesForPage } from "./engines.mjs";
import { intakePage } from "./intake.mjs";
import { medoidText, refereeResults } from "./referee.mjs";
import { loadPolicy } from "./verifier.mjs";

export const checkpointFile = (runsDir, pageHash) => join(runsDir, "checkpoints", `${pageHash}.json`);
export const effectsFile = (runsDir) => join(runsDir, "effects.jsonl");

/** The strict decision-router action vocabulary. */
export const ROUTER_ACTIONS = ["ACCEPT", "SWITCH_VIEW", "ESCALATE_CHANDRA", "QUEUE_HARD_CASE", "REJECT"];

/** Map a deterministic Referee decision to the fallback router action. */
export const REFEE_DECISION_TO_ACTION = { accept: "ACCEPT", hard_case: "QUEUE_HARD_CASE", reject: "REJECT" };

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

/** Extract the first JSON object embedded in an agent reply; null when there is none.
 * Regex-free indexOf/lastIndexOf slicing: no backtracking (SonarQube javascript:S8786). */
export function parseAgentJson(content) {
  const text = String(content ?? "");
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start === -1 || end < start) return null;
  try {
    return JSON.parse(text.slice(start, end + 1));
  } catch {
    return null;
  }
}

/** Strict shift-lead validation: `view` must be raw|sauvola, otherwise fall back to "raw". */
export function parseShiftLeadView(content) {
  const parsed = parseAgentJson(content);
  const view = parsed?.view;
  return view === "raw" || view === "sauvola" ? view : "raw";
}

/** Strict decision-router validation; an invalid reply falls back to the deterministic Referee decision. */
export function parseRouterAction(content, refereeDecision) {
  const parsed = parseAgentJson(content);
  const action = parsed?.action;
  if (ROUTER_ACTIONS.includes(action)) return action;
  return REFEE_DECISION_TO_ACTION[refereeDecision] ?? "QUEUE_HARD_CASE";
}

/**
 * The deterministic tools around the agents. `engines`/`policy`/`memory`/`scriptMode` are captured in
 * the closures; `hangProbe` simulates a mid-superstep crash for the Pull-the-Plug proof.
 */
export function pageTools(runsDir, { hangProbe = false, engines, policy = {}, memory, scriptMode = "hi-en", doctorSummary = null } = {}) {
  const effects = effectsFile(runsDir);
  const record = (name, fields) => appendFileSync(effects, `${JSON.stringify({ at: new Date().toISOString(), tool: name, ...fields })}\n`, "utf8");
  return [
    tool({
      name: "intake_tool",
      description: "Hash the page, skip duplicates, audit the text layer and record the intake effect.",
      inputSchema: { pageHash: "string" },
      execute: ({ pageHash }) => {
        record("intake", { pageHash });
        const result = memory ? intakePage({ page: { pageHash }, memory, policy }) : { duplicate: false };
        return { pageHash, duplicate: Boolean(result.duplicate), legacy_font_suspect: Boolean(result.legacy_font_suspect) };
      }
    }),
    tool({
      name: "preprocess_probe_tool",
      description: "Probe preprocessing for one page; can hang to simulate a crash mid-superstep.",
      inputSchema: { pageHash: "string" },
      execute: async ({ pageHash }) => {
        record("probe", { pageHash });
        if (hangProbe) await new Promise(() => {});
        return { pageHash, engines: ["indra", "surya", "indic-ocr", "chitrapathak"], inkConservation: 1, ...(doctorSummary ? { doctorSummary } : {}) };
      }
    }),
    tool({
      name: "ocr_engines_tool",
      description: "Run the sequential engine sweep and validate the shift-lead view.",
      inputSchema: { page: "object", shiftLead: "string" },
      execute: async ({ page, shiftLead }) => {
        const view = parseShiftLeadView(shiftLead);
        const { results, disagreement } = await runEnginesForPage(engines, page ?? {});
        return { results, disagreement, view };
      }
    }),
    tool({
      name: "referee_tool",
      description: "Judge the engine results with the medoid consensus.",
      inputSchema: { results: "array" },
      execute: ({ results }) => {
        const verdict = refereeResults(results ?? [], policy);
        return {
          decision: verdict.decision,
          reasonCodes: verdict.reasonCodes,
          consensus: verdict.consensus,
          maxPairwiseDistance: verdict.metrics.maxPairwiseDistance,
          metrics: verdict.metrics
        };
      }
    }),
    tool({
      name: "clean_tool",
      description: "Clean the consensus lines, pair DPO rejected variants and validate the router action.",
      inputSchema: { pageHash: "string", results: "array", consensus: "string", decision: "string", reasonCodes: "array", routerOutput: "string" },
      execute: ({ pageHash, results, consensus, decision, reasonCodes, routerOutput }) => {
        const action = parseRouterAction(routerOutput, decision);
        const scoring = (results ?? []).filter((result) => result.skipped !== true && String(result.text ?? "").trim().length > 0);
        const engineLines = scoring.map((result) => ({
          engine: result.engine,
          lines: (result.lines ?? String(result.text ?? "").split("\n")).map((line) => String(line).trim()).filter(Boolean)
        }));
        const chosen = medoidText(engineLines.map((entry) => entry.lines.join("\n")))
          .split("\n")
          .map((line) => line.trim())
          .filter(Boolean);
        const lines = chosen.map((text, index) => {
          const rejectedText = engineLines.map((entry) => entry.lines[index]).find((candidate) => candidate && candidate !== text);
          return { text, rejectedText, imageRef: `crops/${pageHash}/line-${index}.png` };
        });
        const { kept, dropped } = cleanLines(
          scoring.map((result) => ({ text: result.text ?? "", reasonCodes: decision === "accept" ? [] : reasonCodes ?? [] })),
          { policy, scriptMode }
        );
        return { action, decision, reasonCodes: reasonCodes ?? [], lines, kept, dropped };
      }
    })
  ];
}

/** The 9-step page workflow. Both agents are registered with their role providers. */
export function pageWorkflowDefinition(shiftLeadModel, decisionRouterModel) {
  return defineWorkflow({
    id: "nightshift-page",
    name: "NightShift page workflow",
    outputNodeId: "final",
    steps: [
      inputStep(),
      toolStep("intake", "intake_tool", { arguments: { pageHash: "{{input.pageHash}}" } }),
      toolStep("preprocess_probe", "preprocess_probe_tool", { arguments: { pageHash: "{{input.pageHash}}" } }),
      agentStep("shift_lead", shiftLeadSpec(shiftLeadModel), {
        input:
          "Intake and probe summary for page {{input.pageHash}} (duplicate: {{nodes.intake.content.duplicate}}). " +
          "Choose the raw or sauvola view and flag legacy fonts. Answer in one line of JSON."
      }),
      toolStep("ocr_engines", "ocr_engines_tool", { arguments: { page: "{{input}}", shiftLead: "{{nodes.shift_lead.content}}" } }),
      toolStep("referee", "referee_tool", { arguments: { results: "{{nodes.ocr_engines.content.results}}" } }),
      agentStep("decision_router", decisionRouterSpec(decisionRouterModel), {
        input:
          "Referee metrics for page {{input.pageHash}}: decision {{nodes.referee.content.decision}}, " +
          "reason codes {{nodes.referee.content.reasonCodes}}, max pairwise distance {{nodes.referee.content.maxPairwiseDistance}}. " +
          "Answer with one line of strict JSON."
      }),
      toolStep("clean", "clean_tool", {
        arguments: {
          pageHash: "{{input.pageHash}}",
          results: "{{nodes.ocr_engines.content.results}}",
          consensus: "{{nodes.referee.content.consensus}}",
          decision: "{{nodes.referee.content.decision}}",
          reasonCodes: "{{nodes.referee.content.reasonCodes}}",
          routerOutput: "{{nodes.decision_router.content}}"
        }
      }),
      outputStep("final", {
        input: {
          pageHash: "{{input.pageHash}}",
          view: "{{nodes.ocr_engines.content.view}}",
          decision: "{{nodes.clean.content.decision}}",
          reasonCodes: "{{nodes.clean.content.reasonCodes}}",
          action: "{{nodes.clean.content.action}}",
          lines: "{{nodes.clean.content.lines}}",
          kept: "{{nodes.clean.content.kept}}",
          dropped: "{{nodes.clean.content.dropped}}"
        }
      })
    ]
  });
}

function createPageModels(live) {
  const shiftLeadModel = live ? createModelProvider(process.env, "shiftLead") : new EchoModelProvider();
  const decisionRouterModel = live ? createModelProvider(process.env, "decisionRouter") : new EchoModelProvider();
  return { shiftLeadModel, decisionRouterModel };
}

export function createPageRunner({
  runsDir,
  pageHash,
  live = false,
  hangProbe = false,
  journal = false,
  engines,
  policy,
  memory,
  scriptMode,
  doctorSummary
} = {}) {
  const resolvedPolicy = policy ?? loadPolicy();
  const resolvedEngines = engines ?? createEngines();
  const resolvedScriptMode = scriptMode ?? resolvedPolicy.scriptMode ?? "hi-en";
  const { shiftLeadModel, decisionRouterModel } = createPageModels(live);
  const tools = new ToolRegistry();
  for (const definition of pageTools(runsDir, { hangProbe, engines: resolvedEngines, policy: resolvedPolicy, memory, scriptMode: resolvedScriptMode, doctorSummary })) {
    tools.register(definition);
  }
  const providers = new ProviderRegistry();
  providers.register(shiftLeadModel).register(decisionRouterModel);
  const runtime = new OmegaRuntime({ tools, providers });
  const workflow = pageWorkflowDefinition(shiftLeadModel, decisionRouterModel);
  const runner = new AgentWorkflowRunner({
    runtime,
    agents: [shiftLeadSpec(shiftLeadModel), decisionRouterSpec(decisionRouterModel)],
    journal,
    onEvent: checkpointSaver(runsDir, pageHash)
  });
  return { runner, workflow };
}

/** Run the page workflow, or resume it from the atomic checkpoint when one exists for the pageHash. */
export async function runOrResumePage({ page, runsDir, live = false, hangProbe = false, journal = false, engines, policy, memory, scriptMode, doctorSummary } = {}) {
  const pageHash = page.pageHash;
  const { runner, workflow } = createPageRunner({ runsDir, pageHash, live, hangProbe, journal, engines, policy, memory, scriptMode, doctorSummary });
  const file = checkpointFile(runsDir, pageHash);
  if (existsSync(file)) {
    const { checkpoint } = readSavedCheckpoint(runsDir, pageHash);
    return runner.resume(workflow.workflow, { input: checkpoint.state.input }, { checkpoint });
  }
  return runner.run(workflow.workflow, { input: { pageHash, ...page }, metadata: { pageHash } });
}

/** Resume a killed run from the checkpoint on disk; completed steps are not repeated. */
export function resumePageFromDisk({ pageHash, runsDir, live = false, journal = false, engines, policy, memory, scriptMode, doctorSummary } = {}) {
  const { checkpoint } = readSavedCheckpoint(runsDir, pageHash);
  const { runner, workflow } = createPageRunner({ runsDir, pageHash, live, journal, engines, policy, memory, scriptMode, doctorSummary });
  return runner.resume(workflow.workflow, { input: checkpoint.state.input }, { checkpoint });
}