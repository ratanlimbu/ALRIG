// Redacted gitleaks wrapper. Reads only RuleID, StartLine and File from the report. Node 22+.
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, relative, isAbsolute } from "node:path";
import { fileURLToPath } from "node:url";
import { toPosix } from "./lib/glob.mjs";

const CONFIG = fileURLToPath(new URL("../config/gitleaks-web.toml", import.meta.url));

const unverified = (repo, reason) =>
  ({ id: "secrets.scan", status: "UNVERIFIED", reason, repo, file: null, line: null, evidence: null });

function relFile(root, file) {
  let f = String(file ?? "");
  if (isAbsolute(f)) f = relative(root, f);
  else {
    const r = toPosix(root).replace(/\/+$/, "") + "/";
    if (toPosix(f).startsWith(r)) f = toPosix(f).slice(r.length);
  }
  return toPosix(f).replace(/^\.\//, "");
}

/**
 * @param {import("./lib/profile.mjs").Workspace} ws
 * @returns {import("./lib/profile.mjs").Result[]}
 */
export function runSecretScan(ws) {
  const probe = spawnSync("gitleaks", ["version"], { encoding: "utf8", timeout: 20 * 1000 });
  if (probe.error || probe.status !== 0) {
    return [unverified(null, "gitleaks is not installed, so the secret scan did not run.")];
  }
  const results = [];
  for (const repo of ws.repos) {
    if (!repo.exists) continue;
    const dir = mkdtempSync(join(tmpdir(), "webrig-gl-"));
    try {
      const report = join(dir, "report.json");
      const r = spawnSync("gitleaks", ["dir", repo.root, "--config", CONFIG, "--redact", "--no-banner",
        "--report-format", "json", "--report-path", report], { encoding: "utf8", timeout: 5 * 60 * 1000, maxBuffer: 16 * 1024 * 1024 });
      if (r.error || (r.status !== 0 && r.status !== 1)) {
        results.push(unverified(repo.id, `gitleaks failed on repo ${repo.id}, so the secret scan did not run there.`));
        continue;
      }
      let findings = [];
      try { findings = JSON.parse(readFileSync(report, "utf8")); } catch { findings = []; }
      if (!Array.isArray(findings)) findings = [];
      for (const f of findings) {
        const file = relFile(resolve(repo.root), f.File);
        results.push({ id: "secrets.scan", status: "FAIL",
          reason: `Possible secret (${f.RuleID}) in ${file}. Remove it and rotate the value.`,
          repo: repo.id, file, line: Number(f.StartLine) || null, evidence: String(f.RuleID) });
      }
    } catch {
      results.push(unverified(repo.id, `gitleaks failed on repo ${repo.id}, so the secret scan did not run there.`));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
  return results;
}
