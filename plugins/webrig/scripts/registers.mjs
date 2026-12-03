#!/usr/bin/env node
// Prints the architecture registers the profile points at (design section 5.4).
// Usage: node registers.mjs --profile <path>. Node 22+, no dependencies.
import { parseArgs } from "node:util";
import { resolve } from "node:path";
import { loadProfile, openWorkspace } from "./lib/profile.mjs";
import { scanState } from "./lib/scan-state.mjs";
import { extractRegisters } from "./lib/registers.mjs";

const { values } = parseArgs({ options: { profile: { type: "string" } }, strict: false });
if (typeof values.profile !== "string") {
  process.stderr.write("No profile was given; pass --profile <path>.\n");
  process.exitCode = 2;
} else {
  const profilePath = resolve(values.profile);
  const { profile, error } = loadProfile(profilePath);
  if (error) {
    process.stderr.write(`${error}\n`);
    process.exitCode = 2;
  } else {
    const ws = openWorkspace(profilePath, profile);
    process.stdout.write(JSON.stringify(extractRegisters(ws, scanState(ws)), null, 2) + "\n");
  }
}
