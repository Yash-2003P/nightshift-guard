/**
 * OCR engine data plane: CPU-only and strictly sequential. `withLlamaServer` starts exactly one
 * llama-server at a time (a module-level gate serializes every lifecycle: spawn -> poll /health ->
 * run -> stop). Indra runs through an async `execFile` so SIGTERM cancels it cleanly. The mock
 * engines make keyless runs and tests deterministic and emit one mild disagreement line for DPO
 * testing without ever faking an `abstained`.
 */
import { execFile, spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { request } from "node:http";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

const HERE = dirname(fileURLToPath(import.meta.url));
export const INDRA_RUNNER = join(HERE, "..", "scripts", "indra_runner.py");

/**
 * Resolve the Python interpreter path-independently: `INDRA_PYTHON` first, then a repo-local venv
 * (`​.venv/bin/python` on POSIX, `​.venv/Scripts/python.exe` on Windows), then `python3`.
 */
export function resolvePythonBin() {
  const fromEnv = process.env.INDRA_PYTHON;
  if (fromEnv && existsSync(fromEnv)) return fromEnv;
  const repoRoot = join(HERE, "..");
  const candidates = [join(repoRoot, ".venv", "bin", "python"), join(repoRoot, ".venv", "Scripts", "python.exe"), "python3"];
  return candidates.find((candidate) => candidate === "python3" || existsSync(candidate)) ?? "python3";
}

/** Sniff the real MIME type from the file extension so vision requests are not mislabeled. */
export function mimeForPath(imagePath) {
  const ext = String(imagePath ?? "").toLowerCase().split(".").pop();
  if (ext === "jpg" || ext === "jpeg") return "image/jpeg";
  if (ext === "webp") return "image/webp";
  return "image/png";
}

let serverGate = Promise.resolve();

const httpGet = (url) =>
  new Promise((resolveGet, rejectGet) => {
    const req = request(url, { timeout: 2_000 }, (res) => {
      res.resume();
      resolveGet(res.statusCode);
    });
    req.on("error", rejectGet);
    req.on("timeout", () => req.destroy(new Error("health probe timeout")));
    req.end();
  });

const waitHealthy = async (port, readyTimeoutMs, proc) => {
  const deadline = Date.now() + readyTimeoutMs;
  while (Date.now() < deadline) {
    if (proc.exitCode !== null) throw new Error(`llama-server exited early with code ${proc.exitCode}`);
    try {
      if ((await httpGet(`http://127.0.0.1:${port}/health`)) === 200) return;
    } catch {
      // not up yet
    }
    await new Promise((resolveWait) => setTimeout(resolveWait, 100));
  }
  throw new Error(`llama-server not healthy within ${readyTimeoutMs} ms`);
};

const stopServer = async (proc, stopTimeoutMs) => {
  if (proc.exitCode !== null) return;
  const exited = new Promise((resolveExit) => proc.once("exit", resolveExit));
  proc.kill("SIGTERM");
  const timer = setTimeout(() => proc.kill("SIGKILL"), stopTimeoutMs);
  await exited;
  clearTimeout(timer);
};

async function runOneServer(options, run) {
  const { command, args, port, readyTimeoutMs = 60_000, stopTimeoutMs = 5_000, env = {}, onStderr } = options;
  const proc = spawn(command, args, { env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "pipe"] });
  proc.stderr.on("data", (chunk) => onStderr?.(chunk.toString()));
  try {
    await waitHealthy(port, readyTimeoutMs, proc);
    return await run({ port, baseUrl: `http://127.0.0.1:${port}` });
  } finally {
    await stopServer(proc, stopTimeoutMs);
  }
}

/**
 * Run `run({ port, baseUrl })` inside one llama-server lifecycle. Every call is queued behind the
 * previous one, so two llama-server instances never run at once.
 */
export function withLlamaServer(options, run) {
  const launch = serverGate.then(() => runOneServer(options, run));
  serverGate = launch.then(
    () => {},
    () => {}
  );
  return launch;
}

const imagePrompt = (prompt) => prompt ?? "Transcribe this page. Preserve Devanagari matras exactly. Output only the text.";

const MAX_TOKENS = 4096;

