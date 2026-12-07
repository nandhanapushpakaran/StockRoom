import { MovementType, PrismaClient, StaffRole } from "@prisma/client";
import {
  AVAILABLE_LOCATION_CODE,
  COMPANY_CODE,
  COMPANY_NAME,
  IMPORT_ACTOR_EMAIL,
  IMPORT_ACTOR_NAME,
  SITES,
  SITE_COLUMNS,
} from "./stock-dump.rules";
import type { SiteColumn } from "./stock-dump.rules";
import type { StockDumpReport, StockDumpWriter } from "./stock-dump.types";

let prisma: PrismaClient | null = null;

export function getPrisma(): PrismaClient {
  if (!prisma) prisma = new PrismaClient();
  return prisma;
}

export function createPrismaStockDumpWriter(client: PrismaClient = getPrisma()): StockDumpWriter {
  return {
    async ensureCompany() {
      const company = await client.company.upsert({
        where: { code: COMPANY_CODE },
        create: { code: COMPANY_CODE, name: COMPANY_NAME },
        update: {},
      });
      return { id: company.id };
    },

    async ensureSites() {
      const company = await client.company.findUniqueOrThrow({ where: { code: COMPANY_CODE } });
      const locations = {} as Record<SiteColumn, { locationId: string }>;

      for (const code of SITE_COLUMNS) {
        const siteDef = SITES[code];
        const site = await client.site.upsert({
          where: { companyId_code: { companyId: company.id, code } },
          create: {
            companyId: company.id,
            code,
            name: siteDef.name,
            type: siteDef.type,
            isOutlet: siteDef.isOutlet,
          },
          update: {},
        });
        const location = await client.location.upsert({
          where: {
            companyId_siteId_code: {
              companyId: company.id,
              siteId: site.id,
              code: AVAILABLE_LOCATION_CODE,
            },
          },
          create: {
            companyId: company.id,
            siteId: site.id,
            code: AVAILABLE_LOCATION_CODE,
            name: "Available",
          },
          update: {},
        });
        locations[code] = { locationId: location.id };
      }

      return locations;
    },

    async ensureActor(companyId) {
      const staff = await client.staff.upsert({
        where: { email: IMPORT_ACTOR_EMAIL },
        create: {
          companyId,
          name: IMPORT_ACTOR_NAME,
          email: IMPORT_ACTOR_EMAIL,
          role: StaffRole.ADMIN,
        },
        update: {},
      });
      return { id: staff.id };
    },

    async upsertItem(item) {
      const saved = await client.item.upsert({
        where: { companyId_skuCode: { companyId: item.companyId, skuCode: item.skuCode } },
        create: {
          companyId: item.companyId,
          skuCode: item.skuCode,
          styleCode: item.styleCode,
          styleName: item.styleName,
          colour: item.colour,
          size: item.size,
          season: item.season,
          supplierName: item.supplierName,
          mrpRupees: item.mrpRupees,
          firstReceiptOn: item.firstReceiptOn ? new Date(`${item.firstReceiptOn}T00:00:00.000Z`) : null,
        },
        update: {},
      });
      return { id: saved.id };
    },

    async ensureOpeningMovement(movement) {
      if (movement.quantity <= 0) {
        throw new Error("Opening stock only records a positive number of pieces.");
      }
      const existing = await client.movement.findUnique({
        where: {
          companyId_sourceKey: { companyId: movement.companyId, sourceKey: movement.sourceKey },
        },
        select: { id: true },
      });
      if (existing) return "exists";

      await client.movement.create({
        data: {
          companyId: movement.companyId,
          itemId: movement.itemId,
          toLocationId: movement.locationId,
          movementType: MovementType.OPENING,
          quantityDelta: movement.quantity,
          sourceKey: movement.sourceKey,
          reason: "Opening stock from the 18 Nov 2026 client file",
          actorStaffId: movement.actorStaffId,
          occurredAt: movement.occurredAt,
        },
      });
      return "created";
    },

    async saveReport(companyId, report) {
      await saveImportReport(client, companyId, report);
    },
  };
}

async function saveImportReport(client: PrismaClient, companyId: string, report: StockDumpReport) {
  const lineData = report.lines.map((line) => ({
    lineNumber: line.lineNumber,
    outcome: line.outcome.toUpperCase() as "LOADED" | "CORRECTED" | "SKIPPED",
    rawStyle: line.rawStyle,
    skuCode: line.skuCode,
    corrections: line.corrections,
    reason: line.reason,
  }));

  await client.importBatch.upsert({
    where: { companyId_fileDigest: { companyId, fileDigest: report.fileDigest } },
    create: {
      companyId,
      fileName: report.fileName,
      fileDigest: report.fileDigest,
      totalRows: report.totalRows,
      loadedRows: report.loadedRows,
      correctedRows: report.correctedRows,
      skippedRows: report.skippedRows,
      openingPieces: report.openingPieces,
      lines: { create: lineData },
    },
    update: {
      totalRows: report.totalRows,
      loadedRows: report.loadedRows,
      correctedRows: report.correctedRows,
      skippedRows: report.skippedRows,
      openingPieces: report.openingPieces,
      lines: { deleteMany: {}, create: lineData },
    },
  });
}
