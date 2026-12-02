# Changelog

Versions follow the `version` field in `plugins/alrig/.claude-plugin/plugin.json`. Claude Code
offers an update only when that field changes, so every release bumps it.

## webrig: Unreleased — v0.2a

The static parts of S1, S3, S4 and S5 and the register extractor. They run in the static runner,
in CI, with no Claude and no tokens. The plugin version stays 0.1.0 until v0.2 is complete.

- **Static check parts**:
  - S1: `S1.handlers` (contract routes against Express-style handlers through mounted routers),
    and the diff-only `S1.legacy`, `S1.breaking` and `S1.expand-contract`;
  - S3: `S3.message-text` and `S3.render`;
  - S4: `S4.isolation`, `S4.spa` and `S4.binding`;
  - S5: `S5.interface` and `S5.contract-tests`.
- **Register extractor** (`lib/registers.mjs`) and its CLI (`scripts/registers.mjs --profile
  <path>`): ids, titles and status from Markdown and HTML architecture sources and ADR folders.
  Detection uses it too.
- **`skipped`** in JSON and SARIF output: parts the shape excludes, parts whose tier the shape does not
  list (for a custom shape, a tier no repo profiles), and parts not built yet (only when `--checks`
  names their check), each with its reason. They are not results; a listed tier that no repo holds gives `UNVERIFIED (tier missing)`.
- **Profile keys** `contract.basePath` and `errors.codesExport`.
- **Source shapes backed by TypeScript**: the checks read the project's own TypeScript compiler
  when its `node_modules` has one; without it, a dependency-free token recogniser gives the same
  shapes, except in a few listed cases. OpenAPI YAML is read by a restricted reader, and a construct it refuses is `UNVERIFIED`.
- **v0.1 carry-overs**: a `call-ban` with an empty `bannedIn` is `UNVERIFIED` instead of
  disappearing; the write guard applies `secrets.files` even when `repos` is malformed; a guard
  notice is attached to a block from the same call, and each guard keeps its own notice key;
  several reasons are one sentence each, with no doubled period; on Windows the read guard also
  judges a Grep root in its Windows form; a `spa-direct` fixture.
- The `platform` and `spa-api` fixtures run every built part end to end; the `web-review` skill
  reports `skipped`.
- Known deviation, unchanged: a lockfile change between base and head does not yet turn
  dependency-dependent findings UNVERIFIED (DESIGN.md section 17).

## webrig 0.1.0 — unreleased

A second plugin, `webrig`, in this marketplace: profile, guards and static checks for the web, API
and integration tiers of a Business Central-backed product. Versioned separately from `alrig`.

- Plugin scaffold, structural lint (`tests/webrig/lint.mjs`) and a test harness
  (`tests/webrig/helpers.mjs`), with a CI job on Linux, Windows and macOS.
- The design moved to `docs/webrig/DESIGN.md`.
- **Guards**: a read guard keeps secret files out of `Read`, `Grep` and shell commands (best effort
  for shell); in a profiled workspace a write guard blocks edits that add secrets, forbidden
  patterns or the direct form of an invariant, and says once, without blocking, when the profile
  has a problem. Both are Node scripts with no dependency; the write hook needs Claude Code 2.1.295.
- **Static runner** (`scripts/static-runner.mjs`) for CI and `/webrig:check`: profile freshness, the
  invariant scanner and the secret scan, in `diff` or `audit` mode, as JSON or SARIF, with exit
  codes 0, 1 and 2. A diff is judged by the base profile's rules.
- **Detection** (`scripts/detect.mjs`): proposes repos, tiers, shape, level, stack, architecture
  sources, contract, commands and secret files, with the evidence for each.
- **`/webrig:scan`**, **`/webrig:check`** and **`/webrig:audit`**, with the `web-profile` and
  `web-review` skills.
- **Profile reference** (`docs/webrig/PROFILE.md`) and a WEBRIG section in the README with the
  guarantees, their limits and a CI step for GitHub Actions and Azure DevOps.
- Not in 0.1.0: the judged parts, the S1 to S9 lenses, `review`, `new` and agents (v0.2).
- Known deviation: a lockfile change between base and head does not yet turn dependency-dependent
  findings UNVERIFIED (DESIGN.md section 17); findings are computed as usual.
- The lint's line budget no longer counts a final newline as an extra line.
- Release: create tag `webrig-v0.1.0`.

## 0.4.0

Code scanning, ruleset enforcement and credential handling.

- **`/alrig:al-scan`** compiles each app with every analyzer the project declares (CodeCop,
  AppSourceCop, UICop, PerTenantExtensionCop, and third-party ones such as LinterCop or ALCops
  by path) under its ruleset, and reports every diagnostic grouped by rule. It resolves the
  ruleset's include chain and blocks on a rule lowered below `security.rulesetBaseline`, an
  include that does not resolve, a `generalAction` that silences, or a blanket `#pragma`.
