import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { classifyStockDump, summarise } from "./stock-dump.classify";
import { readStockDumpFile } from "./stock-dump.read";
import {
  COMPANY_CODE,
  DUMP_AS_OF,
  DUMP_SOURCE,
  STOCK_DUMP_FILE,
} from "./stock-dump.rules";
import type { ClassifiedLine, StockDumpReport, StockDumpWriter } from "./stock-dump.types";

export interface LoadOptions {
  filePath: string;
  reportDir?: string;
}

function csvEscape(value: string | number | null): string {
  const text = value == null ? "" : String(value);
  if (/[",\n\r]/.test(text)) return `"${text.replace(/"/g, '""')}"`;
  return text;
}

function occurredAt(line: ClassifiedLine): Date {
  const day = line.styleColourFirstReceiptOn ?? line.firstReceiptOn ?? DUMP_AS_OF;
  return new Date(`${day}T00:00:00.000Z`);
}

export function reportToCsv(report: StockDumpReport): string {
  const header = [
    "line_number",
    "outcome",
    "reason",
    "corrections",
    "raw_style",
    "sku",
    "style",
    "colour",
    "size",
    "season",
    "supplier",
    "mrp",
    "first_receipt",
    "pieces",
  ];
  const lines = report.lines.map((line) =>
    [
      line.lineNumber,
      line.outcome,
      line.reason,
      line.corrections.join(" | "),
      line.rawStyle,
      line.skuCode,
      line.styleCode,
      line.colour,
      line.size,
      line.season,
      line.supplierName,
      line.mrpRupees,
      line.styleColourFirstReceiptOn ?? line.firstReceiptOn,
      line.quantities.map((qty) => `${qty.siteCode}:${qty.pieces}`).join(" "),
    ]
      .map(csvEscape)
      .join(","),
  );
  return [header.join(","), ...lines].join("\n");
}

export function writeRowReport(report: StockDumpReport, reportDir: string): string {
  mkdirSync(reportDir, { recursive: true });
  const csvPath = path.join(reportDir, "KASHVI_STOCK_DUMP_18NOV-row-report.csv");
  writeFileSync(csvPath, reportToCsv(report), "utf8");
  const summaryPath = path.join(reportDir, "KASHVI_STOCK_DUMP_18NOV-summary.json");
  const { lines, ...summary } = report;
  writeFileSync(
    summaryPath,
    JSON.stringify({ ...summary, lineCount: lines.length }, null, 2),
    "utf8",
  );
  return csvPath;
}

/**
 * Loads the client stock file. A second run of the same file writes no
 * extra items and no extra movements, and the row report is unchanged.
 */
export async function loadStockDump(
  writer: StockDumpWriter,
  options: LoadOptions,
): Promise<StockDumpReport> {
  const { digest, rows } = readStockDumpFile(options.filePath);
  const lines = classifyStockDump(rows);
  const summary = summarise(lines);
  if (summary.loadedRows + summary.correctedRows + summary.skippedRows !== summary.totalRows) {
    throw new Error("Row report does not account for every line in the file.");
  }

  const company = await writer.ensureCompany();
  const sites = await writer.ensureSites();
  const actor = await writer.ensureActor(company.id);

  for (const line of lines) {
    if (line.outcome === "skipped" || !line.skuCode || !line.styleCode || !line.colour || !line.size) {
      continue;
    }
    const item = await writer.upsertItem({
      companyId: company.id,
      skuCode: line.skuCode,
      styleCode: line.styleCode,
      styleName: line.styleName ?? line.styleCode,
      colour: line.colour,
      size: line.size,
      season: line.season,
      supplierName: line.supplierName,
      mrpRupees: line.mrpRupees,
      firstReceiptOn: line.styleColourFirstReceiptOn ?? line.firstReceiptOn,
    });

    for (const qty of line.quantities) {
      await writer.ensureOpeningMovement({
        companyId: company.id,
        itemId: item.id,
        locationId: sites[qty.siteCode].locationId,
        siteCode: qty.siteCode,
        quantity: qty.pieces,
        sourceKey: `opening:${DUMP_SOURCE}:${line.lineNumber}:${qty.siteCode}`,
        actorStaffId: actor.id,
        occurredAt: occurredAt(line),
        lineNumber: line.lineNumber,
      });
    }
  }

  const report: StockDumpReport = {
    fileName: STOCK_DUMP_FILE,
    fileDigest: digest,
    ...summary,
    lines,
  };
  await writer.saveReport(company.id, report);
  if (options.reportDir) writeRowReport(report, options.reportDir);
  return report;
}

export function companyCode(): string {
  return COMPANY_CODE;
}