async function llamaOcrRequest({ baseUrl, imagePath, prompt, model }) {
  const image = readFileSync(imagePath).toString("base64");
  const mime = mimeForPath(imagePath);
  const body = {
    model: model ?? "ocr",
    messages: [
      {
        role: "user",
        content: [
          { type: "text", text: imagePrompt(prompt) },
          { type: "image_url", image_url: { url: `data:${mime};base64,${image}` } }
        ]
      }
    ],
    max_tokens: MAX_TOKENS
  };
  const response = await fetch(`${baseUrl}/v1/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body)
  });
  if (!response.ok) throw new Error(`llama-server inference failed: HTTP ${response.status}`);
  const json = await response.json();
  return json.choices?.[0]?.message?.content ?? "";
}

/** OpenAI-compatible Modal endpoint (`vllm serve` behind `modal.web_server`); Bearer-key auth. */
async function modalOcrRequest({ imagePath, prompt, model }) {
  const baseUrl = process.env.MODAL_OCR_URL;
  if (!baseUrl) throw new Error("MODAL_OCR_URL is not set for the modal backend");
  const image = readFileSync(imagePath).toString("base64");
  const mime = mimeForPath(imagePath);
  const url = baseUrl.endsWith("/chat/completions") ? baseUrl : `${baseUrl.replace(/\/$/, "")}/v1/chat/completions`;
  const body = {
    model: model ?? process.env.MODAL_OCR_MODEL ?? "ocr",
    messages: [
      {
        role: "user",
        content: [
          { type: "text", text: imagePrompt(prompt) },
          { type: "image_url", image_url: { url: `data:${mime};base64,${image}` } }
        ]
      }
    ],
    max_tokens: MAX_TOKENS
  };
  const response = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${process.env.MODAL_OCR_KEY ?? ""}` },
    body: JSON.stringify(body)
  });
  if (!response.ok) throw new Error(`modal inference failed: HTTP ${response.status}`);
  const json = await response.json();
  return json.choices?.[0]?.message?.content ?? "";
}

const llamaArgs = ({ model, mmproj, port, threads = 4, extraArgs = [] }) => [
  "-m",
  model,
  "--mmproj",
  mmproj,
  "--special",
  "--jinja",
  "--host",
  "127.0.0.1",
  "--port",
  String(port),
  "-ngl",
  "0",
  "--threads",
  String(threads),
  ...extraArgs
];

/** Indra OCR 1.2/1.3 (ONNX CPU) via scripts/indra_runner.py; async execFile so SIGTERM cancels cleanly. */
export async function runIndraOcr(page, { threads = 4 } = {}) {
  const pythonBin = resolvePythonBin();
  const imagePath = page.imagePath ?? page.path ?? "";
  let stdout = "";
  try {
    const run = await execFileAsync(pythonBin, [INDRA_RUNNER, imagePath, "--threads", String(threads)], {
      timeout: 300_000,
      maxBuffer: 16 * 1024 * 1024
    });
    stdout = run.stdout;
  } catch (error) {
    throw new Error(`indra_runner failed: ${String(error.stderr ?? "").trim() || error.message}`);
  }
  return { engine: "indra", ...JSON.parse(stdout) };
}

/** Local GGUF server engine: a missing/unreadable GGUF returns `{ engine, skipped: true, text: "" }`. */
const serverEngine = ({ engine, modelEnvKey, mmprojEnvKey, extraArgs = [], readyTimeoutMs }) => async (page, options = {}) => {
  const model = process.env[modelEnvKey] ?? "";
  const mmproj = process.env[mmprojEnvKey] ?? "";
  if (!model || !existsSync(model)) return { engine, skipped: true, text: "" };
  return withLlamaServer(
    {
      command: options.llamaBin ?? "llama-server",
      args: llamaArgs({ model, mmproj, port: options.port ?? 8_123, threads: options.threads, extraArgs }),
      port: options.port ?? 8_123,
      readyTimeoutMs,
      onStderr: options.onStderr
    },
    async ({ baseUrl }) => ({ engine, text: await llamaOcrRequest({ baseUrl, imagePath: page.imagePath ?? page.path, prompt: options.prompt }) })
  );
};

/** Modal server engine: hits the OpenAI-compatible endpoint; unconfigured (no URL) returns skipped. */
const modalServerEngine = ({ engine, modelEnvKey }) => async (page, options = {}) => {
  if (!process.env.MODAL_OCR_URL) return { engine, skipped: true, text: "" };
  const model = process.env[modelEnvKey] ?? process.env.MODAL_OCR_MODEL ?? "";
  const text = await modalOcrRequest({ imagePath: page.imagePath ?? page.path, prompt: options.prompt, model });
  return { engine, text };
};

/** Patram 1.5 is an optional adapter: without one it is `skipped` (NEVER `abstained: true`). */
export async function runPatramOptional(page, { adapter } = {}) {
  if (typeof adapter !== "function") return { engine: "patram", skipped: true, text: "" };
  const text = await adapter(page);
  return typeof text === "string" && text.trim().length > 0 ? { engine: "patram", text } : { engine: "patram", skipped: true, text: "" };
}