- **`/alrig:secret-scan`** runs gitleaks over the working tree and history with redacted output
  (the repository's `.gitleaks.toml` wins over the shipped AL rules), triages each finding, and
  says where the secret belongs. Without gitleaks a built-in scan runs and says it is weaker.
- **`/alrig:release-check`**: version bump and identity against the last release, ID ranges and
  duplicates, XLIFF completeness, and secret handling (`SecretText`, `[NonDebuggable]`,
  `IsolatedStorage.SetEncrypted`, no secrets in table fields or `app.json`), plus both scans.
- **Write guard**: a `PreToolUse` hook blocks a credential literal or a non-allowlisted endpoint
  from being written into an `.al` file. Non-AL writes exit before PowerShell starts; the guard
  fails open.
- **Profile schema 3** adds `security`: `urlAllowlist`, `rulesetBaseline`, `reportsDir`. A
  rescan proposes them and asks.
- `tests/lint.mjs` checks that every script the hook and skills name exists, and applies the
  no-customer-content rule to scripts and configuration too.
- `tests/lint.mjs` also checks that the write guard's secret rules and the shipped
  `gitleaks-al.toml` agree, so neither can gain a rule the other lacks.
- **`tests/scripts.test.ps1`** executes the hook and every script against known inputs, and
  CI runs it on Linux with PowerShell 7 and gitleaks, and on Windows PowerShell 5.1 without.
- CI pins the Claude Code CLI it validates with.

Fixes from the 0.3.0 review.

- **Verdicts:** `BLOCKED` now outranks `UNVERIFIED`, so a `forbidden` hit or unmet criterion is
  no longer hidden on a repository with no build. Every verdict carries a `NEXT` line.
- **Build loop:** at most five builds after the baseline (sooner on two identical results). A
  failing baseline build stops stage 2 with `BASELINE FAILED` before any edit. Warnings are
  matched by file, rule and message, without line numbers. Pre-existing working-tree changes
  are treated as baseline.
- **`/alrig:check`** compares warnings on the lines the diff touched when there is no stage 2
  baseline, instead of always returning `UNVERIFIED`.
- **`/alrig:go`:** triage runs inside the spec stage. LOW and MEDIUM no longer stop for a
  separate confirmation, and the design skill loads only on HIGH. `--quick` still checks for
  HIGH signals. A "no" at a gate revises and re-presents; "stop" prints how to resume.
  An empty repository stops with a pointer to `/alrig:new`. A malformed profile stops every
  stage with the parse error.
- **Spec:** a new `AUTHORITY` line names the project documents that override the baseline, and
  stages 2 and 3 apply it. A `null` or missing `specs.dir` falls back to an inline contract.
- **Tokens:** stage 2 and 3 rules moved to `references/` files, read only on the customisation
  tier — the product tier no longer loads them alongside the agents. Descriptions are cut to
  one line each.
- **Detection:** legacy `idRange`/`appId` keys, AL-Go `testFolders` and `"type": "AppSource
  App"`, a prefix per app, Azure DevOps pipelines outside the root, build scripts one directory
  down, a warning on `Run-AlPipeline`, the AL MCP server at local scope, and no plain `docs/`
  fallback for specs. A one-app build argument in a multi-app repo becomes `{app}` (the
  `multi-app-product` golden profile is corrected).
- **AL baseline:** runtime tags on partial records (6.0), `ErrorInfo` details and collectible
  errors (8.0) and `actionref` (10.0). New per-row error isolation: `Codeunit.Run`, its
  `Commit`, and `TryFunction` limits. `ModifyAll`/`DeleteAll` fall back to row-by-row when
  subscribers exist.
- README: what `/alrig:mcp` needs beforehand, and an accurate idle cost.

## 0.3.0

- `/alrig:go --quick`: one approval at the contract; implement and review then run back to
  back and report diff, build, warning delta and verdict together. The stop after
  implementation returns when the contract hits a hotspot or stage 2 is `BLOCKED`.
- Commands are granted the `mcp__al__` tools their stage uses, so the customisation tier can
  build through Microsoft's AL MCP server from the main context.
- `/alrig:check` runs in the main context on every tier.
- README opens with *Start here*, and installs in one step on Claude Code 2.1.275 or later.
- Display name ALRIG; repository renamed to `ratanlimbu/alrig` (GitHub redirects the old name).
- Tests: the `tiny-pte` and `multi-app-product` fixtures now ship the `.vscode/` files their
  golden profiles depend on; a root `.gitignore` rule had kept them out. CI runs `lint.mjs`
  and validates both manifests.

## 0.2.0

- Renamed from `bp-al` to `alrig`: commands `/alrig:*`, profile `.claude/alrig.json`. `scan`
  offers to move an existing `.claude/bp-al.json`.
- `/alrig:new` scaffolds an app in an empty repository; defers to AL-Go's own workflow in AL-Go
  repositories.
- Microsoft's AL MCP server as a build provider, set up by `/alrig:mcp`.
- Profile schema 2: per-app target, runtime, application, in-repo `dependsOn`, AL-Go project,
  `build.provider`, `ci`. Multi-app builds run upstream first.
- `[Cloud]`/`[OnPrem]` and runtime applicability for baseline rules.
- Themes: privacy, reports, copilot.

## 0.1.0

- First release as `bp-al`: `scan`, `spec`, `implement`, `review`, `check`, `go`, `appsource`
  and `mcp`, with the AL baseline themes. The optional `design` stage followed within 0.1.0.
