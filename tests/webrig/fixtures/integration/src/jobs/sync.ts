import { Queue, Worker } from "bullmq";
import { listCustomers } from "../bc";

const connection = { host: "localhost", port: 6379 };
const queue = new Queue("fabrikam-sync", { connection });

export function startSync() {
  new Worker("fabrikam-sync", async (job) => listCustomers(job.data.companyId, job.data.token), { connection });
  return queue.add("customers", {});
}
