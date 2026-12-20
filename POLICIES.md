# POLICIES.md — Sleep Contract & Anti-Reward-Hacking Firewall

## Protected Paths (Healer May NEVER Modify)
- `nightshift.policy.json`, `POLICIES.md`, `AGENTS.md`, `.sonarcloud.properties`
- `src/verifier.mjs`, `src/agents.mjs`, `src/heal-workflow.mjs`
- `.github/`, `LICENSE`, `.env`, `.env.*`, `package-lock.json`
- `test/` (no deletions, no `.skip(`, no `.only(`, no `NOSONAR`, no `eslint-disable`)

## Limits & Gate Rules
- Max files per heal branch: `4` | Max changed lines: `180` | Max heal attempts: `2` (then quarantine to `Needs You`)
- Max `tirion` retries on exit `75`: `2` | Default `scriptMode`: `hi-en` (`hi`, `en`, `hi-en`, `mr`, `ne`)
- Commit to branch **only** if blast radius + diff integrity + golden `graphemeCer` & `layoutF1` + `npm test` + secret scan ALL pass.
