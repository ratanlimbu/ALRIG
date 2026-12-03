import { createClient } from "redis";

// Clears expired sessions in Redis directly, not through the shared-state interface.
export async function clearExpiredSessions(): Promise<void> {
  const client = createClient();
  await client.connect();
  await client.del("sessions:expired");
  await client.quit();
}
