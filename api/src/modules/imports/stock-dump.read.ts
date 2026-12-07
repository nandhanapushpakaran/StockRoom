import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import * as XLSX from "xlsx";
import { SITE_COLUMNS, STOCK_DUMP_FILE, type SiteColumn } from "./stock-dump.rules";
import type { SourceRow } from "./stock-dump.types";

export function defaultStockDumpPath(): string {
  if (process.env.STOCK_DUMP_PATH) return process.env.STOCK_DUMP_PATH;
  return path.resolve(process.cwd(), "data", STOCK_DUMP_FILE);
}

function cell(value: unknown): string {
  if (value == null) return "";
  return String(value).trim();
}

export function readStockDumpFile(filePath: string): { digest: string; rows: SourceRow[] } {
  const bytes = readFileSync(filePath);
  const digest = createHash("sha256").update(bytes).digest("hex");
  const workbook = XLSX.read(bytes, { type: "buffer", cellDates: false });
  const sheet = workbook.Sheets.STOCK ?? workbook.Sheets[workbook.SheetNames[0]];
  if (!sheet) {
    throw new Error("The stock file has no worksheet.");
  }
  const table = XLSX.utils.sheet_to_json<Record<string, unknown>>(sheet, {
    defval: "",
    raw: false,
  });

  const rows: SourceRow[] = table.map((record, index) => {
    const quantities = {} as Record<SiteColumn, string>;
    for (const site of SITE_COLUMNS) {
      quantities[site] = cell(record[site]);
    }
    return {
      lineNumber: index + 2,
      styleCd: cell(record.STYLE_CD),
      desc: cell(record.DESC),
      clr: cell(record.CLR),
      sz: cell(record.SZ),
      season: cell(record.SEASON),
      mrp: cell(record.MRP),
      quantities,
      supp: cell(record.SUPP),
      rcptDt: cell(record.RCPT_DT),
    };
  });

  return { digest, rows };
}
