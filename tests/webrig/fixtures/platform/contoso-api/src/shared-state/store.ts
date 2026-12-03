import { createClient } from "redis";

// The shared-state interface: the only module that talks to Redis.
const client = createClient();

export async function get(key: string): Promise<string | null> {
  return client.get(key);
}

export async function set(key: string, value: string): Promise<void> {
  await client.set(key, value);
}
