import { Queue, Worker, type ConnectionOptions } from "bullmq";
import IORedis from "ioredis";
import { createPrismaStockDumpWriter } from "./prisma-writer";
import { defaultStockDumpPath } from "./stock-dump.read";
import { loadStockDump } from "./stock-dump.load";
import type { StockDumpReport } from "./stock-dump.types";

export const STOCK_IMPORT_QUEUE = "stock-import";
export const STOCK_IMPORT_JOB = "load-client-stock-file";

export interface StockImportJobData {
  filePath: string;
  reportDir?: string;
}

export function redisConnectionFromEnv(): IORedis | null {
  const url = process.env.REDIS_URL;
  if (!url) return null;
  return new IORedis(url, { maxRetriesPerRequest: null });
}

export function createStockImportQueue(connection: ConnectionOptions): Queue<StockImportJobData> {
  return new Queue<StockImportJobData>(STOCK_IMPORT_QUEUE, { connection });
}

export function createStockImportWorker(connection: ConnectionOptions): Worker<StockImportJobData> {
  return new Worker<StockImportJobData>(
    STOCK_IMPORT_QUEUE,
    async (job) => {
      const writer = createPrismaStockDumpWriter();
      return loadStockDump(writer, {
        filePath: job.data.filePath,
        reportDir: job.data.reportDir,
      });
    },
    { connection },
  );
}

export interface StockImportSubmission {
  mode: "queued" | "inline";
  jobId?: string;
  report?: StockDumpReport;
}

interface QueueLike {
  add(
    name: string,
    data: StockImportJobData,
  ): Promise<{ id?: string | null }>;
}

/**
 * With Redis, the load runs as a BullMQ job. Without Redis, the same
 * function runs in the request so a developer can still produce the report.
 */
export async function submitStockImport(
  queue: QueueLike | null,
  data: StockImportJobData,
  runInline: (data: StockImportJobData) => Promise<StockDumpReport>,
): Promise<StockImportSubmission> {
  if (!queue) {
    const report = await runInline(data);
    return { mode: "inline", report };
  }
  const job = await queue.add(STOCK_IMPORT_JOB, data);
  return { mode: "queued", jobId: job.id ?? undefined };
}

export function defaultReportDir(): string {
  return process.env.STOCK_REPORT_DIR ?? "data/reports";
}

export function defaultImportJob(): StockImportJobData {
  return {
    filePath: defaultStockDumpPath(),
    reportDir: defaultReportDir(),
  };
}
