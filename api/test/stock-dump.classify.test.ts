import { describe, expect, it } from "vitest";
import { classifyRow, classifyStockDump } from "../src/modules/imports/stock-dump.classify";
import { SITE_COLUMNS, type SiteColumn } from "../src/modules/imports/stock-dump.rules";
import type { SourceRow } from "../src/modules/imports/stock-dump.types";

function row(partial: Partial<SourceRow> & Pick<SourceRow, "styleCd">): SourceRow {
  const quantities = Object.fromEntries(SITE_COLUMNS.map((site) => [site, "0"])) as Record<
    SiteColumn,
    string
  >;
  return {
    lineNumber: 2,
    desc: "Cotton Kurta Straight",
    clr: "Maroon",
    sz: "M",
    season: "FEST26",
    mrp: "1299",
    quantities: { ...quantities, S1: "4", ...partial.quantities },
    supp: "Malwa Ethnic Wear",
    rcptDt: "18/11/2026",
    ...partial,
    styleCd: partial.styleCd,
  };
}

describe("classifyRow", () => {
  it("loads a row that is already in the agreed form", () => {
    const line = classifyRow(row({ styleCd: "KRT-1042" }));

    expect(line.outcome).toBe("loaded");
    expect(line.corrections).toEqual([]);
    expect(line.skuCode).toBe("KRT-1042-MAROON-M");
    expect(line.quantities).toEqual([{ siteCode: "S1", pieces: 4 }]);
  });

  it("corrects a style code, a colour alias and a size alias", () => {
    const line = classifyRow(
      row({
        styleCd: "krt 1042",
        clr: "Mehroon",
        sz: "2XL",
        season: "Festive 26",
        supp: "K.S.Depot",
        rcptDt: "14-06-25",
      }),
    );

    expect(line.outcome).toBe("corrected");
    expect(line.styleCode).toBe("KRT-1042");
    expect(line.colour).toBe("Maroon");
    expect(line.size).toBe("XXL");
    expect(line.season).toBe("FEST26");
    expect(line.supplierName).toBe("Kolkata Saree Depot");
    expect(line.firstReceiptOn).toBe("2025-06-14");
    expect(line.corrections.join(" ")).toMatch(/Style code/);
    expect(line.corrections.join(" ")).toMatch(/Maroon/);
    expect(line.corrections.join(" ")).toMatch(/XXL/);
  });

  it("takes the size from the style code when the size column is blank", () => {
    const line = classifyRow(row({ styleCd: "TOP-3823-42", sz: "" }));

    expect(line.outcome).toBe("corrected");
    expect(line.styleCode).toBe("TOP-3823");
    expect(line.size).toBe("42");
    expect(line.skuCode).toBe("TOP-3823-MAROON-42");
  });

  it("leaves out a negative quantity and still loads the other sites", () => {
    const line = classifyRow(
      row({
        styleCd: "KRT-1042",
        quantities: { S1: "4", S2: "-1", S3: "0", S4: "0", S5: "0", OUT: "0", GDN: "2" },
      }),
    );

    expect(line.outcome).toBe("corrected");
    expect(line.quantities).toEqual([
      { siteCode: "S1", pieces: 4 },
      { siteCode: "GDN", pieces: 2 },
    ]);
    expect(line.corrections.join(" ")).toMatch(/Negative quantity -1 at S2/);
  });

  it("ignores a row with no colour and no colour in the description", () => {
    const line = classifyRow(row({ styleCd: "LEG-2993", clr: "", desc: "Legging Ankle Length" }));

    expect(line.outcome).toBe("skipped");
    expect(line.skuCode).toBeNull();
    expect(line.reason).toMatch(/Colour is blank/);
    expect(line.quantities).toEqual([]);
  });

  it("reads one colour from the description when the colour column is blank", () => {
    const line = classifyRow(
      row({ styleCd: "DRS-1396", clr: "", desc: "DRESS RAYON MAXI GREY" }),
    );

    expect(line.outcome).toBe("corrected");
    expect(line.colour).toBe("Grey");
  });

  it("removes text after the style code when it is not a size", () => {
    const line = classifyRow(row({ styleCd: "KRT-1042-EXTRA", sz: "M" }));

    expect(line.outcome).toBe("corrected");
    expect(line.styleCode).toBe("KRT-1042");
    expect(line.size).toBe("M");
    expect(line.corrections.join(" ")).toMatch(/not a size/);
  });

  it("ignores a style code that cannot be read", () => {
    const line = classifyRow(row({ styleCd: "???" }));

    expect(line.outcome).toBe("skipped");
    expect(line.reason).toMatch(/Style code/);
  });

  it("keeps one MRP per style and colour", () => {
    const lines = classifyStockDump([
      row({ lineNumber: 2, styleCd: "KRT-1042", sz: "M", mrp: "1299" }),
      row({ lineNumber: 3, styleCd: "KRT-1042", sz: "L", mrp: "999" }),
    ]);

    expect(lines[0].mrpRupees).toBe(1299);
    expect(lines[1].mrpRupees).toBe(1299);
    expect(lines[1].outcome).toBe("corrected");
    expect(lines[1].corrections.join(" ")).toMatch(/1299 was kept/);
  });
  it("flags duplicate SKU and site quantities for manual review", () => {
    const lines = classifyStockDump([
      row({ lineNumber: 2, styleCd: "KRT-1042", quantities: { S1: "4", GDN: "2" } }),
      row({ lineNumber: 3, styleCd: "KRT-1042", quantities: { S1: "5" } }),
    ]);

    expect(lines[0].quantities).toEqual([{ siteCode: "GDN", pieces: 2 }]);
    expect(lines[1].quantities).toEqual([]);
    expect(lines[0].outcome).toBe("corrected");
    expect(lines[1].outcome).toBe("corrected");
    expect(lines[0].corrections.join(" ")).toMatch(/Duplicate stock entry/);
    expect(lines[1].corrections.join(" ")).toMatch(/manual review/);
  });

  it("does not flag the same SKU at different sites", () => {
    const lines = classifyStockDump([
      row({ lineNumber: 2, styleCd: "KRT-1042", quantities: { S1: "4" } }),
      row({ lineNumber: 3, styleCd: "KRT-1042", quantities: { GDN: "2" } }),
    ]);

    expect(lines[0].quantities).toEqual([{ siteCode: "S1", pieces: 4 }]);
    expect(lines[1].quantities).toEqual([{ siteCode: "GDN", pieces: 2 }]);
    expect(lines.every((line) => line.outcome === "loaded")).toBe(true);
  });
});
