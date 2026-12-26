import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import * as XLSX from "xlsx";
import {
  SITE_COLUMNS,
  STOCK_DUMP_FILE,
  type SiteColumn,
} from "./stock-dump.rules";
import type { SourceRow } from "./stock-dump.types";

const REQUIRED_HEADERS = [
  "STYLE_CD",
  "DESC",
  "CLR",
  "SZ",
  "SEASON",
  "MRP",
  ...SITE_COLUMNS,
  "SUPP",
  "RCPT_DT",
];

export function defaultStockDumpPath(): string {
  if (process.env.STOCK_DUMP_PATH) return process.env.STOCK_DUMP_PATH;
  return path.resolve(process.cwd(), "data", STOCK_DUMP_FILE);
}

function cell(value: unknown): string {
  if (value == null) return "";
  return String(value).trim();
}

export function readStockDumpFile(
  filePath: string,
): { digest: string; rows: SourceRow[] } {
  const bytes = readFileSync(filePath);
  const digest = createHash("sha256").update(bytes).digest("hex");
  const workbook = XLSX.read(bytes, { type: "buffer", cellDates: false });
  const sheet = workbook.Sheets.STOCK;

  if (!sheet) {
    throw new Error('The stock file must contain a worksheet named "STOCK".');
  }

  const table = XLSX.utils.sheet_to_json<unknown[]>(sheet, {
    header: 1,
    defval: "",
    raw: false,
    blankrows: true,
  });

  if (table.length === 0) {
    throw new Error('The "STOCK" worksheet is empty.');
  }

  const headers = table[0].map((value) => cell(value));
  const duplicateHeaders = headers.filter(
    (header, index) => header !== "" && headers.indexOf(header) !== index,
  );

  if (duplicateHeaders.length > 0) {
    throw new Error(
      `The "STOCK" worksheet contains duplicate column headers: ${[
        ...new Set(duplicateHeaders),
      ].join(", ")}`,
    );
  }

  const missingHeaders = REQUIRED_HEADERS.filter(
    (header) => !headers.includes(header),
  );

  if (missingHeaders.length > 0) {
    throw new Error(
      `The "STOCK" worksheet is missing required columns: ${missingHeaders.join(", ")}`,
    );
  }

  const headerIndexes = new Map(
    headers.map((header, index) => [header, index]),
  );

  const rows: SourceRow[] = [];

  for (let index = 1; index < table.length; index++) {
    const values = table[index];
    const isBlank = values.every((value) => cell(value) === "");

    if (isBlank) continue;

    const get = (header: string): string =>
      cell(values[headerIndexes.get(header)!]);

    const quantities = {} as Record<SiteColumn, string>;

    for (const site of SITE_COLUMNS) {
      quantities[site] = get(site);
    }

    rows.push({
      lineNumber: index + 1,
      styleCd: get("STYLE_CD"),
      desc: get("DESC"),
      clr: get("CLR"),
      sz: get("SZ"),
      season: get("SEASON"),
      mrp: get("MRP"),
      quantities,
      supp: get("SUPP"),
      rcptDt: get("RCPT_DT"),
    });
  }

  if (rows.length === 0) {
    throw new Error('The "STOCK" worksheet contains no stock rows.');
  }

  return { digest, rows };
}
