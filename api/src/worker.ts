import "./load-env";
import { createStockImportWorker, redisConnectionFromEnv } from "./modules/imports/stock-dump.queue";

const connection = redisConnectionFromEnv();
if (!connection) {
  console.error("REDIS_URL is required to start the stock import worker");
  process.exit(1);
}

const worker = createStockImportWorker(connection);

worker.on("completed", (job) => {
  const total = job.returnvalue?.totalRows;
  console.log(`Stock import job ${job.id} completed (${total ?? "?"} rows)`);
});

worker.on("failed", (job, error) => {
  console.error(`Stock import job ${job?.id ?? "unknown"} failed: ${error.message}`);
});

const shutdown = (signal: string) => {
  console.log(`${signal} received, closing worker`);
  void worker.close().then(() => {
    connection.disconnect();
    process.exit(0);
  });
};

process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));
