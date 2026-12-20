# NightShift Guard — Crash-Safe Indic & Multilingual OCR Dataset Factory

[![SonarCloud Quality Gate](https://sonarcloud.io/api/project_badges/measure?project=Yash-2003P_nightshift-guard&metric=alert_status)](https://sonarcloud.io/project/overview?id=Yash-2003P_nightshift-guard)
[![License: Apache-2.0](https://img.shields.io/badge/License-Apache_2.0-blue.svg)](LICENSE)

A **CPU-only, crash-safe CLI harness** (plus zero-server static HTML Morning Report) built with **Tirion** (Sonar) and **Omega** (`@future-agi/omega-core`, `@future-agi/omega-sdk`, `@future-agi/omega-memory`).

---

## Why This Exists & Who It's For

Teams digitizing real **Devanagari (Hindi, Marathi, Nepali), mixed Hindi-English, and scanned books/documents** hit three painful problems:
1. **OCR VLMs hallucinate or destroy matras** when pages are aggressively binarized, tightly cropped, or rewritten by general LMs (which silently alter dialect words and names).
2. **CPU-only hardware breaks naive multi-model pipelines** — running multiple VLM servers at once OOMs a laptop, and crashing at 3:00 AM wastes hours by re-processing finished pages.
3. **Teams can't trust overnight autonomous code edits** — an agent left alone might delete failing tests, add `.skip` / `NOSONAR`, touch `.env`, or loop forever on a broken patch.

**NightShift Guard** solves all three: it turns raw scanned pages into **clean, verified training datasets** (SFT, DPO, GRPO, and a high-value `hard_cases` queue), **recovers from `SIGKILL` mid-step without repeating finished work**, and only accepts self-healing code patches through **Tirion + anti-cheat verification + SonarQube Cloud**.

### Core Use Cases
- **Fine-tuning data factory:** Produce page-level JSON, line-level SFT JSONL, DPO pairs, and GRPO specs split strictly by `pageHash` (preventing train/test leakage across lines).
- **Legacy-font PDF defense:** Audit PDF text layers before trusting them (catches Kruti Dev / DevLys Latin-encoded garbage).
- **Overnight unattended batch processing:** Sequential CPU execution (`Indra 1.2/1.3` ONNX + one `llama-server` GGUF at a time) across 6–8+ hours via Omega's durable JSONL work queue.
- **Self-healing preprocessing/cleaner loop:** When failure clusters repeat (`matra_clip`, `binarization_loss`, `repetition`, `layout_mismatch`, `abstained`, `legacy_font`), Omega hands the brief to headless **Tirion** on an isolated branch and gates every edit before commit.

---

## Architecture Diagram

```mermaid
flowchart TB
    subgraph INPUT["1. Input & Policy Contract"]
        IMG["Page Images / PDFs<br/>(hi, en, hi-en, mr, ne)"]
        POL["nightshift.policy.json<br/>(Sleep Contract & RBAC)"]
    end

    subgraph OMEGA["2. Omega Orchestration & Durability"]
        Q["createWorkQueue (JSONL)<br/>+ Lockfile + SIGINT/SIGTERM"]
        PW["page-workflow.mjs<br/>AgentWorkflowRunner<br/>Atomic Checkpoint per pageHash"]
        MEM["memory.mjs<br/>Attempts & Quarantine (< 2)"]
    end

    subgraph AGENTS["3. Four-Agent Crew (Least-Privilege)"]
        A1["1. shift-lead (tools: [])<br/>Chooses raw vs sauvola view<br/>Flags legacy_font_suspect"]
        A2["2. referee-qa (write_repair_brief only)<br/>Clusters failures under briefs/"]
        A3["3. healer-fixer (Cookbook 52)<br/>SubagentSupervisor -> headless tirion<br/>Isolated branch nightshift/heal-*"]
        A4["4. verifier-reporter + verifier.mjs<br/>Anti-cheat gate + graphemeCer & layoutF1<br/>Secret scan + Honest Report"]
    end

    subgraph DATAPLANE["4. Sequential Local OCR Pool (0 API Credits, 1 Server at a Time)"]
        E1["Indra OCR 1.2/1.3 (ONNX CPU, ~114 MB)<br/>Layout, Tables, Legacy-Font Audit, Voter"]
        E2["Surya OCR 2.5 GGUF (Q8_0, ~836 MB)<br/>llama-server --special --jinja"]
        E3["Chitrapathak-2 GGUF (Q5_K_M, ~3.3 GB)<br/>Indic Book Second Opinion"]
        E4["Chandra OCR 2 GGUF (Q4_K_M, ~3.4 GB)<br/>Hard-Case Referee Only"]
        E5["Patram 1.5 Adapter (Optional / Modal)<br/>Emits reasonCode: abstained"]
    end

    subgraph OUT["5. Verified Outputs"]
        DS["dataset/ (split by pageHash)<br/>page_level, line_level_sft, dpo, grpo, hard_cases"]
        REP["runs/morning-report.md<br/>runs/morning-report.html (Static)"]
        SQ["GitHub main -> SonarQube Cloud<br/>Quality Gate: OK (0 Issues)"]
    end

    IMG --> Q --> PW
    POL --> A1 & A2 & A4
    PW --> A1 --> E1 --> E2 --> E3
    E3 -->|"Disagreement only"| E4
    E3 -.->|"Optional cloud/Modal"| E5
    E1 & E2 & E3 & E4 & E5 --> DS
    DS -->|"Rejects / Hard Cases"| A2 --> A3 --> A4
    A2 & A4 <--> MEM
    A4 -->|"PASS -> commit_branch"| SQ
    A4 -->|"FAIL -> rollback_quarantine"| REP
    DS --> REP
```

---

## Pull-the-Plug Crash Recovery Flow

```mermaid
sequenceDiagram
    participant CLI as cli.mjs (demo-crash / shift)
    participant WF as AgentWorkflowRunner
    participant Disk as runs/checkpoints/{pageHash}.json
    participant Log as runs/effects.jsonl

    CLI->>WF: runOrResumePage(page)
    WF->>Log: intake (runs ONCE)
    WF->>Disk: atomic write (.tmp -> rename) after superstep 1
    WF->>Log: probe (starts...)
    Note over CLI,WF: SIGKILL hits mid-step!
    CLI--xWF: kill -9 (process terminated)
    CLI->>WF: resumePageFromDisk(pageHash)
    WF->>Disk: load last committed checkpoint
    Note over WF: Skips completed intake step!
    WF->>Log: resumes from unfinished superstep
    WF->>Disk: atomic write -> succeeded
    CLI->>CLI: Asserts intake count == 1
```

---

## Folder Structure

```text
nightshift-guard/
├── .env.example                 # Template env vars (no secrets committed)
├── .gitignore                   # Blocks .env, .venv, models, state, dataset, __pycache__
├── .sonarcloud.properties       # SonarCloud Automatic Analysis config (Python 3.14, JS)
├── LICENSE                      # Apache-2.0 License
├── nightshift.policy.json       # Sleep Contract: matra padding, blast-radius, banned diffs
├── package.json                 # Node 22 ESM scripts & @future-agi/omega-* dependencies
├── README.md                    # Documentation (this file)
├── scripts/
│   ├── indra_runner.py          # Python CLI wrapper for Indra OCR 1.2/1.3 (default, NOT tiny)
│   └── hang-probe-child.mjs     # Child process fixture for SIGKILL Pull-the-Plug proof
├── src/
│   ├── agents.mjs               # 4-agent specs, NIM priority/fallback chain, path-safe brief tool
│   ├── cleaner.mjs              # Conservative whole-line drop rules (never rewrites words)
│   ├── cli.mjs                  # CLI: shift, run-batch, heal, report, demo-crash
│   ├── dataset.mjs              # Deterministic SHA-256 split by pageHash (SFT, DPO, GRPO)
│   ├── devanagari.mjs           # Intl.Segmenter graphemes, edit distance, matra/halant checks
│   ├── engines.mjs              # Sequential withLlamaServer lifecycle + Indra/Surya/Chitrapathak/Chandra
│   ├── heal-workflow.mjs        # Checkpointed heal graph (qa -> triage -> healer -> verify -> gate)
│   ├── intake.mjs               # SHA-256 hashing, dedup, legacy-font audit, matra bbox expansion
│   ├── logger.mjs               # Dual logger (night-shift.log + events.jsonl) with secret redaction
│   ├── memory.mjs               # Persistent attempt counter & quarantine (< maxHealAttempts)
│   ├── page-workflow.mjs        # Checkpointed per-page OCR graph keyed by pageHash
│   ├── referee.mjs              # Consensus Entropy + layout_mismatch + abstained routing
│   ├── report.mjs               # Generates honest runs/morning-report.{md,html}
│   ├── tirion-healer.mjs        # Cookbook 52 SubagentSupervisor invoking headless tirion
│   └── verifier.mjs             # Anti-cheat diff guard, blast radius, graphemeCer + layoutF1, secrets
├── test/
│   └── nightshift.test.mjs      # Keyless node:test suite (25+ unit, RBAC, and SIGKILL tests)
└── runs/                        # Timestamped run logs, events & generated Morning Reports
```

---

## 4-Agent RBAC & Policy Matrix

| Agent | Omega Primitive | Allowed Tools / Scope | Hard Policy Guard |
|---|---|---|---|
| **`shift-lead`** | `agentStep` | `[]` *(read-only, zero disk/shell)* | Invalid JSON output safely defaults to `view: "raw"` |
| **`referee-qa`** | `agentStep` | `write_repair_brief` *(ONLY inside `briefs/`)* | Rejects `../`, prefix bypasses (`briefs-evil`), & non-`.json` paths; stops when `attempts >= 2` |
| **`healer-fixer`** | `SubagentSupervisor` + `LocalSandbox` | Headless `tirion --prompt -` on `nightshift/heal-*` | `inheritEnv: false`, `--in-process`, `--timeout 180`, `--max-model-requests 12`, exit-`75` retry cap `2` |
| **`verifier-reporter`** | `agentStep` + `verifier.mjs` | Deterministic checks only *(no write to `src/` or `test/`)* | Blocks `>4` files, `>180` lines, forbidden paths (`.env`, `.github/`, `LICENSE`, `package-lock.json`), `.skip(`, `.only(`, `NOSONAR`, `eslint-disable`, deleted tests, dropped `layoutF1`/`graphemeCer`, secrets |

### Verified Model Priority Lineup

* **Local CPU OCR Data Plane (0 API credits, sequential):**
  1. `indra-ocr >= 1.3.1` (`~114 MB` ONNX CPU — layout, reading order, tables, legacy-font check, cheap voter; never `indra-tiny` for Hindi)
  2. `datalab-to/surya-ocr-2.5-gguf` (`Q8_0` + `mmproj`, `~836 MB`, `--special --jinja` mandatory)
  3. `mradermacher/Chitrapathak-2-GGUF` (`Q5_K_M` + `mmproj-Q8_0`, `~3.3 GB`)
  4. `prithivMLmods/chandra-ocr-2-GGUF` (`Q4_K_M` + `mmproj-q8_0`, `~3.4 GB` — hard cases only)
  5. `Patram 1.5` optional adapter stub (supports `abstained` Referee code; intended for GPU / Modal off-box)
* **Agent & Tirion Coding Models (NVIDIA NIM free tier, verified live `HTTP 200 | TOOL_OK`, keyless `EchoModelProvider` in tests):**
  `qwen/qwen4-35b-a3b` $\rightarrow$ `nvidia/nemotron-3.5-super-vl-120b-a12b` / `nvidia/nemotron-3.5-lightning-30b-a3b` $\rightarrow$ `minimaxai/minimax-m3.1-flash` $\rightarrow$ `moonshotai/kimi-k3.1-pro` $\rightarrow$ `poolside/laguna-xs-2.1` / `nvidia/nemotron-3-nano-omni-30b-a3b-reasoning`.

---

## Quick Start & Commands

```bash
# 1. Install Node dependencies (Node >= 22.18)
npm install
cp .env.example .env   # Optional: set NVIDIA_NIM_API_KEY for live agents; keyless Echo works out of the box

# 2. Run keyless tests & live Pull-the-Plug SIGKILL recovery proof
npm test
npm run demo:crash

# 3. Run against real page images (install Python indra-ocr + Surya GGUF first)
python3 -m venv .venv && .venv/bin/pip install "indra-ocr>=1.3.1" huggingface_hub
npm run batch -- --input /path/to/pages --live --script-mode hi-en --limit 10
npm run shift -- --input /path/to/pages --live --hours 7.5 --tick-minutes 20 --script-mode hi-en

# 4. Run healer loop or regenerate the static Morning Report
npm run heal
npm run report   # opens runs/morning-report.html in any browser
```

### Core Code Highlights

**Atomic superstep checkpointing (`src/page-workflow.mjs`):**
```js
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
```

**Anti-cheat verification gate (`src/verifier.mjs`):**
```js
export function checkDiffIntegrity(policy, diffFiles) {
  const violations = [];
  for (const file of diffFiles) {
    for (const pattern of policy.forbiddenDiffPatterns ?? []) {
      if (new RegExp(pattern).test(file.patch ?? "")) violations.push(`forbidden pattern ${pattern} in ${file.path}`);
    }
    if (isTestFile(file.path) && file.deleted && (file.added ?? 0) === 0) {
      violations.push(`deleted test file: ${file.path}`);
    }
  }
  return { ok: violations.length === 0, violations };
}
```

---

## Tool Disclosures & SonarQube Cloud

* **Built primarily with:** [Tirion](https://tirioncode.com/) CLI (`0.5.0.983`) using `qwen/qwen4-35b-a3b` via NVIDIA NIM.
* **Agent & durability runtime:** [Omega](https://github.com/future-agi/omega) (`@future-agi/omega-core`, `@future-agi/omega-sdk`, `@future-agi/omega-memory` `v1.5.0`).
* **Code quality gate:** [SonarQube Cloud](https://sonarcloud.io/project/overview?id=Yash-2003P_nightshift-guard) — **Quality Gate: `OK` · `0` Open Issues · Reliability `A` · Security `A` · Maintainability `A` · `0.0%` Duplication**. (5 real issues flagged on the initial push — `S2871`, `S7773`, `S4036` — were fixed by Tirion in commit `9e156cb`.)
* **Local OCR:** `indra-ocr 1.3.1` (ONNX Runtime CPU), `llama.cpp` GGUF adapters for Surya 2.5, Chitrapathak-2, and Chandra OCR 2.
* **Other tools used:** ChatGPT / Gemini for architecture research & docs drafting; all code authored and verified inside Tirion and tested with `node --test`.

## License

[Apache-2.0](LICENSE) — check individual upstream OCR model weights for their own licenses (Indra/Surya modified OpenRAIL-M, Chitrapathak-2 Krutrim Community License, Chandra 2 Datalab terms, Patram 1.5 Apache-2.0).
