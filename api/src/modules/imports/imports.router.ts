import { existsSync } from "node:fs";
import { Router } from "express";
import { createPrismaStockDumpWriter } from "./prisma-writer";
import {
  createStockImportQueue,
  defaultImportJob,
  redisConnectionFromEnv,
  submitStockImport,
} from "./stock-dump.queue";
import { loadStockDump } from "./stock-dump.load";
import type { StockDumpReport } from "./stock-dump.types";

const importsRouter = Router();

function publicReport(report: StockDumpReport, includeLines: boolean) {
  const { lines, ...summary } = report;
  return includeLines ? report : summary;
}

importsRouter.post("/stock-dump", (req, res, next) => {
  void (async () => {
    const job = defaultImportJob();
    if (!existsSync(job.filePath)) {
      res.status(400).json({
        error: "Client stock file was not found.",
        filePath: job.filePath,
      });
      return;
    }

    const includeLines = req.query.includeLines === "true";
    const connection = redisConnectionFromEnv();
    const queue = connection ? createStockImportQueue(connection) : null;

    try {
      const result = await submitStockImport(queue, job, (data) =>
        loadStockDump(createPrismaStockDumpWriter(), data),
      );
      if (result.mode === "queued") {
        res.status(202).json({
          mode: "queued",
          jobId: result.jobId,
          queue: "stock-import",
        });
        return;
      }
      res.status(200).json({
        mode: "inline",
        report: result.report ? publicReport(result.report, includeLines) : null,
      });
    } finally {
      await queue?.close();
      connection?.disconnect();
    }
  })().catch(next);
});

export default importsRouter;
