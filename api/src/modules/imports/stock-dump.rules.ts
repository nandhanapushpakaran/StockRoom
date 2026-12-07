/**
 * Rules for KASHVI_STOCK_DUMP_18NOV.xlsx.
 *
 * Every data row is loaded as received, loaded with a stated correction,
 * or left out with a reason. Stock is kept in pieces. A SKU is one style,
 * one colour and one size, and the item code is unique per company.
 *
 * Still open with the client, so the load does not guess:
 * - Open point 5: some Palda quantities may be sets, not pieces. They are
 *   stored as pieces until Mr. Sheikh marks which rows are sets.
 * - Open point 6: sizes 38, 40, 42 and 44 stay separate from S, M, L, XL.
 * - S1–S5 are five stores. The file does not name them.
 */

export const COMPANY_CODE = "KASHVI";
export const COMPANY_NAME = "Kashvi Apparel Retail";
export const STOCK_DUMP_FILE = "KASHVI_STOCK_DUMP_18NOV.xlsx";
export const DUMP_SOURCE = "KASHVI_STOCK_DUMP_18NOV";
export const DUMP_AS_OF = "2026-11-18";

export const IMPORT_ACTOR_EMAIL = "carga-inicial@kashvi.local";
export const IMPORT_ACTOR_NAME = "Carga inicial";

export const SITE_COLUMNS = ["S1", "S2", "S3", "S4", "S5", "OUT", "GDN"] as const;
export type SiteColumn = (typeof SITE_COLUMNS)[number];

export const SITES: Record<
  SiteColumn,
  { name: string; type: "STORE" | "WAREHOUSE"; isOutlet: boolean }
> = {
  S1: { name: "Store S1", type: "STORE", isOutlet: false },
  S2: { name: "Store S2", type: "STORE", isOutlet: false },
  S3: { name: "Store S3", type: "STORE", isOutlet: false },
  S4: { name: "Store S4", type: "STORE", isOutlet: false },
  S5: { name: "Store S5", type: "STORE", isOutlet: false },
  OUT: { name: "Dewas Naka outlet", type: "STORE", isOutlet: true },
  GDN: { name: "Palda godown", type: "WAREHOUSE", isOutlet: false },
};

export const AVAILABLE_LOCATION_CODE = "AVAILABLE";

const COLOUR_ALIASES: Record<string, string> = {
  PCH: "Peach",
  PEACH: "Peach",
  GRY: "Grey",
  GRAY: "Grey",
  GREY: "Grey",
  PINK: "Pink",
  PNK: "Pink",
  "BABY PINK": "Baby Pink",
  TL: "Teal",
  TEEL: "Teal",
  TEAL: "Teal",
  MUSTERED: "Mustard",
  MUS: "Mustard",
  MUSTARD: "Mustard",
  GREEN: "Green",
  GRN: "Green",
  BLK: "Black",
  BLACK: "Black",
  "BOTTLE GREEN": "Bottle Green",
  CREAM: "Cream",
  OW: "Off White",
  OFFWHITE: "Off White",
  "OFF WHITE": "Off White",
  MAROON: "Maroon",
  MEHROON: "Maroon",
  MRN: "Maroon",
  NVY: "Navy Blue",
  NAVY: "Navy Blue",
  "N.BLUE": "Navy Blue",
  "N. BLUE": "Navy Blue",
  "NAVY BLUE": "Navy Blue",
  WINE: "Wine",
};

const SIZE_ALIASES: Record<string, string> = {
  S: "S",
  M: "M",
  L: "L",
  XL: "XL",
  XXL: "XXL",
  "2XL": "XXL",
  "38": "38",
  "40": "40",
  "42": "42",
  "44": "44",
  FREE: "FS",
  "F/S": "FS",
  FS: "FS",
  "FREE SIZE": "FS",
};

const SEASON_ALIASES: Record<string, string> = {
  FEST26: "FEST26",
  "FEST-26": "FEST26",
  "FESTIVE 26": "FEST26",
  FESTIVE26: "FEST26",
  AW26: "AW26",
  "AW 26": "AW26",
  "AUTUMN 26": "AW26",
  AUTUMN26: "AW26",
  SS26: "SS26",
  SUMMER26: "SS26",
  "SUMMER 26": "SS26",
  FEST25: "FEST25",
  "FESTIVE 25": "FEST25",
  FESTIVE25: "FEST25",
  "2024": "2024",
  OLD: "OLD",
};

