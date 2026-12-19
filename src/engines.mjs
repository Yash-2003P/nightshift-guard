/**
 * OCR engine data plane: CPU-only and strictly sequential. `withLlamaServer` starts exactly one
 * llama-server at a time (a module-level gate serializes every lifecycle: spawn -> poll /health ->
 * run -> stop), and the mock engines make keyless runs and tests deterministic.
 */
import { spawn, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { request } from "node:http";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
export const INDRA_RUNNER = join(HERE, "..", "scripts", "indra_runner.py");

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

async function llamaOcrRequest({ baseUrl, imagePath, prompt, model }) {
  const image = readFileSync(imagePath).toString("base64");
  const body = {
    model: model ?? "ocr",
    messages: [
      {
        role: "user",
        content: [
          { type: "text", text: imagePrompt(prompt) },
          { type: "image_url", image_url: { url: `data:image/png;base64,${image}` } }
        ]
      }
    ],
    max_tokens: 2_048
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

/** Indra OCR 1.2/1.3 (ONNX CPU) via scripts/indra_runner.py; never the tiny model for Hindi. */
export function runIndraOcr(page, { pythonBin = "python3", threads = 4 } = {}) {
  const run = spawnSync(pythonBin, [INDRA_RUNNER, page.imagePath ?? page.path ?? "", "--threads", String(threads)], {
    encoding: "utf8",
    timeout: 300_000
  });
  if (run.status !== 0) throw new Error(`indra_runner failed: ${run.stderr?.trim() || `exit ${run.status}`}`);
  return { engine: "indra", ...JSON.parse(run.stdout) };
}

const serverEngine = ({ model, mmproj, engine, extraArgs, readyTimeoutMs }) => async (page, options = {}) =>
  withLlamaServer(
    {
      command: options.llamaBin ?? "llama-server",
      args: llamaArgs({ model, mmproj, port: options.port ?? 8_123, threads: options.threads, extraArgs }),
      port: options.port ?? 8_123,
      readyTimeoutMs,
      onStderr: options.onStderr
    },
    async ({ baseUrl }) => ({ engine, text: await llamaOcrRequest({ baseUrl, imagePath: page.imagePath ?? page.path, prompt: options.prompt }) })
  );

/** Surya OCR 2.5 GGUF; `--special --jinja` are mandatory for this model. */
export const runSuryaOcr = serverEngine({ model: process.env.SURYA_GGUF_MODEL ?? "", mmproj: process.env.SURYA_MMPROJ ?? "", engine: "surya" });

/** Chitrapathak-2 GGUF: the Indic book second opinion. */
export const runChitrapathakOcr = serverEngine({
  model: process.env.CHITRAPATHAK_GGUF_MODEL ?? "",
  mmproj: process.env.CHITRAPATHAK_MMPROJ ?? "",
  engine: "chitrapathak"
});

/** Chandra OCR 2 GGUF: heavy hard-case referee, only when the first three engines disagree. */
export const runChandraReferee = serverEngine({
  model: process.env.CHANDRA_GGUF_MODEL ?? "",
  mmproj: process.env.CHANDRA_MMPROJ ?? "",
  engine: "chandra",
  extraArgs: ["--temp", "0"]
});

/** Patram 1.5 is an optional adapter stub: without an adapter it abstains (referee code "abstained"). */
export async function runPatramOptional(page, { adapter } = {}) {
  if (typeof adapter !== "function") return { engine: "patram", abstained: true, text: "", reason: "adapter-not-configured" };
  const text = await adapter(page);
  return typeof text === "string" && text.trim().length > 0 ? { engine: "patram", abstained: false, text } : { engine: "patram", abstained: true, text: "" };
}

/**
 * Deterministic engines for keyless runs and `node --test`. Page records may carry `engineTexts`
 * (`{ indra, surya, chitrapathak, chandra }`) and `patramAbstains`; otherwise a fixed fixture is used.
 */
export const MOCK_FIXTURE = "राष्ट्रभक्ति गीत के कवि की रचना और संपादन पर टिप्पणी।";

export function createMockEngines({ fixture = MOCK_FIXTURE } = {}) {
  const result = (engine, page) => ({
    engine,
    text: page.engineTexts?.[engine] ?? page.text ?? fixture,
    layoutF1: page.engineLayoutF1?.[engine] ?? 0.9
  });
  return {
    name: "mock",
    async runIndraOcr(page) {
      return { ...result("indra", page), blocks: [], reading_order: [], lines: [], legacy_font_suspect: Boolean(page.legacy_font_suspect) };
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
      if (page.patramAbstains !== false) return { engine: "patram", abstained: true, text: "", reason: "mock-abstains" };
      return { engine: "patram", abstained: false, text: page.text ?? fixture };
    }
  };
}

/** Pick the engine set: `mock` (default, keyless) or `live` (real local engines, sequential). */
export function createEngines({ mode = process.env.NIGHTSHIFT_MODE ?? "mock", options = {} } = {}) {
  if (mode === "live") {
    return {
      name: "live",
      runIndraOcr: (page) => runIndraOcr(page, options),
      runSuryaOcr: (page) => runSuryaOcr(page, options),
      runChitrapathakOcr: (page) => runChitrapathakOcr(page, options),
      runChandraReferee: (page) => runChandraReferee(page, options),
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
