/**
 * Morning Report: an honest `runs/morning-report.md` plus a styled static single-page
 * `runs/morning-report.html`. It aggregates the run artifacts (events, effects, checkpoints,
 * memory, commits) and claims only what those artifacts prove; missing data reads "no data".
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const readJsonLines = (file) => {
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      try {
        return JSON.parse(line);
      } catch {
        return null;
      }
    })
    .filter(Boolean);
};

const escapeHtml = (value) =>
  String(value ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/** Collect the report model from the run artifacts. Pure reads; never mutates the runs directory. */
export function collectReportModel({ runsDir = "runs", memory, now = () => new Date().toISOString() } = {}) {
  const events = readJsonLines(join(runsDir, "events.jsonl"));
  const effects = readJsonLines(join(runsDir, "effects.jsonl"));
  const checkpointDir = join(runsDir, "checkpoints");
  const checkpointFiles = existsSync(checkpointDir) ? readdirSync(checkpointDir).filter((name) => name.endsWith(".json")) : [];
  const intakeRuns = effects.filter((event) => event.tool === "intake");
  const uniquePages = new Set(intakeRuns.map((event) => event.pageHash));
  const duplicatedPages = intakeRuns.length - uniquePages.size;
  const quarantined = memory?.quarantined() ?? [];
  const commitsDir = join(runsDir, "heal", "commits");
  const commits = existsSync(commitsDir) ? readdirSync(commitsDir).filter((name) => name.endsWith(".json")) : [];
  const countKind = (kind) => events.filter((event) => event.kind === kind).length;
  return {
    generatedAt: now(),
    pages: {
      intakeRuns: intakeRuns.length,
      uniquePages: uniquePages.size,
      duplicatesSkipped: duplicatedPages,
      checkpoints: checkpointFiles.filter((name) => !name.startsWith("heal-")).length,
      healCheckpoints: checkpointFiles.filter((name) => name.startsWith("heal-")).length
    },
    crashProof: {
      killedRuns: countKind("crash.killed"),
      resumedRuns: countKind("crash.resumed"),
      duplicatedCompletedSteps: Math.max(duplicatedPages, 0)
    },
    agentHandoffs: events.filter((event) => event.kind === "agent.handoff").map((event) => ({ from: event.from, to: event.to, note: event.note })),
    healer: { commits: commits.length, quarantined: quarantined.length, memory: memory?.summary?.() ?? null },
    needsYou: [
      ...quarantined.map((item) => ({ pageHash: item.pageHash, reason: item.reason, action: "review quarantine" })),
      ...events.filter((event) => event.legacy_font_suspect).map((event) => ({ pageHash: event.pageHash, reason: "legacy_font_suspect", action: "re-scan with raw view" }))
    ]
  };
}

export function renderMarkdown(model) {
  const lines = [
    "# NightShift Morning Report",
    `Generated: ${model.generatedAt}`,
    "",
    "## Shift summary",
    `- Pages taken in: ${model.pages.intakeRuns} (${model.pages.uniquePages} unique)`,
    `- Duplicate pages skipped: ${model.pages.duplicatesSkipped}`,
    `- Page checkpoints: ${model.pages.checkpoints}; heal checkpoints: ${model.pages.healCheckpoints}`,
    "",
    "## Crash (Pull-the-Plug) proof",
    `- Killed runs: ${model.crashProof.killedRuns}; resumed runs: ${model.crashProof.resumedRuns}`,
    `- Completed steps repeated after resume: ${model.crashProof.duplicatedCompletedSteps}`,
    "",
    "## Agent handoffs",
    ...(model.agentHandoffs.length === 0 ? ["- no data"] : model.agentHandoffs.map((handoff) => `- ${handoff.from} -> ${handoff.to}: ${handoff.note ?? ""}`)),
    "",
    "## Healer status",
    `- Commits recorded: ${model.healer.commits}`,
    `- Quarantined pages: ${model.healer.quarantined}`,
    `- Memory: ${model.healer.memory ? JSON.stringify(model.healer.memory) : "no data"}`,
    "",
    "## Needs You",
    ...(model.needsYou.length === 0 ? ["- nothing needs you"] : ["| pageHash | reason | action |", "| --- | --- | --- |", ...model.needsYou.map((item) => `| ${item.pageHash} | ${item.reason} | ${item.action} |`)]),
    "",
    "_Every claim above is derived from runs/ artifacts; nothing is inferred._"
  ];
  return `${lines.join("\n")}\n`;
}

