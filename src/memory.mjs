/**
 * Night-shift memory: persistent per-page heal attempt counts and failure-class quarantine.
 * The state is an atomic JSON document (write to a temp file, then rename). When `useOmegaMemory`
 * is set, records are mirrored into the @future-agi/omega-memory FileMemoryStore on a best
 * effort; any signature or write mismatch silently disables the mirror and the JSON state stays
 * the source of truth (fallback-safe).
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { FileMemoryStore } from "@future-agi/omega-memory";

function readJson(file, fallback) {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return fallback;
  }
}

function writeAtomic(file, value) {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, JSON.stringify(value, null, 2), "utf8");
  renameSync(tmp, file);
}

const emptyState = () => ({ pages: {}, quarantined: {} });

/**
 * Create the night-shift memory. `maxHealAttempts` bounds heal attempts per page (default 2, from
 * nightshift.policy.json). Returns the attempt/quarantine API plus `summary()` for the report.
 */
export function createNightshiftMemory({
  dir = "runs",
  stateFile,
  maxHealAttempts = 2,
  useOmegaMemory = false,
  now = () => new Date().toISOString()
} = {}) {
  const file = stateFile ?? join(dir, "nightshift-memory.json");
  let state = { ...emptyState(), ...readJson(file, emptyState()) };
  let mirror = null;
  if (useOmegaMemory) {
    try {
      mirror = new FileMemoryStore(join(dir, "omega-memory.json"));
    } catch {
      mirror = null;
    }
  }

  const persist = () => writeAtomic(file, state);
  const mirrorAttempt = (pageHash, record) => {
    if (!mirror) return;
    mirror
      .put({ scope: "global", content: JSON.stringify({ pageHash, ...record }), tags: ["nightshift", "attempt", pageHash], importance: 0.5 })
      .catch(() => {
        mirror = null; // signature mismatch or write failure: fall back to JSON-only, never lose state
      });
  };
  const pageEntry = (pageHash) => {
    state.pages[pageHash] ??= { attempts: 0, known: false, lastFailure: null, updatedAt: null };
    return state.pages[pageHash];
  };

  return {
    stateFile: file,
    attemptsFor: (pageHash) => state.pages[pageHash]?.attempts ?? 0,
    canAttempt: (pageHash, max = maxHealAttempts) => (state.pages[pageHash]?.attempts ?? 0) < max,
    recordAttempt(pageHash, failureClass = null) {
      const entry = pageEntry(pageHash);
      entry.attempts += 1;
      entry.lastFailure = failureClass;
      entry.updatedAt = now();
      persist();
      mirrorAttempt(pageHash, { attempts: entry.attempts, lastFailure: failureClass });
      return entry.attempts;
    },
    quarantine(pageHash, reason) {
      state.quarantined[pageHash] = { reason, at: now() };
      persist();
    },
    isQuarantined: (pageHash) => Boolean(state.quarantined[pageHash]),
    quarantined: () => Object.entries(state.quarantined).map(([pageHash, info]) => ({ pageHash, ...info })),
    markPage: (pageHash) => {
      pageEntry(pageHash).known = true;
      persist();
    },
    isKnownPage: (pageHash) => state.pages[pageHash]?.known === true,
    summary: () => ({
      pages: Object.keys(state.pages).length,
      attempts: Object.values(state.pages).reduce((total, entry) => total + entry.attempts, 0),
      quarantined: Object.keys(state.quarantined).length,
      omegaMemoryMirror: Boolean(mirror)
    })
  };
}
