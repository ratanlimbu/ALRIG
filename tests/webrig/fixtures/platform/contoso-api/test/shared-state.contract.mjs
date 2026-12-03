// Contract test of the shared-state interface; S5.contract-tests runs it with commands.api.test.
import { readFileSync } from "node:fs";

const source = readFileSync(new URL("../src/shared-state/store.ts", import.meta.url), "utf8");
for (const name of ["get", "set"]) {
  if (!source.includes(`export async function ${name}(`)) {
    console.error(`The shared-state interface does not export ${name}; add it to src/shared-state/store.ts.`);
    process.exit(1);
  }
}