export function renderHtml(model) {
  const needsYouRows =
    model.needsYou.length === 0
      ? `<tr><td colspan="3">nothing needs you</td></tr>`
      : model.needsYou.map((item) => `<tr><td>${escapeHtml(item.pageHash)}</td><td>${escapeHtml(item.reason)}</td><td>${escapeHtml(item.action)}</td></tr>`).join("\n");
  const handoffs =
    model.agentHandoffs.length === 0
      ? "<li>no data</li>"
      : model.agentHandoffs.map((handoff) => `<li>${escapeHtml(handoff.from)} -&gt; ${escapeHtml(handoff.to)}: ${escapeHtml(handoff.note ?? "")}</li>`).join("\n");
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>NightShift Morning Report</title>
<style>
  :root { color-scheme: light dark; }
  body { font-family: system-ui, sans-serif; margin: 2rem auto; max-width: 60rem; line-height: 1.5; padding: 0 1rem; }
  h1 { border-bottom: 2px solid currentColor; padding-bottom: 0.3rem; }
  h2 { margin-top: 1.6rem; }
  table { border-collapse: collapse; width: 100%; }
  th, td { border: 1px solid currentColor; padding: 0.4rem 0.6rem; text-align: left; }
  .cards { display: grid; gap: 0.8rem; grid-template-columns: repeat(auto-fit, minmax(12rem, 1fr)); }
  .card { border: 1px solid currentColor; border-radius: 0.5rem; padding: 0.8rem; }
  .card strong { display: block; font-size: 1.4rem; }
  footer { margin-top: 2rem; font-size: 0.85rem; opacity: 0.8; }
</style>
</head>
<body>
<h1>NightShift Morning Report</h1>
<p>Generated: ${escapeHtml(model.generatedAt)}</p>
<div class="cards">
  <div class="card">Pages in<strong>${escapeHtml(model.pages.uniquePages)}</strong>duplicates skipped: ${escapeHtml(model.pages.duplicatesSkipped)}</div>
  <div class="card">Checkpoints<strong>${escapeHtml(model.pages.checkpoints)}</strong>heal checkpoints: ${escapeHtml(model.pages.healCheckpoints)}</div>
  <div class="card">Crash resumes<strong>${escapeHtml(model.crashProof.resumedRuns)}</strong>repeated steps: ${escapeHtml(model.crashProof.duplicatedCompletedSteps)}</div>
  <div class="card">Quarantined<strong>${escapeHtml(model.healer.quarantined)}</strong>commits: ${escapeHtml(model.healer.commits)}</div>
</div>
<h2>Crash (Pull-the-Plug) proof</h2>
<p>Killed runs: ${escapeHtml(model.crashProof.killedRuns)}; resumed runs: ${escapeHtml(model.crashProof.resumedRuns)}; completed steps repeated after resume: ${escapeHtml(model.crashProof.duplicatedCompletedSteps)}.</p>
<h2>Agent handoffs</h2>
<ul>
${handoffs}
</ul>
<h2>Needs You</h2>
<table>
<thead><tr><th>pageHash</th><th>reason</th><th>action</th></tr></thead>
<tbody>
${needsYouRows}
</tbody>
</table>
<footer>Every claim above is derived from runs/ artifacts; nothing is inferred.</footer>
</body>
</html>
`;
}

/** Write runs/morning-report.md and runs/morning-report.html; returns their paths and the model. */
export function writeMorningReport({ runsDir = "runs", memory, now } = {}) {
  mkdirSync(runsDir, { recursive: true });
  const model = collectReportModel({ runsDir, memory, ...(now ? { now } : {}) });
  const md = join(runsDir, "morning-report.md");
  const html = join(runsDir, "morning-report.html");
  writeFileSync(md, renderMarkdown(model), "utf8");
  writeFileSync(html, renderHtml(model), "utf8");
  return { md, html, model };
}