const SUPPLIER_ALIASES: Record<string, string> = {
  "MALWA ETHNICS PVT": "Malwa Ethnic Wear",
  "MALWA ETHNIC": "Malwa Ethnic Wear",
  "MALWA ETHNIC WEAR": "Malwa Ethnic Wear",
  "KOLKATA SAREE DEPO": "Kolkata Saree Depot",
  "KOLKATA SAREE DEPOT": "Kolkata Saree Depot",
  "K.S.DEPOT": "Kolkata Saree Depot",
  "K.S. DEPOT": "Kolkata Saree Depot",
  "SURAT TEXTILES": "Surat Textile Hub",
  "SURAT TEX HUB": "Surat Textile Hub",
  "SURAT TEXTILE HUB": "Surat Textile Hub",
  "SHREE BALAJI GARMENTS": "Shree Balaji Garments",
  "SHRI BALAJI GARMENT": "Shree Balaji Garments",
  "S.B.GARMENTS": "Shree Balaji Garments",
  "S.B. GARMENTS": "Shree Balaji Garments",
  "JAIPUR PRINT HOUSE": "Jaipur Print House",
  JPH: "Jaipur Print House",
  "JAIPUR PRINTS": "Jaipur Print House",
};

export function canonicalKey(value: string): string {
  return value.trim().toUpperCase().replace(/\s+/g, " ");
}

export function lookupAlias(
  table: Record<string, string>,
  raw: string,
): string | null {
  const key = canonicalKey(raw);
  if (!key) return null;
  return table[key] ?? null;
}

export function canonicalColour(raw: string): string | null {
  return lookupAlias(COLOUR_ALIASES, raw);
}

export function canonicalSize(raw: string): string | null {
  return lookupAlias(SIZE_ALIASES, raw);
}

export function canonicalSeason(raw: string): string | null {
  return lookupAlias(SEASON_ALIASES, raw);
}

export function canonicalSupplier(raw: string): string | null {
  return lookupAlias(SUPPLIER_ALIASES, raw);
}

/** Longest phrases first so "Baby Pink" wins over "Pink". */
const DESCRIPTION_COLOURS: { pattern: RegExp; canonical: string }[] = [
  { pattern: /\bBABY\s+PINK\b/i, canonical: "Baby Pink" },
  { pattern: /\bBOTTLE\s+GREEN\b/i, canonical: "Bottle Green" },
  { pattern: /\bNAVY\s+BLUE\b/i, canonical: "Navy Blue" },
  { pattern: /\bN\.?\s*BLUE\b/i, canonical: "Navy Blue" },
  { pattern: /\bOFF\s*WHITE\b/i, canonical: "Off White" },
  { pattern: /\bMEHROON\b/i, canonical: "Maroon" },
  { pattern: /\bMAROON\b/i, canonical: "Maroon" },
  { pattern: /\bMUSTERED\b/i, canonical: "Mustard" },
  { pattern: /\bMUSTARD\b/i, canonical: "Mustard" },
  { pattern: /\bPEACH\b/i, canonical: "Peach" },
  { pattern: /\bBLACK\b/i, canonical: "Black" },
  { pattern: /\bGREEN\b/i, canonical: "Green" },
  { pattern: /\bGREY\b/i, canonical: "Grey" },
  { pattern: /\bGRAY\b/i, canonical: "Grey" },
  { pattern: /\bPINK\b/i, canonical: "Pink" },
  { pattern: /\bTEAL\b/i, canonical: "Teal" },
  { pattern: /\bTEEL\b/i, canonical: "Teal" },
  { pattern: /\bCREAM\b/i, canonical: "Cream" },
  { pattern: /\bWINE\b/i, canonical: "Wine" },
  { pattern: /\bNAVY\b/i, canonical: "Navy Blue" },
];

export function colourFromDescription(description: string): string | null {
  const found = new Set<string>();
  for (const entry of DESCRIPTION_COLOURS) {
    if (entry.pattern.test(description)) found.add(entry.canonical);
  }
  if (found.size !== 1) return null;
  return [...found][0] ?? null;
}

export function skuCodeFor(styleCode: string, colour: string, size: string): string {
  const colourSlug = colour
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, "-")
    .replace(/^-|-$/g, "");
  return `${styleCode}-${colourSlug}-${size}`;
}

export function parseStyleCode(raw: string): { styleCode: string; suffix: string } | null {
  const compact = canonicalKey(raw);
  const match = compact.match(/^([A-Z]{2,4})[\s-]*(\d{2,6})(?:[\s-]+(.+))?$/);
  if (!match) return null;
  const styleCode = `${match[1]}-${match[2]}`;
  const suffix = (match[3] ?? "").trim();
  return { styleCode, suffix };
}

export function styleAlreadyCanonical(raw: string, styleCode: string): boolean {
  return raw.trim() === styleCode;
}

export const FILE_WARNINGS = [
  "Palda (GDN) quantities were loaded as pieces. Open point 5 is still open: Mr. Sheikh has not said which godown figures are sets. Where the old file stored a set, the piece count will be short.",
  "Sizes 38, 40, 42 and 44 were kept separate from S, M, L and XL. Open point 6 is still open with Ms. Solanki.",
  "Columns S1 to S5 were loaded as five stores. The file does not give their names.",
];
