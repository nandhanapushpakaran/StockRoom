
import {
  canonicalColour,
  canonicalSeason,
  canonicalSize,
  canonicalSupplier,
  colourFromDescription,
  parseStyleCode,
  skuCodeFor,
  styleAlreadyCanonical,
  SITE_COLUMNS,
  type SiteColumn,
} from "./stock-dump.rules";
import type {
  ClassifiedLine,
  SourceRow,
} from "./stock-dump.types";

function blankToNull(value: string | null | undefined): string | null {
  const trimmed = value?.trim();
  return trimmed ? trimmed : null;
}

function parseMrp(
  value: string,
): { value: number | null; correction: string | null } {
  const trimmed = value.trim();

  if (!trimmed || /^(?:0|0\/-|-)$/.test(trimmed)) {
    return {
      value: null,
      correction: trimmed ? "MRP is zero." : "MRP is blank.",
    };
  }

  const cleaned = trimmed
    .replace(/\/-$/, "")
    .replace(/,/g, "")
    .replace(/^rs\.?\s*/i, "")
    .trim();

  if (!/^\d+(?:\.\d{1,2})?$/.test(cleaned)) {
    return { value: null, correction: `Unusable MRP value: ${trimmed}.` };
  }

  const amount = Number(cleaned);

  if (!Number.isFinite(amount) || amount <= 0) {
    return { value: null, correction: `Unusable MRP value: ${trimmed}.` };
  }

  return { value: amount, correction: null };
}

function parseReceiptDate(
  value: string,
): { value: string | null; correction: string | null } {
  const trimmed = value.trim();

  if (!trimmed) {
    return { value: null, correction: "Receipt date is blank." };
  }

  const match = trimmed.match(
    /^(\d{1,2})[-/](\d{1,2})[-/](\d{2}|\d{4})$/,
  );

  if (!match) {
    return {
      value: null,
      correction: `Unusable receipt date: ${trimmed}.`,
    };
  }

  const day = Number(match[1]);
  const month = Number(match[2]);
  let year = Number(match[3]);

  if (match[3].length === 2) {
    year += year <= 49 ? 2000 : 1900;
  }

  const date = new Date(Date.UTC(year, month - 1, day));

  if (
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month - 1 ||
    date.getUTCDate() !== day
  ) {
    return {
      value: null,
      correction: `Invalid receipt date: ${trimmed}.`,
    };
  }

  return {
    value: `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`,
    correction: null,
  };
}

function skipped(row: SourceRow, reason: string): ClassifiedLine {
  return {
    lineNumber: row.lineNumber,
    outcome: "skipped",
    reason,
    corrections: [],
    rawStyle: row.styleCd,
    skuCode: null,
    styleCode: null,
    styleName: null,
    colour: null,
    size: null,
    season: null,
    supplierName: null,
    mrpRupees: null,
    firstReceiptOn: null,
    styleColourFirstReceiptOn: null,
    quantities: [],
  };
}

export function classifyRow(row: SourceRow): ClassifiedLine {
  const corrections: string[] = [];
  const parsedStyle = parseStyleCode(row.styleCd);

  if (!parsedStyle) {
    return skipped(row, "Style code could not be recognised.");
  }

  const { styleCode, suffix } = parsedStyle;
  if (!styleAlreadyCanonical(row.styleCd, styleCode)) {
    corrections.push(`Style code normalised to ${styleCode}.`);
  }
  const columnSizeRaw = blankToNull(row.sz);
  const suffixRaw = blankToNull(suffix);

  const columnSize = columnSizeRaw
    ? canonicalSize(columnSizeRaw)
    : null;

  const suffixSize = suffixRaw
    ? canonicalSize(suffixRaw)
    : null;

  let size: string | null = columnSize;
  if (columnSizeRaw && columnSize && columnSizeRaw.trim() !== columnSize) {
    corrections.push(`Size normalised to ${columnSize}.`);
  }

  if (columnSize && suffixSize && columnSize !== suffixSize) {
    return skipped(row, "Style-code size conflicts with size column.");
  }

  if (!columnSize && suffixSize) {
    size = suffixSize;
    corrections.push("Size taken from style-code suffix.");
  } else if (!columnSize && !suffixSize) {
    return skipped(row, "No recognised size found.");
  } else if (suffixRaw && !suffixSize) {
    corrections.push("Style-code suffix is not a size and was removed.");
  }

  if (!size) {
    return skipped(row, "No usable size found.");
  }

  const rawColour = blankToNull(row.clr);
  let colour: string | null = rawColour
    ? canonicalColour(rawColour)
    : null;

  if (rawColour && !colour) {
    colour = rawColour;
    corrections.push(`Unrecognised colour retained: ${rawColour}.`);
  } else if (rawColour && colour && rawColour.trim() !== colour) {
    corrections.push(`Colour normalised to ${colour}.`);
  }

  if (!colour) {
    colour = colourFromDescription(row.desc);

    if (colour) {
      corrections.push("Colour inferred from description.");
    }
  }

  if (!colour) {
    return skipped(row, "Colour is blank or unusable.");
  }

  const rawSeason = blankToNull(row.season);
  const canonicalSeasonValue = rawSeason
    ? canonicalSeason(rawSeason)
    : null;

  if (rawSeason && !canonicalSeasonValue) {
    corrections.push(`Unrecognised season retained: ${rawSeason}.`);
  } else if (!rawSeason) {
    corrections.push("Season is blank.");
  }

  const rawSupplier = blankToNull(row.supp);
  const canonicalSupplierValue = rawSupplier
    ? canonicalSupplier(rawSupplier)
    : null;

  if (rawSupplier && !canonicalSupplierValue) {
    corrections.push(`Unrecognised supplier retained: ${rawSupplier}.`);
  } else if (!rawSupplier) {
    corrections.push("Supplier is blank.");
  }

  const mrp = parseMrp(row.mrp);
  if (mrp.correction) corrections.push(mrp.correction);

  const receiptDate = parseReceiptDate(row.rcptDt);
  if (receiptDate.correction) corrections.push(receiptDate.correction);

  const quantities: ClassifiedLine["quantities"] = [];

  for (const siteCode of SITE_COLUMNS) {
    const rawQuantity = row.quantities[siteCode]?.trim();

    if (!rawQuantity || Number(rawQuantity) === 0) continue;

    const pieces = Number(rawQuantity);

    if (!Number.isInteger(pieces)) {
      corrections.push(`Invalid quantity at ${siteCode} omitted.`);
      continue;
    }

    if (pieces < 0) {
      corrections.push(`Negative quantity ${pieces} at ${siteCode} omitted.`);
      continue;
    }

    quantities.push({ siteCode, pieces });
  }

  return {
    lineNumber: row.lineNumber,
    outcome: corrections.length ? "corrected" : "loaded",
    reason: null,
    corrections,
    rawStyle: row.styleCd,
    skuCode: skuCodeFor(styleCode, colour, size),
    styleCode,
    styleName: blankToNull(row.desc) ?? styleCode,
    colour,
    size,
    season: canonicalSeasonValue ?? rawSeason,
    supplierName: canonicalSupplierValue ?? rawSupplier,
    mrpRupees: mrp.value,
    firstReceiptOn: receiptDate.value,
    styleColourFirstReceiptOn: receiptDate.value,
    quantities,
  };
}

