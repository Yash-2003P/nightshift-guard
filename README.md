# NightShift Guard

Crash-safe, CPU-only Indic OCR night shift built with Tirion & Omega (`@future-agi/omega-core`,
`@future-agi/omega-sdk`, `@future-agi/omega-memory` — never `@omega/*`).

## Architecture

```
page images ──▶ intake (sha256 pageHash, duplicate skip, legacy-font audit, matra-padded bboxes)
            ──▶ engines (sequential; one llama-server at a time)
            │     Indra OCR 1.2/1.3 (ONNX CPU) ─ layout + reading order + tables + legacy-font audit + cheap voter
            │     Surya OCR 2.5 GGUF (Q8_0 + mmproj, `--special --jinja` mandatory)
            │     Chitrapathak-2 GGUF (Q5_K_M + mmproj-Q8_0) ─ Indic book second opinion
            │     Chandra OCR 2 GGUF (Q4_K_M + mmproj-q8_0) ─ heavy referee, ONLY when the first three disagree
            │     Patram 1.5 optional adapter stub ─ abstains (Referee reason code `abstained`)
            ──▶ referee (pairwise grapheme edit distance / Consensus Entropy, length-ratio spread,
            │            script ratio, grapheme validity, repetition) ──▶ accept / hard_case / reject
            ──▶ cleaner (whole-line drops with reason codes; never rewrites words)
            ──▶ memory (attempt counts < 2, failure-class quarantine) + dataset builder (split by pageHash)
            ──▶ page-workflow & heal-workflow (Omega AgentWorkflowRunner, atomic checkpoints)
            ──▶ morning report (runs/morning-report.md + styled runs/morning-report.html)
```

## The 4-agent crew (least-privilege tool scopes)

1. **shift-lead** — `agentStep`, tools `[]`. Reads intake/probe summary + past failures; selects the
   per-engine view (`raw` vs `sauvola`) and flags `legacy_font_suspect`.
2. **referee-qa** — `agentStep`, tools `["write_repair_brief"]`. Clusters rejects/hard cases
   (`matra_clip`, `binarization_loss`, `repetition`, `layout_mismatch`, `abstained`, `legacy_font`),
   checks attempt counts (< 2) in the omega-memory-backed store, writes repair briefs ONLY under
   `briefs/`.
3. **healer-fixer** — Cookbook 52 `CommandSubagentRunner` + `SubagentSupervisor` +
   `LocalSandbox({ mode: "local", root, inheritEnv: false })` + `createShellSubagentProfile` +
   `FileSubagentSessionStore`. Runs headless `tirion` on isolated branch `nightshift/heal-<id>` with
   the exact flag set (below); retries exit code 75 up to 2 times.
4. **verifier-reporter** — `agentStep` + deterministic `src/verifier.mjs`. Enforces the policy blast
   radius (`maxFilesPerFix=4`, `maxChangedLines=180`, forbidden paths), bans `.skip(`, `.only(`,
   `NOSONAR` and deleted tests, checks BOTH `graphemeCer` and `layoutF1`, runs `node --test` and
   `tirion secrets scan` (regex fallback). Decides commit vs rollback+quarantine and narrates the
   Morning Report.

Model factory: NVIDIA NIM `chatCompletionsModel` when `NVIDIA_NIM_API_KEY` is set, otherwise the
offline `EchoModelProvider` (keyless `--dry-run` and `node --test`).

## Setup

```sh
npm install
cp .env.example .env   # optional: NVIDIA_NIM_API_KEY switches the crew to NIM; echo model otherwise
```

Everything runs keyless: the deterministic mock engines and the offline echo model need no key, no
network and no GPU credits.

## Night commands

| command | what it does |
| --- | --- |
| `npm run shift` | long 6.5h-capable run: Omega `createWorkQueue` (JSONL) + lockfile + clean SIGINT/SIGTERM |
| `npm run batch` | one sequential batch over the demo pages |
| `npm run heal` | run the heal workflow (PASS → commit_branch, fallback → rollback_quarantine) |
| `npm run report` | regenerate the morning report |
| `npm run demo:crash` | Pull-the-Plug proof (below) |
| `npm test` | keyless `node:test` suite |

## Pull-the-Plug (crash) instructions

`npm run demo:crash` starts a page workflow whose probe tool records its effect and then hangs,
SIGKILLs the child mid-superstep, resumes from the atomic checkpoint keyed by `pageHash` and proves
that **zero completed steps repeat** (intake runs exactly once; the resumed run ends `succeeded`).
The same checkpoint/resume machinery backs `shift` after any crash: delete nothing, just run the
command again — `runOrResumePage` picks up the checkpoint automatically.

## Tool disclosures

- `shift-lead`: no tools at all; only reads intake/probe summaries and past failures.
- `referee-qa`: `write_repair_brief` only, path-confined to `briefs/`.
- `healer-fixer`: headless `tirion` with the fixed flag set
  `--prompt - --in-process --mode build --access auto --prompt-permission-mode allow-and-record
  --shell-sandbox best-effort --max-model-requests 12 --timeout 180 --format result-json
  --result-file <path>`; sandbox never inherits the parent environment; durable sessions recorded in
  `runs/subagent-sessions.json`.
- `verifier-reporter`: deterministic checks only (blast radius, `.skip(`/`.only(`/`NOSONAR`/
  `eslint-disable`/deleted-test bans, golden `graphemeCer` & `layoutF1`, `node --test`, `tirion
  secrets scan` with regex fallback); the agent may not claim a check passed when the verifier
  failed it.

## License

Apache-2.0 (see `package.json`).