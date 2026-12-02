// Redacted gitleaks wrapper. Reads only RuleID, StartLine and File from the report. Node 22+.
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, isAbsolute } from "node:path";
import { fileURLToPath } from "node:url";
import { toPosix } from "./lib/glob.mjs";
import { listRepoFiles } from "./lib/files.mjs";
import { pathKey } from "./lib/profile.mjs";

const CONFIG = fileURLToPath(new URL("../config/gitleaks-web.toml", import.meta.url));
const VERSION_TIMEOUT_MS = 20 * 1000;

/** The repository's own .gitleaks.toml when it has one at its root (the project wins), else the shipped one. */
function configFor(root) {
  const own = join(root, ".gitleaks.toml");
  return existsSync(own) ? own : CONFIG;
}

const unverified = (repo, reason) =>
  ({ id: "secrets.scan", status: "UNVERIFIED", reason, repo, file: null, line: null, evidence: null });
const failed = (repo) =>
  unverified(repo.id, `gitleaks failed on repo ${repo.id}, so the secret scan did not run there; run gitleaks dir ${repo.root} to see the error.`);

const real = (p) => { try { return realpathSync(p); } catch { return p; } };

function relFile(root, file) {
  const raw = String(file ?? "");
  const base = real(root);
  const abs = isAbsolute(raw) ? real(raw) : null;
  let f;
  if (abs !== null) f = relative(base, abs);
  else {
    f = toPosix(raw);
    const r = toPosix(root).replace(/\/+$/, "") + "/";
    if (f.startsWith(r)) f = f.slice(r.length);
  }
  f = toPosix(f);
  if (isAbsolute(f) || /^[A-Za-z]:/.test(f) || f.split("/").includes("..")) {
    f = toPosix(abs ?? raw).replace(/^[A-Za-z]:/, "").split("/").filter((s) => s && s !== "..").join("/");
  }
  return f.replace(/^\.\//, "");
}

/**
 * @param {import("./lib/profile.mjs").Workspace} ws
 * @param {{ gitleaks?: string[], versionTimeoutMs?: number }} [opts] test hooks: command and leading
 *   args replacing `gitleaks`, and the time the version probe may take
 * @returns {import("./lib/profile.mjs").Result[]}
 */
export function runSecretScan(ws, opts = {}) {
  const [cmd, ...lead] = opts.gitleaks ?? ["gitleaks"];
  const versionTimeoutMs = opts.versionTimeoutMs ?? VERSION_TIMEOUT_MS;
  const probe = spawnSync(cmd, [...lead, "version"], { encoding: "utf8", timeout: versionTimeoutMs });
  if (probe.error?.code === "ENOENT") {
    return [unverified(null, "gitleaks is not installed, so the secret scan did not run.")];
  }
  if (probe.error?.code === "ETIMEDOUT") {
    return [unverified(null, `gitleaks did not answer its version check within ${versionTimeoutMs / 1000} seconds, so the secret scan did not run; check the gitleaks installation.`)];
  }
  if (probe.error || probe.status !== 0) {
    return [unverified(null, "gitleaks did not run correctly, so the secret scan did not run; check the gitleaks installation.")];
  }
  const results = [];
  for (const repo of ws.repos) {
    if (!repo.exists) continue;
    const dir = mkdtempSync(join(tmpdir(), "webrig-gl-"));
    try {
      const report = join(dir, "report.json");
      const r = spawnSync(cmd, [...lead, "dir", repo.root, "--config", configFor(repo.root), "--redact", "--no-banner",
        "--report-format", "json", "--report-path", report], { encoding: "utf8", timeout: 5 * 60 * 1000, maxBuffer: 16 * 1024 * 1024 });
      if (r.error || (r.status !== 0 && r.status !== 1)) {
        results.push(failed(repo));
        continue;
      }
      let findings = null;
      try { findings = JSON.parse(readFileSync(report, "utf8")); } catch { findings = null; }
      if (r.status === 0) {
        if (!Array.isArray(findings)) findings = [];
      } else if (!Array.isArray(findings) || findings.length === 0) {
        results.push(failed(repo));
        continue;
      }
      // gitleaks scans the directory, git-ignored files included; report only the repository's
      // files (tracked, and untracked but not ignored), so a local .env or a build output is not a finding.
      const listed = findings.length ? new Set(listRepoFiles(repo.root).map(pathKey)) : null;
      for (const f of findings) {
        const file = relFile(repo.root, f?.File);
        if (!listed.has(pathKey(file))) continue;
        const rule = f?.RuleID ? String(f.RuleID) : "unknown-rule";
        results.push({ id: "secrets.scan", status: "FAIL",
          reason: `Possible secret (${rule}) in ${file}; remove it and rotate the value.`,
          repo: repo.id, file, line: Number(f?.StartLine) || null, evidence: rule });
      }
    } catch {
      results.push(failed(repo));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
  return results;
}
