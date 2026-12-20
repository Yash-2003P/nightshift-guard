# AGENTS.md — NightShift Guard Operating Charter

NightShift Guard is a 5-agent, crash-safe, **path-independent** Indic & multilingual OCR dataset factory built on **Omega** (orchestration/durability) and **Tirion** (code building & headless self-healing), with Python CV/OCR workers.

## The 5 Agents (Least-Privilege RBAC)
1. **shift-lead** (`tools: []`) — Read-only batch planner. Selects initial view (`raw` vs `sauvola`) and flags `legacy_font_suspect`.
2. **decision-router** (`tools: []`) — Reads Referee metrics and outputs strict JSON routing action: `ACCEPT | SWITCH_VIEW | ESCALATE_CHANDRA | QUEUE_HARD_CASE | REJECT`.
3. **referee-qa** (`tools: ["write_repair_brief"]`) — Clusters failures (`matra_clip`, `binarization_loss`, `repetition`, `layout_mismatch`, `abstained`, `legacy_font`). Writes JSON briefs ONLY under `briefs/`.
4. **healer-fixer** (Omega Cookbook 52 `SubagentSupervisor` -> headless `tirion`) — Works strictly on isolated branch `nightshift/heal-*` inside `LocalSandbox({ inheritEnv: false })`.
5. **verifier-reporter** (`tools: []` + deterministic `src/verifier.mjs`) — Never self-grades or overrides a failed verdict. Enforces immutable policy, anti-cheat diff checks, golden `graphemeCer` & `layoutF1`, tests, secret scan, and emits honest Morning Reports.

## Invariants
- 100% path-independent: NEVER hardcode user home paths or OS-specific image folders in code; use `--input DIR`, env vars, `path.resolve`, `os.homedir()`, and POSIX-relative `imageRef` paths in datasets.
- Never binarize VLMs by default (`raw` first; `sauvola` only on switch/probe with ink conservation >= 0.995).
- Never rewrite Devanagari/Rajasthani words with an LLM.
- Never run two local `llama-server` instances concurrently on CPU.
- Unconfigured engines return `{ skipped: true }` — NEVER `{ abstained: true }`.
- Never commit `.env`, API keys, weights, or datasets.
- Never weaken `nightshift.policy.json`, `src/verifier.mjs`, `src/agents.mjs`, `src/heal-workflow.mjs`, `POLICIES.md`, `AGENTS.md`, or tests.
