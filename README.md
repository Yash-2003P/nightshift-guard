# NightShift Guard — Crash-Safe Indic & Multilingual OCR Dataset Factory

[![SonarCloud Quality Gate](https://sonarcloud.io/api/project_badges/measure?project=Yash-2003P_nightshift-guard&metric=alert_status)](https://sonarcloud.io/project/overview?id=Yash-2003P_nightshift-guard)
[![License: Apache-2.0](https://img.shields.io/badge/License-Apache_2.0-blue.svg)](LICENSE)

A **path-independent, CPU-only, crash-safe CLI harness** (with a static zero-server HTML Morning Report) built with **Tirion** (Sonar) and **Omega** (`@future-agi/omega-core`, `@future-agi/omega-sdk`, `@future-agi/omega-memory` `v1.5.0`), paired with thin Python CV/OCR compute workers (`scripts/*.py`).

---

## Why This Exists & Core Use Cases

Teams digitizing real **Devanagari (Hindi, Marathi, Nepali), mixed Hindi-English, and scanned books/documents** run into three recurring failures:

1. **Hallucination & matra destruction:** Aggressive binarization, tight line crops, and LM post-correction erase matras/nukta or silently rewrite dialect words and names.
2. **CPU crashes & OOMs:** Running multiple VLM servers concurrently crashes laptops, and a kill or power cut mid-batch wastes hours re-processing finished pages.
3. **Untrusted overnight edits:** Unsupervised self-healing agents can cheat by deleting tests, adding `.skip` / `NOSONAR`, weakening policy files, or leaking secrets.

**NightShift Guard** solves all three: it outputs verified **SFT, DPO, GRPO, and `hard_cases` datasets** split strictly by `pageHash`, survives **`SIGKILL` mid-step without repeating completed steps**, and only commits self-healing code patches after **Tirion + immutable policy + anti-cheat verification + SonarQube Cloud** pass.

---

## Architecture Diagram (5-Agent Omega System)

```mermaid
flowchart TB
    subgraph INPUT["1. Input, Doctor & Immutable Policy"]
        IMG["Page Images (--input DIR)<br/>hi, en, hi-en, mr, ne"]
        KAG["Kaggle T4 x2 JSONL<br/>(import-results --file)"]
        DOC["src/preflight.mjs (npm run doctor)<br/>Checks .venv, llama-server, GGUFs & keys"]
        POL["nightshift.policy.json + POLICIES.md + AGENTS.md"]
    end

    subgraph OMEGA["2. Omega Orchestration & Durability (JS ESM)"]
        Q["createWorkQueue (JSONL)<br/>+ Lockfile + SIGINT / SIGTERM"]
        PW["src/page-workflow.mjs (9-Step AgentWorkflowRunner)<br/>Atomic Checkpoint per pageHash"]
        MEM["src/memory.mjs (Attempts & Quarantine max 2)"]
    end

    subgraph PAGE["3. Per-Page Agentic OCR Pipeline"]
        INT["intake.mjs (SHA-256 + legacy-font audit)"]
        PRE["scripts/preprocess.py<br/>raw or sauvola + inkConservation + padded line crops"]
        A1["Agent 1: shift-lead (tools: none)<br/>Picks raw vs sauvola view"]
        ENG["engines.mjs (Sequential, 1 llama-server at a time)<br/>Indra 1.3.1 -> Surya 2.5 -> Chitrapathak-2 -> Chandra 2<br/>Optional Modal Patram 1.5 (scripts/modal_patram.py)"]
        REF["referee.mjs (Medoid + Consensus Entropy)<br/>skipped != abstained; hi-en aware"]
        A2["Agent 2: decision-router (tools: none)<br/>ACCEPT / SWITCH_VIEW / ESCALATE_CHANDRA /<br/>QUEUE_HARD_CASE / REJECT"]
        CLN["cleaner.mjs (Line-level drops; zero LM rewrite)"]
    end

    subgraph HEAL["4. Self-Healing Loop (src/heal-workflow.mjs)"]
        A3["Agent 3: referee-qa<br/>write_repair_brief confined via path.relative to briefs/"]
        A4["Agent 4: healer-fixer (Cookbook 52)<br/>SubagentSupervisor -> headless tirion<br/>Isolated branch nightshift/heal-* (inheritEnv: false)"]
        VF["verifier.mjs (Deterministic Gate)<br/>Protected paths + blast radius + no .skip or NOSONAR<br/>+ golden graphemeCer & layoutF1 + npm test + secrets"]
        GATE["decisionStep (routes strictly on verify_fix)"]
        A5["Agent 5: verifier-reporter (tools: none)<br/>Narrates verdict & Morning Report"]
    end

    subgraph OUT["5. Verified Artifacts"]
        DS["dataset/ (split by pageHash)<br/>page_level, line_level_sft, dpo, grpo_specs, hard_cases"]
        REP["runs/morning-report.md & .html (Static)"]
        SQ["GitHub main -> SonarQube Cloud<br/>Quality Gate: OK (0 Issues)"]
    end

    IMG --> Q --> PW
    KAG --> REF
    DOC --> A1 & A4
    POL --> A1 & A2 & A3 & VF
    PW --> INT --> PRE --> A1 --> ENG --> REF --> A2 --> CLN --> DS
    DS -->|"Rejects / Hard Cases"| A3 --> A4 --> VF --> GATE
    A3 & GATE <--> MEM
    GATE -->|"PASS -> commit_branch"| SQ
    GATE -->|"FAIL -> rollback_quarantine"| REP
    A5 --> REP
```

---

## Pull-the-Plug Crash Recovery Sequence

```mermaid
sequenceDiagram
    participant CLI as cli.mjs (demo-crash / shift)
    participant WF as AgentWorkflowRunner (9 steps)
    participant Disk as runs/checkpoints/pageHash.json
    participant Log as runs/effects.jsonl

    CLI->>WF: runOrResumePage(page)
    WF->>Log: intake (runs ONCE)
    WF->>Disk: atomic write (.tmp -> rename)
    WF->>Log: preprocess_probe (starts...)
    Note over CLI,WF: SIGKILL hits mid-step!
    CLI--xWF: kill -9 (process terminated)
    CLI->>WF: resumePageFromDisk(pageHash)
    WF->>Disk: load last saved checkpoint
    Note over WF: Skips completed intake step!
    WF->>Log: finishes remaining steps -> succeeded
    CLI->>CLI: Asserts intake steps == 1
```

---

## Folder Structure

```text
nightshift-guard/
├── .env.example                 # Template env vars (no secrets committed)
├── .gitignore                   # Blocks .env, .venv, models, state, dataset, __pycache__, .agents
├── .sonarcloud.properties       # SonarCloud Automatic Analysis (JS + Python 3.14)
├── AGENTS.md                    # 5-agent operating charter & invariants
├── POLICIES.md                  # Immutable Sleep Contract & protected-path firewall
├── LICENSE                      # Apache-2.0 License
├── nightshift.policy.json       # Policy limits, tolerances, 11 protected paths
├── package.json                 # Node 22 ESM scripts & @future-agi/omega-* v1.5.0 deps
├── golden/
│   └── sample-golden.json       # Frozen Devanagari/mixed reference items (CER + layoutF1)
├── scripts/
│   ├── indra_runner.py          # Indra OCR 1.2/1.3 wrapper (default, NOT tiny)
│   ├── preprocess.py            # OpenCV Sauvola, inkConservation & padded PNG line crops
│   ├── modal_ocr.py             # Modal vllm serve OpenAI-compatible remote OCR endpoint
│   ├── modal_patram.py          # Modal L40S endpoint for Patram 1.5 (abstained referee)
│   ├── kaggle_batch_ocr.py      # Kaggle T4 x2 resumable batch worker (JSONL output)
│   └── hang-probe-child.mjs     # Child fixture for SIGKILL Pull-the-Plug proof
├── src/
│   ├── agents.mjs               # 5-agent specs, NIM priority/fallback chain, path-safe brief tool
│   ├── cleaner.mjs              # Line-level drop rules (hi-en aware, never rewrites words)
│   ├── cli.mjs                  # shift, run-batch, heal, report, doctor, import-results, demo-crash
│   ├── dataset.mjs              # Deterministic SHA-256 split by pageHash (SFT, DPO, GRPO)
│   ├── devanagari.mjs           # Intl.Segmenter graphemes, CER, layoutF1, matra/halant checks
│   ├── engines.mjs              # Sequential withLlamaServer + local/Modal + Patram + async Indra
│   ├── heal-workflow.mjs        # Checkpointed heal graph (qa -> healer -> verify -> gate)
│   ├── intake.mjs               # SHA-256 hashing, dedup, legacy-font audit, matra padding
│   ├── logger.mjs               # Dual logger (night-shift.log + events.jsonl) with redaction
│   ├── memory.mjs               # Persistent attempt counter & quarantine (< 2)
│   ├── page-workflow.mjs        # 9-step checkpointed OCR graph keyed by pageHash
│   ├── preflight.mjs            # Deterministic doctor preflight checking env, binaries & models
│   ├── referee.mjs              # Medoid + Consensus Entropy + skipped != abstained
│   ├── report.mjs               # Honest static runs/morning-report.{md,html}
│   ├── tirion-healer.mjs        # Cookbook 52 SubagentSupervisor invoking headless tirion
│   └── verifier.mjs             # Anti-cheat diff guard, normalized paths, CER/layoutF1, secrets
├── test/
│   └── nightshift.test.mjs      # Keyless node:test suite
└── runs/                        # Logs, events & generated Morning Reports
```

---

## 5-Agent RBAC & Policy Matrix

| Agent | Omega Primitive | Allowed Tools / Scope | Hard Enforcement |
|---|---|---|---|
| **`shift-lead`** | `agentStep` | `[]` *(read-only)* | Invalid JSON safely falls back to `view: "raw"` |
| **`decision-router`** | `agentStep` | `[]` *(read-only)* | Strict JSON (`ACCEPT`, `SWITCH_VIEW`, `ESCALATE_CHANDRA`, `QUEUE_HARD_CASE`, `REJECT`), fallback to Referee |
| **`referee-qa`** | `agentStep` | `write_repair_brief` *(only `briefs/`)* | Sanitized IDs + `path.relative` guard blocks `../` & prefix escapes; respects `attempts < 2` |
| **`healer-fixer`** | `SubagentSupervisor` + `LocalSandbox` | Headless `tirion --prompt -` on `nightshift/heal-*` | `inheritEnv: false`, `--in-process`, `--timeout 180`, `--max-model-requests 12`, exit-`75` retry cap `2` |
| **`verifier-reporter`** | `agentStep` + `verifier.mjs` | Deterministic checks only | Blocks 11 protected paths, `..`, `>4` files, `>180` lines, `.skip(`/`.only(`/ `NOSONAR`/ `eslint-disable`, deleted tests, regressed `graphemeCer`/`layoutF1`, secrets |

### Model Lineup (100% Path-Independent)

* **Local CPU OCR Pool (0 API credits, sequential):** `indra-ocr >= 1.3.1` (~114 MB ONNX CPU) → `datalab-to/surya-ocr-2.5-gguf` (`Q8_0` + `mmproj`, `--special --jinja`) → IndicOCR `IndicBlockOCR` (`Q8_0`, Bodhan AI / AI4Bharat) → `mradermacher/Chitrapathak-2-GGUF` (`Q5_K_M`) → `prithivMLmods/chandra-ocr-2-GGUF` (`Q4_K_M`, hard cases only).
* **Remote Modal / Kaggle Workers:** `scripts/modal_patram.py` serves `bharatgenai/Patram1.5-7B` (`abstained` signal on Modal L40S); `ENGINE_BACKEND=modal` calls `scripts/modal_ocr.py` (`vllm serve`); `scripts/kaggle_batch_ocr.py` exports JSONL ingested via `npm run import-results -- --file <path>`.
* **Omega Agents & Tirion Coding Chain (NVIDIA NIM, keyless `EchoModelProvider` in tests):**
  `qwen/qwen4-35b-a3b` → `nvidia/nemotron-3.5-super-vl-120b-a12b` / `nvidia/nemotron-3.5-lightning-30b-a3b` → `minimaxai/minimax-m3.1-flash` → `moonshotai/kimi-k3.1-pro` → `poolside/laguna-xs-2.1` / `nvidia/nemotron-3-nano-omni-30b-a3b-reasoning`.

---

## Quick Start & Commands

```bash
# 1. Install Node dependencies (Node >= 22.18) and run preflight diagnostics
npm install
cp .env.example .env   # Optional: set NVIDIA_NIM_API_KEY & local model paths
npm run doctor

# 2. Keyless tests, batch & Pull-the-Plug SIGKILL recovery proof
npm test
npm run batch
npm run demo:crash

# 3. Run on any image folder (Linux / WSL / macOS / Windows)
python3 -m venv .venv && .venv/bin/pip install "indra-ocr>=1.3.1" huggingface_hub
npm run batch -- --input /path/to/images --live --script-mode hi-en --limit 10
npm run shift -- --input /path/to/images --live --hours 7.5 --tick-minutes 20 --script-mode hi-en

# 4. Import pre-computed Kaggle T4 x2 OCR JSONL outputs
npm run import-results -- --file /path/to/engine_results.jsonl

# 5. Self-healing loop & static Morning Report
npm run heal
npm run report   # open runs/morning-report.html in any browser
```

## Tool Disclosures & SonarQube Cloud

* **Built with:** [Tirion](https://tirioncode.com/) CLI (`0.5.0.983`, `qwen/qwen4-35b-a3b` via NVIDIA NIM), [Omega](https://github.com/future-agi/omega) (`@future-agi/omega-*` `v1.5.0`), [SonarQube Cloud](https://sonarcloud.io/project/overview?id=Yash-2003P_nightshift-guard) (`Status: OK · 0 Open Issues · Ratings A/A/A · 0.0% Duplication`), `indra-ocr 1.3.1`, OpenCV, and `llama.cpp` GGUF adapters.
* **Other tools used:** ChatGPT / Gemini for research & documentation drafting; all code edits authored and verified inside Tirion and tested with `node --test`.

## License

[Apache-2.0](LICENSE) — check upstream OCR model cards for individual weight licenses.

Built with IndicOCR from Bodhan AI / AI4Bharat.
