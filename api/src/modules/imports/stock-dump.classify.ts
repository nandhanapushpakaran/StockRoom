import {
  canonicalColour,
  canonicalSeason,
  canonicalSize,
  canonicalSupplier,
  colourFromDescription,
  FILE_WARNINGS,
  parseStyleCode,
  SITE_COLUMNS,
  skuCodeFor,
  styleAlreadyCanonical,
} from "./stock-dump.rules";
import type { ClassifiedLine, RowOutcome, SourceRow } from "./stock-dump.types";

function blankToNull(value: string | null): string | null {
  const trimmed = value?.trim() ?? "";
  return trimmed.length > 0 ? trimmed : null;
}

function parseMrp(raw: string): { mrp: number | null; correction: string | null } {
  const trimmed = raw.trim();
  if (!trimmed || trimmed === "0" || trimmed === "0/-") {
    return { mrp: null, correction: "MRP was blank or zero, so it was stored blank." };
  }
  const cleaned = trimmed.replace(/\/-$/, "").replace(/,/g, "").replace(/^rs\.?\s*/i, "");
  if (!/^\d+$/.test(cleaned)) {
    return { mrp: null, correction: `MRP "${trimmed}" could not be read and was stored blank.` };
  }
  const mrp = Number(cleaned);
  if (mrp <= 0) {
    return { mrp: null, correction: "MRP was blank or zero, so it was stored blank." };
  }
  const correction = cleaned !== trimmed ? `MRP "${trimmed}" was read as ${mrp}.` : null;
  return { mrp, correction };
}

function parseReceiptDate(raw: string): { iso: string | null; correction: string | null } {
  const trimmed = raw.trim();
  if (!trimmed) {
    return { iso: null, correction: "First receipt date was blank." };
  }
  const match = trimmed.match(/^(\d{1,2})[-/](\d{1,2})[-/](\d{2}|\d{4})$/);
  if (!match) {
    return {
      iso: null,
      correction: `First receipt date "${trimmed}" could not be read and was stored blank.`,
    };
  }
  const day = Number(match[1]);
  const month = Number(match[2]);
  let year = Number(match[3]);
  let correction: string | null = null;
  if (match[3].length === 2) {
    year += year >= 50 ? 1900 : 2000;
    correction = `Receipt year "${match[3]}" was read as ${year}.`;
  }
  const parsed = new Date(Date.UTC(year, month - 1, day));
  const valid =
    parsed.getUTCFullYear() === year &&
    parsed.getUTCMonth() === month - 1 &&
    parsed.getUTCDate() === day;
  if (!valid) {
    return {
      iso: null,
      correction: `First receipt date "${trimmed}" is not a real calendar date and was stored blank.`,
    };
  }
  const iso = parsed.toISOString().slice(0, 10);
  return { iso, correction };
}

function skipped(
  row: SourceRow,
  reason: string,
  corrections: string[],
  partial: Partial<ClassifiedLine> = {},
): ClassifiedLine {
  return {
    lineNumber: row.lineNumber,
    outcome: "skipped",
    reason,
    corrections,
    rawStyle: row.styleCd,
    skuCode: null,
    styleCode: partial.styleCode ?? null,
    styleName: partial.styleName ?? null,
    colour: partial.colour ?? null,
    size: partial.size ?? null,
    season: partial.season ?? null,
    supplierName: partial.supplierName ?? null,
    mrpRupees: partial.mrpRupees ?? null,
    firstReceiptOn: partial.firstReceiptOn ?? null,
    styleColourFirstReceiptOn: null,
    quantities: [],
  };
}

