# WEBRIG profile reference

The profile is `.claude/webrig.json`, one strict JSON file (no comments, no trailing commas, a
UTF-8 BOM is tolerated). This page lists every key of schema version 1, one line each. The
binding definition is [DESIGN.md section 9.1](DESIGN.md#91-schema-v1); where the two differ, the design wins.

The **Source** column says where a value comes from in v0.1:

- **detected**: `/webrig:scan` proposes it from the files and shows the evidence; you confirm it.
- **asked**: only a person knows it, so `/webrig:scan` asks. It stays `null` or empty until you answer.
- **defaulted**: an absent key takes the default shown; nothing is written for it.
- **set by hand**: `/webrig:scan` neither proposes nor asks for it; you write it in the profile when you need it.

A missing key never stops WEBRIG. The check that needs it reports `UNVERIFIED` and the profile
tells you the value it recommends ([section 9.3](DESIGN.md#93-detection-order-webrigscan-existing-projects)).
Examples use the fictional workspace Contoso: a web repo `web`, an API repo `api` and a Business
Central app repo `bc-app`.

## Workspace

| Key | Source | Default | Meaning |
|---|---|---|---|
| `schemaVersion` | detected | `1` | Profile format. A newer value than WEBRIG knows stops the run; a missing or non-integer value is reported as `profile.stale` and read as `1`. |
| `shape` | detected | none | The architecture: `spa-direct`, `spa-api`, `integration`, `platform` and so on ([section 5.2](DESIGN.md#52-shapes)). You confirm it. |
| `level` | detected | none | How much ceremony: `app`, `product` or `platform` ([section 8](DESIGN.md#8-levels)). The highest matching level is proposed. |
| `workspaceRoot` | detected | `"."` | Folder that repo paths and `secrets.files` resolve against, for example `".."`. |
| `repos` | detected | none | Each repo: `id` (by role, such as `web`), `path`, `tiers`, optional `tierPaths` and `readOnly`. |
| `planned` | asked | `[]` | Globs for target-state paths that do not exist yet, such as `api:src/licence/**`. Checks that depend on them report `UNVERIFIED (planned)`. |
| `stack` | detected | none | `stack.spa` (`framework`, `version`, `bundler`, `data`, `router`) and `stack.api` (`runtime`, `framework`, `version`). |

## Architecture and rules

| Key | Source | Default | Meaning |
|---|---|---|---|
| `architecture.sources` | detected | `[]` | Documents and ADR files, each `{ path, describes }`; `describes` is `target` or `today` and you confirm it. |
| `architecture.adrDir` | detected | `null` | Folder of ADR files, such as `api:docs/adr`. A new ADR is written only on your yes. |
| `architecture.registers` | detected | `{}` | Id patterns for `decisions`, `risks`, `provisional` and `phaseItems`, such as `"^D\\d+$"`. |
| `invariants` | asked | `[]` | Rules code can break silently, each with `id`, `source` and `kind` ([section 5.5](DESIGN.md#55-invariants)). The keys per kind are below. |
| `forbidden` | asked | `[]` | `{ id, rule, pattern, in }`: a JavaScript regular expression banned in tiers or `repoId:path` globs. |
| `accepted` | asked | `[]` | `{ fingerprint, check, reason, source }`. Only a person adds entries; `source` is a risk id or a name. |
| `hotspots` | asked | `[]` | `{ path, signoff }`: files that always need care, with or without a named sign-off. |
| `signoff` | asked | none | `owners` (`name`, `gitEmail`), `scope` (default `["S6","S4.binding","S4.outbound","hotspots"]`), `separateFromImplementer`, `requireSignedCommit`. |
| `authority` | asked | `[]` | Files that outrank the code when they disagree, such as `api:Architecture.md`. |
| `specs.dir` | asked | `null` | Where specs, plans and review records are written, such as `api:docs/specs`. |

Keys per invariant kind (all paths are `repoId:path` globs):

| Kind | Keys |
|---|---|
| `import-ban` | `module`, `allowedIn` |
| `call-ban` | `client`, `bannedIn` |
| `pattern-ban` | `pattern`, `in`, optional `exceptIn` |
| `call-budget` | `plane`, `perRequest`, `command` (or `null` for review) |
| `review` | `rule` |
| `command` | `repo`, `command` |

Contoso example: `{ "id": "no-bc-from-browser", "source": "D4", "kind": "pattern-ban", "pattern": "api\\.businesscentral\\.dynamics\\.com", "in": ["spa"] }`.

## Contract, Business Central and errors

| Key | Source | Default | Meaning |
|---|---|---|---|
| `contract.path` | detected | `null` | Folder of the shared contract, such as `web:src/contract`. |
| `contract.style` | detected | `null` | `openapi`, `route-calls` or `route-table`; anything else makes the route parts `UNVERIFIED`. |
| `contract.routeFunction`, `routesExport`, `sharedBy`, `handlersPath`, `responseValidation`, `compatibilityWindow` | asked | `null` | Details of how routes are declared and shared; `handlersPath` is a list of globs where handlers live. |
| `contract.basePath` | set by hand | `null` | Prefix removed from handler paths before they are matched to routes, such as `/api`. `/webrig:scan` does not propose it; with `null`, the path of the OpenAPI `servers[0].url` is used. |
| `bc.apps` | asked | `[]` | Each `{ repo, role, apiGroups, surface, minSupported, capabilityProbe }`; `role` is `data-plane`, `control-plane`, `partner` or `bc-standard`. |
| `bc.clientPath`, `bc.rowTypesPath` | asked | `null` | The module that calls Business Central, and the typed rows drift is compared against. |
| `bc.retryOwner`, `bc.bulkhead`, `bc.apiVersions` | asked | `null`, `null`, `["v2.0"]` | `retryOwner` is `client`, `caller` or `queue`. |
| `partners` | detected | `[]` | Non-Business Central systems the product calls, each `{ id, name, surface }`. |
| `errors.mapPath`, `codesPath`, `renderPath`, `defaultCode`, `wordingRules` | asked | `null` | Where the error map, codes and user-facing wording live. |
| `errors.codesExport` | asked | `null` | Name of the export under `errors.codesPath` that holds the API error codes, such as `ErrorCodes`; with `null`, the render check is `UNVERIFIED`. |
| `errors.alCodeSource`, `alCodePattern`, `alCodesFrom` | asked | `null` | How AL error codes reach the API (`odata-error.code` or `message-prefix`) and where to read them. |

## Identity, state and switches

| Key | Source | Default | Meaning |
|---|---|---|---|
| `identity.*` | asked | `null` | `spaLibrary`, `apiValidation`, `tenancy`, `isolationKey`, `isolationIdentifiers`, `keyedCalls`, `placementPath`, `bindingPath`, `binding`, `outbound`, `bcAppRegistration`, `credentialSource`, `configKeys`. Names only, never values. |
| `sharedState` | asked | `null` | `interface`, `backends`, `contractTests`, `leaderLock`, `deltaSync`. |
| `entitlement` | asked | `null` | `authority`, `apiCheck`, `token`, `signer`, `codePaths` for licensing code. |
| `switches` | asked | `[]` | Feature switches: `{ name, values, default, temporary }`. |
| `readiness` | asked | `null` | `{ repo, route }` of the health route, such as `api` and `/health/ready`. |
| `legacy` | asked | `[]` | Old surfaces: `{ id, paths, status, replacedBy, risk }`. |
| `observability` | asked | `null` | `correlationHeader` and `personalDataFields`, such as `["email","name","phone"]`. |

## Environment, commands and tests

| Key | Source | Default | Meaning |
|---|---|---|---|
| `infra.settingsSource` | detected | `null` | Where setting names live: `env-example`, `snapshot` or another source. |
| `infra.snapshot`, `infra.deploy` | asked | `null` | A committed list of setting names, and how the product deploys (`zip`, `container`, `iac`). |
| `secrets.files` | detected | `[]` | Globs added to the shipped secret-file defaults ([section 4](DESIGN.md#4-adopt-in-place-contract)), such as `deploy/*.PublishSettings`. |
| `commands` | detected | none | Per repo id: `typecheck`, `lint`, `test`, `check`, `verify`, `build`, `audit`. Each command is confirmed. |
| `projectChecks` | asked | `[]` | `{ path, command, proves }`: a project check that proves part of a WEBRIG check. The project's proof wins. |
| `tests.simulator`, `tests.e2e`, `tests.load` | asked | `null` | `{ repo, command }`, or `null`. |

## Runner, policy and handoff

| Key | Source | Default | Meaning |
|---|---|---|---|
| `ci` | defaulted | `{ "format": "sarif", "failOn": "new", "failOnUnverified": false }` | CI output format and what fails the run ([section 17](DESIGN.md#17-ci-mode-and-the-static-runner)). `failOn` is `new` or `any`. |
| `policy` | defaulted | `{ "requireTests": "checks", "quickMaxFiles": 3, "maxParallelReviewers": 4, "maxLenses": 8, "maxSlices": 6, "maxReviewRounds": 2 }` | Limits for later stages; `requireTests` is `checks`, `changed` or `none`. |
| `alrig` | defaulted | `null` | `installed` and `handoff`: whether ALRIG is installed and whether AL requests are written to `specs.dir`. |

In a diff run, `invariants`, `forbidden`, `accepted`, `ci`, `secrets`, `repos` and `workspaceRoot`
come from the base profile, so a change cannot loosen the rules it is judged by or narrow their
scope; editing them is itself a `profile.changed` failure. `--repo` and `--ref` still choose where
a repo is checked out. The profile must sit in the top folder of its git repository.