/**
 * Deterministic engines for keyless runs and `node --test`. Each result carries a `lines` array.
 * chitrapathak emits one mild disagreement line (टिप्पणी। -> टिप्पणियों।, grapheme distance ~0.057)
 * for DPO testing; patram is `skipped`, never a fake `abstained`.
 */
export const MOCK_FIXTURE = "राष्ट्रभक्ति गीत के कवि की रचना और संपादन पर टिप्पणी।";
export const MOCK_DISAGREEMENT_FROM = "टिप्पणी।";
export const MOCK_DISAGREEMENT_TO = "टिप्पणियों।";

const mockBaseLines = (page, fixture) => {
  const source = page.engineTexts?.indra ?? page.text ?? fixture;
  return String(source)
    .split("\n")
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
};

const applyMockDisagreement = (lines) =>
  lines.map((line) => (line.includes(MOCK_DISAGREEMENT_FROM) ? line.replace(MOCK_DISAGREEMENT_FROM, MOCK_DISAGREEMENT_TO) : line));

export function createMockEngines({ fixture = MOCK_FIXTURE } = {}) {
  const result = (engine, page) => {
    const base = mockBaseLines(page, fixture);
    const lines = engine === "chitrapathak" ? applyMockDisagreement(base) : base;
    return { engine, text: lines.join("\n"), lines, layoutF1: 0.9 };
  };
  return {
    name: "mock",
    async runIndraOcr(page) {
      return { ...result("indra", page), blocks: [], reading_order: [], legacy_font_suspect: Boolean(page.legacy_font_suspect) };
    },
    async runSuryaOcr(page) {
      return result("surya", page);
    },
    async runChitrapathakOcr(page) {
      return result("chitrapathak", page);
    },
    async runChandraReferee(page) {
      return result("chandra", page);
    },
    async runPatramOptional(page) {
      return { engine: "patram", skipped: true, text: "" };
    }
  };
}

/**
 * Pick the engine set: `mock` (default, keyless) or `live`. In live mode `ENGINE_BACKEND=local`
 * uses one-at-a-time llama-server; `ENGINE_BACKEND=modal` uses the OpenAI-compatible Modal endpoint.
 */
export function createEngines({
  mode = process.env.NIGHTSHIFT_MODE ?? "mock",
  backend = process.env.ENGINE_BACKEND ?? "local",
  options = {}
} = {}) {
  if (mode === "live") {
    const server = backend === "modal" ? modalServerEngine : serverEngine;
    const name = backend === "modal" ? "modal" : "live";
    return {
      name,
      runIndraOcr: (page) => runIndraOcr(page, options),
      runSuryaOcr: server({ engine: "surya", modelEnvKey: "SURYA_GGUF_MODEL", mmprojEnvKey: "SURYA_MMPROJ", readyTimeoutMs: 60_000 }),
      runChitrapathakOcr: server({
        engine: "chitrapathak",
        modelEnvKey: "CHITRAPATHAK_GGUF_MODEL",
        mmprojEnvKey: "CHITRAPATHAK_MMPROJ",
        readyTimeoutMs: 60_000
      }),
      runChandraReferee: server({
        engine: "chandra",
        modelEnvKey: "CHANDRA_GGUF_MODEL",
        mmprojEnvKey: "CHANDRA_MMPROJ",
        extraArgs: ["--temp", "0"],
        readyTimeoutMs: 90_000
      }),
      runPatramOptional: (page) => runPatramOptional(page, options)
    };
  }
  return createMockEngines(options);
}

/**
 * Run the sequential engine sweep for one page. The Chandra referee only runs when the first three
 * engines disagree (max pairwise grapheme distance over the hard-case threshold).
 */
export async function runEnginesForPage(engines, page, { refereeThreshold = 0.15 } = {}) {
  const indra = await engines.runIndraOcr(page);
  const surya = await engines.runSuryaOcr(page);
  const chitrapathak = await engines.runChitrapathakOcr(page);
  const patram = await engines.runPatramOptional(page);
  const base = [indra, surya, chitrapathak];
  const { graphemeDistanceRatio } = await import("./devanagari.mjs");
  const texts = base.map((result) => result.text ?? "");
  let worst = 0;
  for (let i = 0; i < texts.length; i += 1) {
    for (let j = i + 1; j < texts.length; j += 1) worst = Math.max(worst, graphemeDistanceRatio(texts[i], texts[j]));
  }
  const chandra = worst > refereeThreshold ? await engines.runChandraReferee(page) : null;
  return { results: [...base, patram, ...(chandra ? [chandra] : [])], disagreement: worst };
}