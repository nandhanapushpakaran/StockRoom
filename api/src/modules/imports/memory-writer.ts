import type { SiteColumn } from "./stock-dump.rules";
import { SITE_COLUMNS } from "./stock-dump.rules";
import type {
  ItemDraft,
  OpeningMovementDraft,
  StockDumpReport,
  StockDumpWriter,
} from "./stock-dump.types";

export interface MemorySnapshot {
  items: number;
  movements: number;
  pieces: number;
  batches: number;
}

export function createMemoryWriter(): StockDumpWriter & {
  snapshot(): MemorySnapshot;
  movements(): OpeningMovementDraft[];
} {
  const items = new Map<string, ItemDraft & { id: string }>();
  const movements = new Map<string, OpeningMovementDraft>();
  const batches = new Map<string, StockDumpReport>();
  const companyId = "company-kashvi";

  return {
    snapshot() {
      const pieces = [...movements.values()].reduce((sum, movement) => sum + movement.quantity, 0);
      return {
        items: items.size,
        movements: movements.size,
        pieces,
        batches: batches.size,
      };
    },
    movements() {
      return [...movements.values()];
    },
    async ensureCompany() {
      return { id: companyId };
    },
    async ensureSites() {
      const sites = {} as Record<SiteColumn, { locationId: string }>;
      for (const code of SITE_COLUMNS) {
        sites[code] = { locationId: `loc-${code}` };
      }
      return sites;
    },
    async ensureActor() {
      return { id: "staff-opening" };
    },
    async upsertItem(item) {
      const key = `${item.companyId}:${item.skuCode}`;
      const existing = items.get(key);
      if (existing) return { id: existing.id };
      const id = `item-${items.size + 1}`;
      items.set(key, { ...item, id });
      return { id };
    },
    async ensureOpeningMovement(movement) {
      if (movement.quantity <= 0) {
        throw new Error("Opening stock only records a positive number of pieces.");
      }
      if (movements.has(movement.sourceKey)) return "exists";
      movements.set(movement.sourceKey, movement);
      return "created";
    },
    async saveReport(_companyId, report) {
      batches.set(report.fileDigest, report);
    },
  };
}