function applyStyleColourRules(lines: ClassifiedLine[]): void {
  const groups = new Map<string, ClassifiedLine[]>();

  for (const line of lines) {
    if (line.outcome === "skipped" || !line.styleCode || !line.colour) {
      continue;
    }

    const key = `${line.styleCode}|${line.colour.toLowerCase()}`;
    const group = groups.get(key) ?? [];
    group.push(line);
    groups.set(key, group);
  }

  for (const group of groups.values()) {
    const canonicalMrp =
      group.find((line) => line.mrpRupees !== null)?.mrpRupees ?? null;

    const receiptDates = group
      .map((line) => line.firstReceiptOn)
      .filter((date): date is string => date !== null)
      .sort();

    const earliestReceipt = receiptDates[0] ?? null;

    for (const line of group) {
      if (canonicalMrp !== null && line.mrpRupees !== canonicalMrp) {
        line.mrpRupees = canonicalMrp;
        line.corrections.push(
          `MRP aligned to first usable style-colour MRP; ${canonicalMrp} was kept.`,
        );
      }

      line.styleColourFirstReceiptOn = earliestReceipt;

      if (line.corrections.length && line.outcome === "loaded") {
        line.outcome = "corrected";
      }
    }
  }
}

function removeDuplicateSiteQuantities(lines: ClassifiedLine[]): void {
  const occurrences = new Map<string, ClassifiedLine[]>();

  for (const line of lines) {
    if (line.outcome === "skipped" || !line.skuCode) continue;

    for (const quantity of line.quantities) {
      const key = `${line.skuCode}|${quantity.siteCode}`;
      const matchingLines = occurrences.get(key) ?? [];

      matchingLines.push(line);
      occurrences.set(key, matchingLines);
    }
  }

  for (const [key, matchingLines] of occurrences) {
    if (matchingLines.length < 2) continue;

    const separatorIndex = key.lastIndexOf("|");
    const skuCode = key.slice(0, separatorIndex);
    const siteCode = key.slice(separatorIndex + 1);

    for (const line of matchingLines) {
      line.quantities = line.quantities.filter(
        (quantity) => quantity.siteCode !== siteCode,
      );

      line.corrections.push(
        `Duplicate stock entry for ${skuCode} at ${siteCode}; quantity excluded pending manual review.`,
      );

      if (line.outcome === "loaded") {
        line.outcome = "corrected";
      }
    }
  }
}

export function classifyStockDump(rows: SourceRow[]): ClassifiedLine[] {
  const lines = rows.map(classifyRow);

  applyStyleColourRules(lines);
  removeDuplicateSiteQuantities(lines);

  return lines;
}

export function summarise(
  lines: ClassifiedLine[],
): {
  totalRows: number;
  loadedRows: number;
  correctedRows: number;
  skippedRows: number;
  openingPieces: number;
} {
  const loadedRows = lines.filter((line) => line.outcome === "loaded").length;
  const correctedRows = lines.filter(
    (line) => line.outcome === "corrected",
  ).length;
  const skippedRows = lines.filter(
    (line) => line.outcome === "skipped",
  ).length;

  const openingPieces = lines.reduce(
    (total, line) =>
      total +
      line.quantities.reduce(
        (sum, quantity) => sum + quantity.pieces,
        0,
      ),
    0,
  );

  return {
    totalRows: lines.length,
    loadedRows,
    correctedRows,
    skippedRows,
    openingPieces,
  };
}
