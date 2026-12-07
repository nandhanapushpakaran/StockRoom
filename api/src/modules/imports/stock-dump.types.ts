import type { SiteColumn } from "./stock-dump.rules";

export type RowOutcome = "loaded" | "corrected" | "skipped";

export interface SourceRow {
  lineNumber: number;
  styleCd: string;
  desc: string;
  clr: string;
  sz: string;
  season: string;
  mrp: string;
  quantities: Record<SiteColumn, string>;
  supp: string;
  rcptDt: string;
}

export interface SiteQuantity {
  siteCode: SiteColumn;
  pieces: number;
}

export interface ClassifiedLine {
  lineNumber: number;
  outcome: RowOutcome;
  reason: string | null;
  corrections: string[];
  rawStyle: string;
  skuCode: string | null;
  styleCode: string | null;
  styleName: string | null;
  colour: string | null;
  size: string | null;
  season: string | null;
  supplierName: string | null;
  mrpRupees: number | null;
  firstReceiptOn: string | null;
  /** Earliest receipt of this style and colour anywhere in the file. */
  styleColourFirstReceiptOn: string | null;
  quantities: SiteQuantity[];
}

export interface StockDumpReport {
  fileName: string;
  fileDigest: string;
  totalRows: number;
  loadedRows: number;
  correctedRows: number;
  skippedRows: number;
  openingPieces: number;
  warnings: string[];
  lines: ClassifiedLine[];
}

export interface ItemDraft {
  companyId: string;
  skuCode: string;
  styleCode: string;
  styleName: string;
  colour: string;
  size: string;
  season: string | null;
  supplierName: string | null;
  mrpRupees: number | null;
  firstReceiptOn: string | null;
}

export interface OpeningMovementDraft {
  companyId: string;
  itemId: string;
  locationId: string;
  siteCode: SiteColumn;
  quantity: number;
  sourceKey: string;
  actorStaffId: string;
  occurredAt: Date;
  lineNumber: number;
}

export interface StockDumpWriter {
  ensureCompany(): Promise<{ id: string }>;
  ensureSites(): Promise<Record<SiteColumn, { locationId: string }>>;
  ensureActor(companyId: string): Promise<{ id: string }>;
  upsertItem(item: ItemDraft): Promise<{ id: string }>;
  ensureOpeningMovement(
    movement: OpeningMovementDraft,
  ): Promise<"created" | "exists">;
  saveReport(companyId: string, report: StockDumpReport): Promise<void>;
}
