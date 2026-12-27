
import { Prisma } from "@prisma/client";
import type { Application } from "express";
import { prisma } from "../../lib/prisma";
import { safePublishStockUpdated } from "../../socket";
import { COMPANY_CODE } from "./stock-dump.rules";
import type {
  ItemDraft,
  OpeningMovementDraft,
  StockDumpWriter,
} from "./stock-dump.types";

function sameMovement(
  existing: {
    companyId: string;
    item: string;
    site: string;
    quantity: number;
    movementType: string;
    sourceKey: string | null;
    actor: string;
    createdAt: Date;
  },
  expected: OpeningMovementDraft,
): boolean {
  return (
    existing.companyId === expected.companyId &&
    existing.item === expected.item &&
    existing.site === expected.site &&
    existing.quantity === expected.quantity &&
    existing.movementType === "OPENING_IMPORT" &&
    existing.sourceKey === expected.sourceKey &&
    existing.createdAt.getTime() === expected.occurredAt.getTime()
  );
}

export function createPrismaStockDumpWriter(
  companyId: string,
  app?: Application,
): StockDumpWriter {
  if (!companyId.trim()) {
    throw new Error("A company ID is required.");
  }

  return {
    async upsertItem(item: ItemDraft) {
      if (item.companyId !== companyId) {
        throw new Error("Import item belongs to a different company.");
      }

      const saved = await prisma.item.upsert({
        where: {
          companyId_skuCode: {
            companyId,
            skuCode: item.skuCode,
          },
        },
        create: {
          companyId,
          skuCode: item.skuCode,
          styleCode: item.styleCode,
          colour: item.colour,
          size: item.size,
        },
        update: {},
        select: {
          id: true,
          styleCode: true,
          colour: true,
          size: true,
        },
      });

      if (
        saved.styleCode !== item.styleCode ||
        saved.colour !== item.colour ||
        saved.size !== item.size
      ) {
        throw new Error(`Conflicting item data for SKU ${item.skuCode}.`);
      }

      return { id: saved.id };
    },

    async ensureOpeningMovement(movement: OpeningMovementDraft) {
      if (movement.companyId !== companyId) {
        throw new Error("Import movement belongs to a different company.");
      }

      if (
        !Number.isInteger(movement.quantity) ||
        movement.quantity <= 0 ||
        !movement.sourceKey.trim()
      ) {
        throw new Error("Invalid opening movement.");
      }

      const where = {
        companyId_sourceKey: {
          companyId,
          sourceKey: movement.sourceKey,
        },
      };

      const existing = await prisma.movement.findUnique({ where });

      if (existing) {
        if (!sameMovement(existing, movement)) {
          throw new Error(
            `Conflicting opening movement for source key ${movement.sourceKey}.`,
          );
        }
        return "exists";
      }

      try {
        await prisma.movement.create({
          data: {
            companyId,
            item: movement.item,
            site: movement.site,
            quantity: movement.quantity,
            movementType: "OPENING_IMPORT",
            sourceKey: movement.sourceKey,
            actor: movement.actor,
            createdAt: movement.occurredAt,
          },
        });
        if (app) {
          await safePublishStockUpdated(app, companyId, movement.item, movement.site);
        }

        return "created";
      } catch (error) {
        if (
          error instanceof Prisma.PrismaClientKnownRequestError &&
          error.code === "P2002"
        ) {
          const raced = await prisma.movement.findUnique({ where });

          if (raced && sameMovement(raced, movement)) {
            return "exists";
          }

          throw new Error(
            `Conflicting opening movement for source key ${movement.sourceKey}.`,
          );
        }

        throw error;
      }
    },
  };
}

/**
 * Confirms that the selected tenant is the existing active KASHVI company.
 * This function never creates or reactivates a company.
 */
export async function verifyKashviCompany(companyId: string): Promise<boolean> {
  const company = await prisma.company.findUnique({
    where: { id: companyId },
    select: {
      code: true,
      deletedAt: true,
      activatedAt: true,
    },
  });

  return (
    company?.code === COMPANY_CODE &&
    company.deletedAt === null &&
    company.activatedAt !== null
  );
}
