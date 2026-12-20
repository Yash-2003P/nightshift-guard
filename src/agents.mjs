/**
 * The NightShift crew: agent specs with least-privilege tool scopes, and a model factory that uses
 * NVIDIA NIM chat completions when NVIDIA_NIM_API_KEY is set and the offline EchoModelProvider
 * otherwise (keyless --dry-run and node --test).
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";

import { EchoModelProvider, chatCompletionsModel, tool } from "@future-agi/omega-core";

export const NIM_BASE_URL = "https://integrate.api.nvidia.com/v1";

/** The NIM model chain tried in order; never the stale meta/llama-3.1-70b-instruct. */
export const MODEL_PRIORITY = [
  "qwen/qwen4-35b-a3b",
  "nvidia/nemotron-3.5-super-vl-120b-a12b",
  "nvidia/nemotron-3.5-lightning-30b-a3b",
  "minimaxai/minimax-m3.1-flash",
  "moonshotai/kimi-k3.1-pro",
  "poolside/laguna-xs-2.1",
  "nvidia/nemotron-3-nano-omni-30b-a3b-reasoning"
];

/** Default model per crew role; roles without an entry fall back to MODEL_PRIORITY[0]. */
export const ROLE_MODELS = {
  shiftLead: "nvidia/nemotron-3.5-lightning-30b-a3b",
  decisionRouter: "qwen/qwen4-35b-a3b",
  refereeQa: "qwen/qwen4-35b-a3b",
  verifierReporter: "nvidia/nemotron-3.5-lightning-30b-a3b"
};

/** NIM chat-completions model when the key is present, otherwise the offline echo model. */
export function createModelProvider(env = process.env, role) {
  const apiKey = env.NVIDIA_NIM_API_KEY;
  if (!apiKey) return new EchoModelProvider();
  return chatCompletionsModel({
    id: role ? `nim-${role}` : "nim",
    model: env.NVIDIA_NIM_MODEL || ROLE_MODELS[role] || MODEL_PRIORITY[0],
    baseUrl: env.NVIDIA_NIM_BASE_URL ?? NIM_BASE_URL,
    apiKey
  });
}

const FALLBACK_STATUSES = new Set([400, 404, 429, 503]);

const statusOf = (error) => {
  const status = error?.status ?? error?.statusCode ?? error?.response?.status;
  return typeof status === "number" ? status : null;
};

/** True for the statuses (400/404/429/503) and timeouts that justify trying the next model. */
export function isFallbackEligible(error) {
  const status = statusOf(error);
  if (status !== null) return FALLBACK_STATUSES.has(status);
  const message = String(error?.message ?? error ?? "").toLowerCase();
  return message.includes("timeout") || message.includes("timed out") || message.includes("etimedout") || message.includes("econnreset");
}

/**
 * Run `run(model, provider)` against the MODEL_PRIORITY chain, moving to the next candidate on
 * 400/404/429/503/timeouts. A non-fallback error is rethrown immediately.
 */
export async function callWithFallback({ role, env = process.env, run }) {
  const candidates = env.NVIDIA_NIM_MODEL ? [env.NVIDIA_NIM_MODEL] : MODEL_PRIORITY;
  let lastError = null;
  for (const model of candidates) {
    try {
      return await run(model, createModelProvider(env, role));
    } catch (error) {
      lastError = error;
      if (!isFallbackEligible(error)) throw error;
    }
  }
  throw lastError;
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

/** 2. decision-router: reads Referee metrics; no tools; strict one-line JSON routing action. */
export const decisionRouterSpec = (model) => ({
  id: "decision-router",
  name: "Decision router",
  instructions:
    "You are the decision router for the night shift. Read the Referee metrics and answer with exactly one line of " +
    'strict JSON: {"action":"ACCEPT|SWITCH_VIEW|ESCALATE_CHANDRA|QUEUE_HARD_CASE|REJECT","reason":"..."}. ' +
    "Never rewrite page text and never add prose around the JSON.",
  model: model.id,
  tools: []
});

/** 3. referee-qa: clusters rejects/hard cases; may only write repair briefs under briefs/. */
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

/** Sanitize a free-form token down to the safe `[a-z0-9_-]` character set. */
const sanitizeToken = (value) => String(value ?? "").toLowerCase().replace(/[^a-z0-9_-]/g, "_").slice(0, 32);

/**
 * The write_repair_brief tool: writes one JSON brief per cluster, confined to `briefsDir`. The
 * pageHash and cluster are sanitized to `[a-z0-9_-]` and the resolved path is checked against the
 * root with `relative`, so `../` and sibling-prefix names (briefs-evil) cannot escape the directory.
 */
export function createWriteRepairBriefTool({ briefsDir = "briefs", now = () => new Date().toISOString() } = {}) {
  const root = resolve(briefsDir);
  return tool({
    name: "write_repair_brief",
    description: "Write a repair brief for one cluster of rejects or hard cases. Briefs land only under briefs/.",
    inputSchema: { pageHash: "string", cluster: "string", notes: "string" },
    execute: ({ pageHash, cluster, notes }) => {
      mkdirSync(root, { recursive: true });
      const safeCluster = sanitizeToken(cluster) || "cluster";
      const safeHash = sanitizeToken(pageHash) || "page";
      const file = resolve(root, `repair-${safeCluster}-${safeHash.slice(0, 8)}.json`);
      const rel = relative(root, file);
      if (rel.startsWith("..") || isAbsolute(rel) || !file.endsWith(".json")) {
        throw new Error("repair briefs must stay under the briefs directory");
      }
      writeFileSync(file, JSON.stringify({ pageHash, cluster: safeCluster, notes, writtenAt: now() }, null, 2), "utf8");
      return { path: file, pageHash, cluster: safeCluster };
    }
  });
}