import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { classifyStockDump, summarise } from "./stock-dump.classify";
import { readStockDumpFile } from "./stock-dump.read";
import {
  DUMP_AS_OF,
  DUMP_SOURCE,
  FILE_WARNINGS,
  STOCK_DUMP_FILE,
} from "./stock-dump.rules";
import type {
  ClassifiedLine,
  StockDumpReport,
  StockDumpWriter,
} from "./stock-dump.types";

export interface LoadOptions {
  filePath: string;
  companyId: string;
  actor: string;
  reportDir?: string;
}


function csvEscape(value: string | number | null): string {
  let text = value == null ? "" : String(value);

  // Prevent spreadsheet formula injection in text fields.
  if (typeof value === "string" && /^[\t\r ]*[=+\-@]/.test(value)) {
    text = `'${text}`;
  }

  if (/[",\n\r]/.test(text)) {
    return `"${text.replace(/"/g, '""')}"`;
  }

  return text;
}



function occurredAt(line: ClassifiedLine): Date {
  const day =
    line.styleColourFirstReceiptOn ?? line.firstReceiptOn ?? DUMP_AS_OF;
  const date = new Date(`${day}T00:00:00.000Z`);

  if (Number.isNaN(date.getTime())) {
    throw new Error(`Invalid receipt date on spreadsheet row ${line.lineNumber}.`);
  }

  return date;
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

  const rows = report.lines.map((line) =>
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

  return [header.join(","), ...rows].join("\n");
}

export function writeRowReport(
  report: StockDumpReport,
  reportDir: string,
): string {
  mkdirSync(reportDir, { recursive: true });

  const csvPath = path.join(
    reportDir,
    "KASHVI_STOCK_DUMP_18NOV-row-report.csv",
  );

  writeFileSync(csvPath, reportToCsv(report), "utf8");

  const summaryPath = path.join(
    reportDir,
    "KASHVI_STOCK_DUMP_18NOV-summary.json",
  );

  const { lines, ...summary } = report;

  writeFileSync(
    summaryPath,
    JSON.stringify({ ...summary, lineCount: lines.length }, null, 2),
    "utf8",
  );

  return csvPath;
}

export async function loadStockDump(
  writer: StockDumpWriter,
  options: LoadOptions,
): Promise<StockDumpReport> {
  if (!options.companyId.trim() || !options.actor.trim()) {
    throw new Error("A company ID and authenticated actor are required.");
  }

  const { digest, rows } = readStockDumpFile(options.filePath);
  const lines = classifyStockDump(rows);
  const summary = summarise(lines);

  if (
    summary.loadedRows + summary.correctedRows + summary.skippedRows !==
    summary.totalRows
  ) {
    throw new Error("Row report does not account for every line in the file.");
  }

  for (const line of lines) {
    if (
      line.outcome === "skipped" ||
      !line.skuCode ||
      !line.styleCode ||
      !line.colour ||
      !line.size
    ) {
      continue;
    }

    await writer.upsertItem({
      companyId: options.companyId,
      skuCode: line.skuCode,
      styleCode: line.styleCode,
      colour: line.colour,
      size: line.size,
    });

    for (const qty of line.quantities) {
      if (!Number.isInteger(qty.pieces) || qty.pieces <= 0) {
        continue;
      }

      await writer.ensureOpeningMovement({
        companyId: options.companyId,
        item: line.skuCode,
        site: qty.siteCode,
        quantity: qty.pieces,
        sourceKey: `opening:${DUMP_SOURCE}:${line.lineNumber}:${qty.siteCode}`,
        actor: options.actor,
        occurredAt: occurredAt(line),
      });
    }
  }

  const report: StockDumpReport = {
    fileName: STOCK_DUMP_FILE,
    fileDigest: digest,
    warnings: [...FILE_WARNINGS],
    ...summary,
    lines,
  };

  if (options.reportDir) {
    writeRowReport(report, options.reportDir);
  }

  return report;
}
