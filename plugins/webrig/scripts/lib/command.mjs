// Runs a project command in a repo and words its failure. Node 22+, no dependencies.
import { spawnSync } from "node:child_process";
import { redact } from "./secrets.mjs";

const COMMAND_TIMEOUT_MINUTES = 10;
const COMMAND_TIMEOUT_MS = COMMAND_TIMEOUT_MINUTES * 60 * 1000;
const MAX_REASON = 200;
const clip = (s, n) => (s.length > n ? s.slice(0, n - 1) + "…" : s);

function lastLine(text) {
  const lines = String(text ?? "").split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  return lines.length ? lines[lines.length - 1] : "";
}

/**
 * FAIL reason from a spawnSync result: the last non-empty stderr line (else stdout), redacted and
 * clipped; a timeout says so first.
 */
export function commandFailureReason(r) {
  const out = lastLine(r.stderr) || lastLine(r.stdout);
  let reason;
  if (r.error?.code === "ETIMEDOUT") {
    reason = `The command timed out after ${COMMAND_TIMEOUT_MINUTES} minutes${out ? `: ${out}` : "."}`;
  } else if (out) {
    reason = out;
  } else {
    reason = r.error ? `The command could not run (${r.error.code ?? r.error.message}).` : `The command exits ${r.status ?? r.signal}.`;
  }
  return clip(redact(reason), MAX_REASON);
}

/** Runs commandLine in the repo's root: { ok, reason }; reason is "" when ok. */
export function runProjectCommand(repo, commandLine) {
  const r = spawnSync(commandLine, { cwd: repo.root, shell: true, timeout: COMMAND_TIMEOUT_MS, encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024, windowsHide: true });
  if (!r.error && r.status === 0) return { ok: true, reason: "" };
  return { ok: false, reason: commandFailureReason(r) };
}
