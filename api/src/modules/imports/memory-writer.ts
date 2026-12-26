
import type {
  ItemDraft,
  OpeningMovementDraft,
  StockDumpWriter,
} from "./stock-dump.types";

export interface MemorySnapshot {
  items: number;
  movements: number;
  pieces: number;
}

export function createMemoryWriter(): StockDumpWriter & {
  snapshot(): MemorySnapshot;
  movements(): OpeningMovementDraft[];
} {
  const items = new Map<string, ItemDraft & { id: string }>();
  const movements = new Map<string, OpeningMovementDraft>();

  return {
    snapshot() {
      const pieces = [...movements.values()].reduce(
        (sum, movement) => sum + movement.quantity,
        0,
      );

      return {
        items: items.size,
        movements: movements.size,
        pieces,
      };
    },

    movements() {
      return [...movements.values()];
    },

    async upsertItem(item) {
      const key = `${item.companyId}:${item.skuCode}`;
      const existing = items.get(key);

      if (existing) {
        if (
          existing.styleCode !== item.styleCode ||
          existing.colour !== item.colour ||
          existing.size !== item.size
        ) {
          throw new Error(`Conflicting item data for SKU ${item.skuCode}.`);
        }

        return { id: existing.id };
      }

      const id = `item-${items.size + 1}`;
      items.set(key, { ...item, id });

      return { id };
    },

    async ensureOpeningMovement(movement) {
      if (
        !Number.isInteger(movement.quantity) ||
        movement.quantity <= 0 ||
        !movement.sourceKey.trim()
      ) {
        throw new Error("Invalid opening movement.");
      }

      const key = `${movement.companyId}:${movement.sourceKey}`;
      const existing = movements.get(key);

      if (existing) {
        const sameMovement =
          existing.companyId === movement.companyId &&
          existing.item === movement.item &&
          existing.site === movement.site &&
          existing.quantity === movement.quantity &&
          existing.occurredAt.getTime() === movement.occurredAt.getTime();

        if (!sameMovement) {
          throw new Error(
            `Conflicting opening movement for source key ${movement.sourceKey}.`,
          );
        }

        return "exists";
      }

      movements.set(key, movement);
      return "created";
    },
  };
}
