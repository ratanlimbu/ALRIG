// Part-id registry: the 49 ids of DESIGN.md section 6.3, in table order. Lint check 9 compares them.
export const PART_IDS = [
  "S1.handlers", "S1.schemas", "S1.legacy", "S1.breaking", "S1.expand-contract",
  "S2.drift", "S2.types", "S2.odata-read", "S2.odata-write", "S2.throttling",
  "S2.budget", "S2.skew", "S2.reprobe", "S2.partner", "S2.api-version",
  "S3.code-drift", "S3.message-text", "S3.render", "S3.refusals",
  "S4.spa", "S4.api-token", "S4.outbound", "S4.isolation", "S4.binding",
  "S5.interface", "S5.contract-tests", "S5.atomic", "S5.idempotency", "S5.leader",
  "S5.queues", "S5.delta-sync", "S5.webhooks", "S5.fail-closed", "S5.revocation",
  "S6.authority", "S6.token", "S6.keys", "S6.states",
  "S7.declared", "S7.values-tested", "S7.readiness", "S7.removal", "S7.provisional",
  "S8.defined", "S8.secret-refs", "S8.instances",
  "S9.correlation", "S9.personal-data", "S9.retention",
];

const FIXED = new Set([
  "secrets.scan", "profile.missing-key", "profile.stale", "profile.changed",
  "runner.no-base", "runner.no-typescript",
]);
const PARTS = new Set(PART_IDS);

/** @param {string} id */
export function isResultId(id) {
  return typeof id === "string"
    && (PARTS.has(id) || FIXED.has(id) || /^(invariant|forbidden)\.[A-Za-z0-9_.-]+$/.test(id));
}
