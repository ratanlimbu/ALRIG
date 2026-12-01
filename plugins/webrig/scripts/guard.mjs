// WEBRIG hook entry: node guard.mjs <read|write>, hook JSON on stdin.
// guard.mjs: no static imports (§23.9). Exit 2 blocks with the message on stderr; 0 allows.
// An allowed call may carry a notice for the user, printed as the hook's JSON systemMessage.
// On any internal error the inline check below decides: read mode exits 2 on a match, else 0;
// write mode exits 2 on a match, else 1 (blocked through onFailure).
const t0 = performance.now();
const mode = process.argv[2];
let raw = "";
let input = null;
// Must accept exactly the shipped default globs; lint check 9 compares with INLINE_SECRET_REGEXES.
const INLINE = [/^\.env(?!\.example$)/i, /\.(publishsettings|pfx|p12|pem|key)$/i,
                /^local\.settings\.json$/i, /^appsettings\..+\.json$/i, /^\.npmrc$/i];
const inlineName = (s) => typeof s === "string"
  ? s.split(/[\s"'`;|&<>()=:]+/).map((t) => t.split(/[\\/]/).pop()).find((b) => INLINE.some((r) => r.test(b)))
  : undefined;
const inlineHit = () => {
  // Unparseable stdin: check every name in the raw text.
  if (input === null || typeof input !== "object") return inlineName(raw) ?? null;
  const ti = input.tool_input ?? {};
  for (const v of [ti.file_path, ti.notebook_path, ti.path, ti.glob, ti.command]) {
    const name = inlineName(v);
    if (name) return name;
  }
  return null;
};
const blockedText = (name) => mode === "write"
  ? `This edit writes to ${name}, which is a secret file. Keep the value out of the repository and list the variable name in .env.example.`
  : `Reading ${name} is blocked because it is a secret file. Use .env.example for variable names.`;

function finish(code, message, notice) {
  if (message) process.stderr.write(message + "\n");
  // Shown to the user without blocking: the hook's JSON output, read on exit 0 only.
  if (code === 0 && notice) process.stdout.write(JSON.stringify({ systemMessage: notice }) + "\n");
  if (process.env.WEBRIG_GUARD_TIMING === "1") {
    process.stderr.write(`guard-ms=${(performance.now() - t0).toFixed(2)}\n`);
  }
  process.exitCode = code;
}

function failSafe() {
  let name = null;
  try { name = inlineHit(); } catch { name = null; }
  if (name) finish(2, blockedText(name));
  else finish(mode === "write" ? 1 : 0);
}

try {
  try {
    const { readFileSync } = await import("node:fs");
    raw = readFileSync(0, "utf8");
  } catch {
    raw = "";
  }
  input = JSON.parse(raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw);
  if (mode === "read") {
    const { decideRead } = await import("./guard-read.mjs");
    const d = decideRead(input);
    if (d && d.block) finish(2, d.message);
    else finish(0, null, d && d.notice);
  } else if (mode === "write") {
    const { decideWrite } = await import("./guard-write.mjs");
    const d = decideWrite(input);
    if (d && d.block) finish(2, d.message);
    else finish(0, null, d && d.notice);
  } else {
    throw new Error(`unknown mode ${mode}`);
  }
} catch {
  failSafe();
}
