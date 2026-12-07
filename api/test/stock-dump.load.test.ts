import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import request from "supertest";
import { createApp } from "../src/app";
import { createMemoryWriter } from "../src/modules/imports/memory-writer";
import { classifyStockDump, summarise } from "../src/modules/imports/stock-dump.classify";
import { loadStockDump } from "../src/modules/imports/stock-dump.load";
import { readStockDumpFile } from "../src/modules/imports/stock-dump.read";
import { submitStockImport } from "../src/modules/imports/stock-dump.queue";

const dumpPath = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../data/KASHVI_STOCK_DUMP_18NOV.xlsx",
);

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

// The client file is confidential and is not committed. Without it these tests are skipped.
const hasDump = existsSync(dumpPath);

describe.skipIf(!hasDump)("client stock file", () => {
  it("accounts for all 4,806 rows and does not create stock twice", async () => {
    const { rows } = readStockDumpFile(dumpPath);
    const summary = summarise(classifyStockDump(rows));

    expect(rows).toHaveLength(4806);
    expect(summary.totalRows).toBe(4806);
    expect(summary.loadedRows + summary.correctedRows + summary.skippedRows).toBe(4806);
    expect(summary.skippedRows).toBeGreaterThan(0);
    expect(summary.openingPieces).toBeGreaterThan(0);

    const writer = createMemoryWriter();
    const first = await loadStockDump(writer, { filePath: dumpPath });
    const afterFirst = writer.snapshot();
    const second = await loadStockDump(writer, { filePath: dumpPath });
    const afterSecond = writer.snapshot();

    expect(afterSecond).toEqual(afterFirst);
    expect(afterFirst.batches).toBe(1);
    expect(second.totalRows).toBe(first.totalRows);
    expect(second.loadedRows).toBe(first.loadedRows);
    expect(second.correctedRows).toBe(first.correctedRows);
    expect(second.skippedRows).toBe(first.skippedRows);
    expect(second.openingPieces).toBe(first.openingPieces);
    expect(second.fileDigest).toBe(first.fileDigest);
    expect(writer.movements().every((movement) => movement.quantity > 0)).toBe(true);
    expect(first.lines.filter((line) => line.outcome === "skipped").every((line) => line.reason)).toBe(
      true,
    );
  });
});

describe.skipIf(!hasDump)("row report file", () => {
  it("has one line for each of the 4,806 data rows, each loaded, corrected or skipped", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "stockroom-report-"));
    try {
      const report = await loadStockDump(createMemoryWriter(), { filePath: dumpPath, reportDir: dir });
      const csvPath = path.join(dir, "KASHVI_STOCK_DUMP_18NOV-row-report.csv");
      const records = parseCsv(readFileSync(csvPath, "utf8"));
      const [header, ...data] = records;
      const outcomeColumn = header.indexOf("outcome");
      const lineColumn = header.indexOf("line_number");

      expect(data).toHaveLength(4806);
      expect(new Set(data.map((record) => record[lineColumn])).size).toBe(4806);
      expect(
        data.every((record) => ["loaded", "corrected", "skipped"].includes(record[outcomeColumn])),
      ).toBe(true);
      expect(data.filter((record) => record[outcomeColumn] === "skipped")).toHaveLength(
        report.skippedRows,
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("POST /api/v1/imports/stock-dump", () => {
  it("refuses to run when the client file is missing", async () => {
    const previousPath = process.env.STOCK_DUMP_PATH;
    const previousRedis = process.env.REDIS_URL;
    process.env.STOCK_DUMP_PATH = path.resolve("data/missing-stock-dump.xlsx");
    delete process.env.REDIS_URL;

    try {
      const res = await request(createApp()).post("/api/v1/imports/stock-dump");
      expect(res.status).toBe(400);
      expect(res.body.error).toMatch(/not found/);
    } finally {
      if (previousPath === undefined) delete process.env.STOCK_DUMP_PATH;
      else process.env.STOCK_DUMP_PATH = previousPath;
      if (previousRedis === undefined) delete process.env.REDIS_URL;
      else process.env.REDIS_URL = previousRedis;
    }
  });
});

describe("submitStockImport", () => {
  it("puts the load on the BullMQ queue when Redis is configured", async () => {
    const added: { name: string; data: unknown }[] = [];
    const result = await submitStockImport(
      {
        async add(name, data) {
          added.push({ name, data });
          return { id: "job-1" };
        },
      },
      { filePath: dumpPath },
      async () => {
        throw new Error("inline runner should not be used when a queue is present");
      },
    );

    expect(result).toEqual({ mode: "queued", jobId: "job-1" });
    expect(added).toEqual([{ name: "load-client-stock-file", data: { filePath: dumpPath } }]);
  });
});
