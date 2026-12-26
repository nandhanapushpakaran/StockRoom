
import { existsSync } from "node:fs";
import path from "node:path";
import { Response, Router } from "express";
import { requireTenantRole, TenantRequest } from "../../middleware/tenant";
import { loadStockDump } from "./stock-dump.load";
import { defaultStockDumpPath } from "./stock-dump.read";
import {
  createPrismaStockDumpWriter,
  verifyKashviCompany,
} from "./prisma-writer";
import { STOCK_DUMP_FILE } from "./stock-dump.rules";

export const importsRouter = Router();

const ROW_REPORT_FILE = "KASHVI_STOCK_DUMP_18NOV-row-report.csv";

function getReportPath(): string {
  const reportDir =
    process.env.STOCK_REPORT_DIR?.trim() ||
    path.resolve(process.cwd(), "data", "reports");

  return path.join(reportDir, ROW_REPORT_FILE);
}

importsRouter.get(
  "/stock-dump/report",
  requireTenantRole("OWNER", "ADMIN"),
  async (req: TenantRequest, res: Response, next) => {
    try {
      const companyId = req.tenant!.companyId;
      const isKashvi = await verifyKashviCompany(companyId);

      if (!isKashvi) {
        return res.status(403).json({
          error: "This report is restricted to the active KASHVI company.",
        });
      }

      const reportPath = getReportPath();

      if (!existsSync(reportPath)) {
        return res.status(404).json({
          error: "The stock import report has not been generated yet.",
        });
      }

      return res.download(reportPath, ROW_REPORT_FILE, (error) => {
        if (error && !res.headersSent) {
          next(error);
        }
      });
    } catch (error) {
      return next(error);
    }
  },
);

importsRouter.post(
  "/stock-dump",
  requireTenantRole("OWNER", "ADMIN"),
  async (req: TenantRequest, res: Response, next) => {
    try {
      const companyId = req.tenant!.companyId;
      const actor = req.tenant!.actor;

      const isKashvi = await verifyKashviCompany(companyId);

      if (!isKashvi) {
        return res.status(403).json({
          error: "This import is restricted to the active KASHVI company.",
        });
      }

      const filePath = defaultStockDumpPath();

      if (!existsSync(filePath)) {
        return res.status(400).json({
          error: `${STOCK_DUMP_FILE} was not found on the server.`,
        });
      }

      const report = await loadStockDump(
        createPrismaStockDumpWriter(companyId, req.app),
        {
          filePath,
          companyId,
          actor,
          reportDir: path.dirname(getReportPath()),
        },
      );

      return res.status(200).json({
        message: "Stock import completed.",
        fileName: report.fileName,
        totalRows: report.totalRows,
        loadedRows: report.loadedRows,
        correctedRows: report.correctedRows,
        skippedRows: report.skippedRows,
        openingPieces: report.openingPieces,
        warnings: report.warnings,
        rowReportFile: ROW_REPORT_FILE,
        reportDownloadUrl: "/api/v1/imports/stock-dump/report",
      });
    } catch (error) {
      return next(error);
    }
  },
);
