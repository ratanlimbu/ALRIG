// An in-process cache; every key starts with the tenant it belongs to.
const entries = new Map<string, unknown>();

export function get(key: string): unknown {
  return entries.get(key);
}

export function set(key: string, value: unknown): void {
  entries.set(key, value);
}
