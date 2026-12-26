import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import request from "supertest";
import { createApp } from "../src/app";
import { createMemoryWriter } from "../src/modules/imports/memory-writer";
import {
  classifyStockDump,
  summarise,
} from "../src/modules/imports/stock-dump.classify";
import {
  loadStockDump,
  reportToCsv,
} from "../src/modules/imports/stock-dump.load";
import { readStockDumpFile } from "../src/modules/imports/stock-dump.read";

const dumpPath = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../data/KASHVI_STOCK_DUMP_18NOV.xlsx",
);

const TEST_COMPANY_ID = "test-company";
const TEST_ACTOR = "test-user";

/** Reads quoted CSV fields, including commas and line breaks inside quotes. */
function parseCsv(text: string): string[][] {
  const records: string[][] = [];
  let record: string[] = [];
  let field = "";
  let quoted = false;

  for (let i = 0; i < text.length; i++) {
    const char = text[i];

    if (quoted) {
      if (char === '"' && text[i + 1] === '"') {
        field += '"';
        i++;
      } else if (char === '"') {
        quoted = false;
      } else {
        field += char;
      }
    } else if (char === '"') {
      quoted = true;
    } else if (char === ",") {
      record.push(field);
      field = "";
    } else if (char === "\n") {
      record.push(field);
      records.push(record);
      record = [];
      field = "";
    } else if (char !== "\r") {
      field += char;
    }
  }

  if (field.length > 0 || record.length > 0) {
    record.push(field);
    records.push(record);
  }

  return records;
}

// The client file is confidential and is not committed.
// Without it, the file-dependent tests are skipped.
const hasDump = existsSync(dumpPath);

describe.skipIf(!hasDump)("client stock file", () => {
  it("accounts for all 4,806 rows and does not create stock twice", async () => {
    const { rows } = readStockDumpFile(dumpPath);
    const summary = summarise(classifyStockDump(rows));

    expect(rows).toHaveLength(4806);
    expect(summary.totalRows).toBe(4806);
    expect(
      summary.loadedRows + summary.correctedRows + summary.skippedRows,
    ).toBe(4806);
    expect(summary.skippedRows).toBeGreaterThan(0);
    expect(summary.openingPieces).toBeGreaterThan(0);

    const writer = createMemoryWriter();

    const first = await loadStockDump(writer, {
      filePath: dumpPath,
      companyId: TEST_COMPANY_ID,
      actor: TEST_ACTOR,
    });

    const afterFirst = writer.snapshot();

    const second = await loadStockDump(writer, {
      filePath: dumpPath,
      companyId: TEST_COMPANY_ID,
      actor: TEST_ACTOR,
    });

    const afterSecond = writer.snapshot();

    // Re-importing the same file must not create additional stock movements.
    expect(afterSecond).toEqual(afterFirst);
    expect(afterFirst.movements.length).toBeGreaterThan(0);

    expect(second.totalRows).toBe(first.totalRows);
    expect(second.loadedRows).toBe(first.loadedRows);
    expect(second.correctedRows).toBe(first.correctedRows);
    expect(second.skippedRows).toBe(first.skippedRows);
    expect(second.openingPieces).toBe(first.openingPieces);
    expect(second.fileDigest).toBe(first.fileDigest);

    expect(
      writer.movements().every((movement) => movement.quantity > 0),
    ).toBe(true);

    expect(
      first.lines
        .filter((line) => line.outcome === "skipped")
        .every((line) => line.reason),
    ).toBe(true);
  });
});

describe.skipIf(!hasDump)("row report file", () => {
  it("has one line for each of the 4,806 data rows, each loaded, corrected or skipped", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "stockroom-report-"));

    try {
      const report = await loadStockDump(createMemoryWriter(), {
        filePath: dumpPath,
        companyId: TEST_COMPANY_ID,
        actor: TEST_ACTOR,
        reportDir: dir,
      });

      const csvPath = path.join(
        dir,
        "KASHVI_STOCK_DUMP_18NOV-row-report.csv",
      );

      const records = parseCsv(readFileSync(csvPath, "utf8"));
      const [header, ...data] = records;

      const outcomeColumn = header.indexOf("outcome");
      const lineColumn = header.indexOf("line_number");

      expect(data).toHaveLength(4806);
      expect(
        new Set(data.map((record) => record[lineColumn])).size,
      ).toBe(4806);

      expect(
        data.every((record) =>
          ["loaded", "corrected", "skipped"].includes(
            record[outcomeColumn],
          ),
        ),
      ).toBe(true);

      expect(
        data.filter((record) => record[outcomeColumn] === "skipped"),
      ).toHaveLength(report.skippedRows);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("POST /api/v1/imports/stock-dump", () => {
  it("requires authentication", async () => {
    const res = await request(createApp()).post(
      "/api/v1/imports/stock-dump",
    );

    expect(res.status).toBe(401);
  });
});
describe("in-memory movement retry", () => {
  it("allows another administrator to retry without duplicating stock", async () => {
    const writer = createMemoryWriter();

    const movement = {
      companyId: "test-company",
      item: "SKU-001",
      site: "S1" as const,
      quantity: 10,
      sourceKey: "opening:test:row-1:S1",
      actor: "admin-1",
      occurredAt: new Date("2026-11-18T00:00:00.000Z"),
    };

    expect(await writer.ensureOpeningMovement(movement)).toBe("created");

    expect(
      await writer.ensureOpeningMovement({
        ...movement,
        actor: "admin-2",
      }),
    ).toBe("exists");

    expect(writer.snapshot().movements).toBe(1);
    expect(writer.snapshot().pieces).toBe(10);
    expect(writer.movements()[0].actor).toBe("admin-1");
  });
});


describe("CSV formula injection protection", () => {
  it("neutralises formula-like text but preserves numeric values", () => {
    const csv = reportToCsv({
      fileName: "test.xlsx",
      fileDigest: "abc123",
      totalRows: 1,
      loadedRows: 1,
      correctedRows: 0,
      skippedRows: 0,
      openingPieces: 10,
      warnings: [],
      lines: [
        {
          lineNumber: 2,
          outcome: "loaded",
          reason: null,
          corrections: [],
          rawStyle: "=1+1",
          skuCode: "+CMD",
          styleCode: "-123",
          styleName: null,
          colour: "@SUM(A1:A2)",
          size: "M",
          season: "FEST26",
          supplierName: "Normal Supplier",
          mrpRupees: 1299,
          firstReceiptOn: "2026-11-18",
          styleColourFirstReceiptOn: "2026-11-18",
          quantities: [{ siteCode: "S1", pieces: 10 }],
        },
      ],
    });

    const row = csv.split("\n")[1];

    expect(row).toContain("'=1+1");
    expect(row).toContain("'+CMD");
    expect(row).toContain("'-123");
    expect(row).toContain("'@SUM(A1:A2)");
    expect(row).toContain(",1299,");
    expect(row).toContain("S1:10");
  });
});