export function classifyRow(row: SourceRow): ClassifiedLine {
  const corrections: string[] = [];
  const parsed = parseStyleCode(row.styleCd);
  if (!parsed) {
    return skipped(
      row,
      "Style code does not match a prefix plus a number, for example KRT-1042.",
      corrections,
    );
  }

  const { styleCode, suffix } = parsed;
  if (!styleAlreadyCanonical(row.styleCd, styleCode) && suffix.length === 0) {
    corrections.push(`Style code "${row.styleCd.trim()}" was stored as ${styleCode}.`);
  }

  const columnSize = canonicalSize(row.sz);
  const suffixSize = suffix.length > 0 ? canonicalSize(suffix) : null;
  if (suffix.length > 0 && suffixSize == null && columnSize == null) {
    return skipped(
      row,
      `Size "${suffix}" on the style code is not a recognised size, and the size column is empty.`,
      corrections,
      { styleCode },
    );
  }
  if (suffixSize && columnSize && suffixSize !== columnSize) {
    return skipped(
      row,
      `Size on the style code (${suffixSize}) does not match the size column (${columnSize}).`,
      corrections,
      { styleCode },
    );
  }
  if (suffix.length > 0 && suffixSize == null && columnSize) {
    corrections.push(
      `Text "${suffix}" after the style code is not a size and was removed. Size ${columnSize} from the size column was kept.`,
    );
    if (!styleAlreadyCanonical(row.styleCd, styleCode)) {
      corrections.push(`Style code "${row.styleCd.trim()}" was stored as ${styleCode}.`);
    }
  }

  let size = columnSize;
  if (!size && suffixSize) {
    size = suffixSize;
    corrections.push(
      `Size ${suffixSize} was taken from the style code because the size column was blank.`,
    );
    corrections.push(`Style code "${row.styleCd.trim()}" was stored as ${styleCode}.`);
  } else if (suffixSize && columnSize && !styleAlreadyCanonical(row.styleCd, styleCode)) {
    corrections.push(`Style code "${row.styleCd.trim()}" was stored as ${styleCode}.`);
  }

  if (columnSize && row.sz.trim() !== columnSize) {
    corrections.push(`Size "${row.sz.trim()}" was stored as ${columnSize}.`);
  }

  if (!size) {
    return skipped(row, "Size is blank, so this row has no SKU.", corrections, { styleCode });
  }

  let colour = canonicalColour(row.clr);
  if (!colour && row.clr.trim().length > 0) {
    colour = row.clr.trim();
    corrections.push(`Colour "${row.clr.trim()}" is not in the alias list and was stored as received.`);
  }
  if (!colour) {
    const fromDescription = colourFromDescription(row.desc);
    if (fromDescription) {
      colour = fromDescription;
      corrections.push(
        `Colour was blank and was read as ${fromDescription} from the description.`,
      );
    }
  } else if (row.clr.trim() !== colour) {
    corrections.push(`Colour "${row.clr.trim()}" was stored as ${colour}.`);
  }

  if (!colour) {
    return skipped(
      row,
      "Colour is blank, so this row has no SKU. The description did not contain one known colour.",
      corrections,
      { styleCode, size },
    );
  }

  const seasonRaw = row.season.trim();
  let season: string | null = null;
  if (!seasonRaw) {
    corrections.push("Season was blank.");
  } else {
    season = canonicalSeason(seasonRaw);
    if (!season) {
      season = seasonRaw;
      corrections.push(`Season "${seasonRaw}" is not in the alias list and was stored as received.`);
    } else if (seasonRaw !== season) {
      corrections.push(`Season "${seasonRaw}" was stored as ${season}.`);
    }
  }

  const supplierRaw = row.supp.trim();
  let supplierName: string | null = null;
  if (supplierRaw) {
    supplierName = canonicalSupplier(supplierRaw);
    if (!supplierName) {
      supplierName = supplierRaw;
      corrections.push(
        `Supplier "${supplierRaw}" is not in the alias list and was stored as received.`,
      );
    } else if (supplierRaw !== supplierName) {
      corrections.push(`Supplier "${supplierRaw}" was stored as ${supplierName}.`);
    }
  }

  const mrp = parseMrp(row.mrp);
  if (mrp.correction) corrections.push(mrp.correction);
  const receipt = parseReceiptDate(row.rcptDt);
  if (receipt.correction) corrections.push(receipt.correction);

  const quantities: ClassifiedLine["quantities"] = [];
  for (const siteCode of SITE_COLUMNS) {
    const rawQty = row.quantities[siteCode].trim();
    if (!rawQty) continue;
    if (!/^-?\d+$/.test(rawQty)) {
      corrections.push(`Quantity "${rawQty}" at ${siteCode} is not a whole number and was left out.`);
      continue;
    }
    const pieces = Number(rawQty);
    if (pieces < 0) {
      corrections.push(`Negative quantity ${pieces} at ${siteCode} was left out.`);
      continue;
    }
    if (pieces === 0) continue;
    quantities.push({ siteCode, pieces });
  }

  const outcome: RowOutcome = corrections.length === 0 ? "loaded" : "corrected";
  const styleName = blankToNull(row.desc) ?? styleCode;

  return {
    lineNumber: row.lineNumber,
    outcome,
    reason: null,
    corrections,
    rawStyle: row.styleCd,
    skuCode: skuCodeFor(styleCode, colour, size),
    styleCode,
    styleName,
    colour,
    size,
    season,
    supplierName,
    mrpRupees: mrp.mrp,
    firstReceiptOn: receipt.iso,
    styleColourFirstReceiptOn: receipt.iso,
    quantities,
  };
}

function applyStyleColourRules(lines: ClassifiedLine[]): void {
  const groups = new Map<string, ClassifiedLine[]>();
  for (const line of lines) {
    if (line.outcome === "skipped" || !line.styleCode || !line.colour) continue;
    const key = `${line.styleCode}|${line.colour}`;
    const group = groups.get(key) ?? [];
    group.push(line);
    groups.set(key, group);
  }

  for (const group of groups.values()) {
    const winnerMrp = group.find((line) => line.mrpRupees != null && line.mrpRupees > 0)?.mrpRupees ?? null;
    const earliest = group
      .map((line) => line.firstReceiptOn)
      .filter((date): date is string => date != null)
      .sort()[0] ?? null;

    for (const line of group) {
      line.styleColourFirstReceiptOn = earliest;
      if (winnerMrp == null || line.mrpRupees === winnerMrp) continue;
      const previous = line.mrpRupees == null ? "blank" : String(line.mrpRupees);
      line.corrections.push(
        `MRP ${previous} differs from ${winnerMrp} on the same style and colour. ${winnerMrp} was kept, because MRP is per style and colour.`,
      );
      line.mrpRupees = winnerMrp;
      if (line.outcome === "loaded") line.outcome = "corrected";
    }
  }
}

export function classifyStockDump(rows: SourceRow[]): ClassifiedLine[] {
  const lines = rows.map(classifyRow);
  applyStyleColourRules(lines);
  return lines;
}

export function summarise(lines: ClassifiedLine[]) {
  const loadedRows = lines.filter((line) => line.outcome === "loaded").length;
  const correctedRows = lines.filter((line) => line.outcome === "corrected").length;
  const skippedRows = lines.filter((line) => line.outcome === "skipped").length;
  const openingPieces = lines.reduce(
    (sum, line) => sum + line.quantities.reduce((inner, qty) => inner + qty.pieces, 0),
    0,
  );
  return {
    totalRows: lines.length,
    loadedRows,
    correctedRows,
    skippedRows,
    openingPieces,
    warnings: FILE_WARNINGS,
  };
}
