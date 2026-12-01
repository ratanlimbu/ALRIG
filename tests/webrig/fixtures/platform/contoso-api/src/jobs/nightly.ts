import cron from "node-cron";

export function scheduleNightly() {
  cron.schedule("0 2 * * *", () => undefined);
}
