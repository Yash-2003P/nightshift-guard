/**
 * Night-shift logging: one human-readable log plus one JSONL event stream, both secret-redacted.
 */
import { appendFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";

const SECRET_PATTERNS = [
  [/nvapi-[A-Za-z0-9_-]{8,}/g, "[REDACTED:nvapi]"],
  [/squ_[A-Za-z0-9_-]{8,}/g, "[REDACTED:squ]"],
  [/Bearer\s+[A-Za-z0-9._~+/=-]{8,}=*/g, "Bearer [REDACTED]"],
  [/sk-[A-Za-z0-9_-]{8,}/g, "[REDACTED:sk]"]
];

/** Replace any recognizable secret with a redaction marker. Never logs the secret itself. */
export function redact(text) {
  let out = String(text ?? "");
  for (const [pattern, replacement] of SECRET_PATTERNS) out = out.replace(pattern, replacement);
  return out;
}

export function createLogger({ runsDir = "runs", now = () => new Date().toISOString() } = {}) {
  mkdirSync(runsDir, { recursive: true });
  const logFile = join(runsDir, "night-shift.log");
  const eventsFile = join(runsDir, "events.jsonl");
  const write = (file, line) => appendFileSync(file, `${line}\n`, "utf8");
  return {
    logFile,
    eventsFile,
    info(message, fields = {}) {
      const at = now();
      write(logFile, `${at} INFO ${redact(message)}`);
      write(eventsFile, redact(JSON.stringify({ at, level: "info", message, fields })));
    },
    warn(message, fields = {}) {
      const at = now();
      write(logFile, `${at} WARN ${redact(message)}`);
      write(eventsFile, redact(JSON.stringify({ at, level: "warn", message, fields })));
    },
    error(message, fields = {}) {
      const at = now();
      write(logFile, `${at} ERROR ${redact(message)}`);
      write(eventsFile, redact(JSON.stringify({ at, level: "error", message, fields })));
    },
    event(kind, fields = {}) {
      write(eventsFile, redact(JSON.stringify({ at: now(), kind, ...fields })));
    }
  };
}

export default createLogger;
