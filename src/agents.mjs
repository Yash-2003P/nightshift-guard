/**
 * The NightShift crew: agent specs with least-privilege tool scopes, and a model factory that uses
 * NVIDIA NIM chat completions when NVIDIA_NIM_API_KEY is set and the offline EchoModelProvider
 * otherwise (keyless --dry-run and node --test).
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

import { EchoModelProvider, chatCompletionsModel, tool } from "@future-agi/omega-core";

export const NIM_BASE_URL = "https://integrate.api.nvidia.com/v1";
export const NIM_DEFAULT_MODEL = "meta/llama-3.1-70b-instruct";

/** NIM chat-completions model when the key is present, otherwise the offline echo model. */
export function createModelProvider(env = process.env) {
  const apiKey = env.NVIDIA_NIM_API_KEY;
  if (!apiKey) return new EchoModelProvider();
  return chatCompletionsModel({
    id: "nim",
    model: env.NVIDIA_NIM_MODEL ?? NIM_DEFAULT_MODEL,
    baseUrl: env.NVIDIA_NIM_BASE_URL ?? NIM_BASE_URL,
    apiKey
  });
}

/** 1. shift-lead: reads intake/probe summary + past failures; no tools at all. */
export const shiftLeadSpec = (model) => ({
  id: "shift-lead",
  name: "Shift lead",
  instructions:
    "You are the night-shift lead for an Indic OCR data plane. Read the intake and engine probe summary, " +
    "plus any past failures. Choose the per-engine view (raw or sauvola) and flag legacy_font_suspect pages. " +
    'Answer in one line of JSON: {"view":"raw|sauvola","legacy_font_suspect":true|false,"notes":"..."}. Never rewrite page text.',
  model: model.id,
  tools: []
});

/** 2. referee-qa: clusters rejects/hard cases; may only write repair briefs under briefs/. */
export const qaClusterSpec = (model) => ({
  id: "referee-qa",
  name: "Referee QA",
  instructions:
    "You are referee QA for the night shift. Cluster rejects and hard cases into matra_clip, binarization_loss, " +
    "repetition, layout_mismatch, abstained and legacy_font. Check attempt counts stay below the policy maximum. " +
    "Write a repair brief with write_repair_brief ONLY when a cluster needs a heal attempt; never touch page text.",
  model: model.id,
  tools: ["write_repair_brief"]
});

/** 4. verifier-reporter: the deterministic verifier.mjs does the enforcing; the agent narrates. */
export const reporterSpec = (model) => ({
  id: "verifier-reporter",
  name: "Verifier reporter",
  instructions:
    "You are the verifier-reporter. The deterministic verifier has already checked blast radius, anti-cheat rules, " +
    "graphemeCer and layoutF1, tests and secrets. Summarize the verdict and the Needs You table in plain language. " +
    "Never claim a check passed when the verdict says it failed.",
  model: model.id,
  tools: []
});

/**
 * The write_repair_brief tool: writes one JSON brief per cluster, confined to `briefsDir`. Any path
 * that resolves outside the briefs directory is refused.
 */
export function createWriteRepairBriefTool({ briefsDir = "briefs", now = () => new Date().toISOString() } = {}) {
  const root = resolve(briefsDir);
  return tool({
    name: "write_repair_brief",
    description: "Write a repair brief for one cluster of rejects or hard cases. Briefs land only under briefs/.",
    inputSchema: { pageHash: "string", cluster: "string", notes: "string" },
    execute: ({ pageHash, cluster, notes }) => {
      mkdirSync(root, { recursive: true });
      const safeCluster = String(cluster).replace(/[^a-z0-9_-]/gi, "_");
      const file = resolve(root, `repair-${safeCluster}-${String(pageHash).slice(0, 8)}.json`);
      if (!file.startsWith(root)) throw new Error("repair briefs must stay under the briefs directory");
      writeFileSync(file, JSON.stringify({ pageHash, cluster: safeCluster, notes, writtenAt: now() }, null, 2), "utf8");
      return { path: file, pageHash, cluster: safeCluster };
    }
  });
}
