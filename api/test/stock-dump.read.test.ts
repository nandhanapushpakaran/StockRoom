import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import * as XLSX from "xlsx";
import { afterEach, describe, expect, it } from "vitest";
import { readStockDumpFile } from "../src/modules/imports/stock-dump.read";
import { SITE_COLUMNS } from "../src/modules/imports/stock-dump.rules";

const directories: string[] = [];

function createWorkbook(
  sheetName: string,
  headers: string[],
  data: string[][] = [],
): string {
  const dir = mkdtempSync(path.join(tmpdir(), "stockroom-reader-"));
  directories.push(dir);

  const workbook = XLSX.utils.book_new();
  const sheet = XLSX.utils.aoa_to_sheet([headers, ...data]);

  XLSX.utils.book_append_sheet(workbook, sheet, sheetName);

  const filePath = path.join(dir, "test-stock.xlsx");
  writeFileSync(filePath, XLSX.write(workbook, { type: "buffer", bookType: "xlsx" }));

  return filePath;
}

const requiredHeaders = [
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

afterEach(() => {
  for (const dir of directories.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("readStockDumpFile", () => {
  it("reads a valid STOCK worksheet", () => {
    const filePath = createWorkbook("STOCK", requiredHeaders, [
      [
        "KRT-1042",
        "Cotton Kurta",
        "Maroon",
        "M",
        "FEST26",
        "1299",
        "4",
        "0",
        "0",
        "0",
        "0",
        "0",
        "2",
        "Malwa Ethnic Wear",
        "18/11/2026",
      ],
    ]);

    const result = readStockDumpFile(filePath);

    expect(result.rows).toHaveLength(1);
    expect(result.rows[0].styleCd).toBe("KRT-1042");
    expect(result.rows[0].quantities.S1).toBe("4");
    expect(result.digest).toMatch(/^[a-f0-9]{64}$/);
  });

  it("rejects a workbook without a STOCK worksheet", () => {
    const filePath = createWorkbook("Sheet1", requiredHeaders);

    expect(() => readStockDumpFile(filePath)).toThrow(
      'worksheet named "STOCK"',
    );
  });

  it("rejects missing required columns", () => {
    const headers = requiredHeaders.filter((header) => header !== "STYLE_CD");
    const filePath = createWorkbook("STOCK", headers);

    expect(() => readStockDumpFile(filePath)).toThrow(
      "STYLE_CD",
    );
  });

  it("rejects an empty STOCK worksheet", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "stockroom-reader-"));
    directories.push(dir);

    const workbook = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(
      workbook,
      XLSX.utils.aoa_to_sheet([]),
      "STOCK",
    );

    const filePath = path.join(dir, "empty.xlsx");
    writeFileSync(
      filePath,
      XLSX.write(workbook, { type: "buffer", bookType: "xlsx" }),
    );

    expect(() => readStockDumpFile(filePath)).toThrow(
      '"STOCK" worksheet is empty',
    );
  });
});

  it("rejects duplicate column headers", () => {
    const headers = [...requiredHeaders, "S1"];
    const filePath = createWorkbook("STOCK", headers);

    expect(() => readStockDumpFile(filePath)).toThrow(
      "duplicate column headers: S1",
    );
  });

  it("preserves Excel row numbers when blank rows occur", () => {
    const firstRow = [
      "KRT-1042", "Cotton Kurta", "Maroon", "M", "FEST26",
      "1299", "4", "0", "0", "0", "0", "0", "2",
      "Malwa Ethnic Wear", "18/11/2026",
    ];

    const secondRow = [
      "DRS-1396", "Rayon Dress", "Grey", "L", "FEST26",
      "1599", "0", "0", "0", "0", "0", "3", "0",
      "Malwa Ethnic Wear", "18/11/2026",
    ];

    const filePath = createWorkbook("STOCK", requiredHeaders, [
      firstRow,
      [],
      secondRow,
    ]);

    const result = readStockDumpFile(filePath);

    expect(result.rows).toHaveLength(2);
    expect(result.rows[0].lineNumber).toBe(2);
    expect(result.rows[1].lineNumber).toBe(4);
  });
