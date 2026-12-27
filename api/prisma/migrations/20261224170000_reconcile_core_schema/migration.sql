-- Reconcile the original migrations with the current Prisma schema.
-- Never silently assign existing ledger records to a tenant.

DO $preflight$
BEGIN
    IF to_regclass('"Movement"') IS NULL THEN
        RAISE EXCEPTION
            'Expected Movement table from the initial migration.';
    END IF;

    IF EXISTS (SELECT 1 FROM "Movement") THEN
        RAISE EXCEPTION
            'Movement contains existing records. Review and assign tenant ownership before applying this migration.';
    END IF;

    IF to_regclass('"Company"') IS NOT NULL
       OR to_regclass('"Item"') IS NOT NULL
       OR to_regclass('"Hold"') IS NOT NULL THEN
        RAISE EXCEPTION
            'Core tables already exist. Inspect the database before applying this migration.';
    END IF;
END
$preflight$;

-- Create Company
CREATE TABLE "Company" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "code" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "Company_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "Company_code_key"
ON "Company"("code");

-- Create Item
CREATE TABLE "Item" (
    "id" TEXT NOT NULL,
    "companyId" TEXT NOT NULL,
    "skuCode" TEXT NOT NULL,
    "styleCode" TEXT NOT NULL,
    "colour" TEXT NOT NULL,
    "size" TEXT NOT NULL,
    "isSet" BOOLEAN NOT NULL DEFAULT false,
    "setRatio" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "Item_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "Item_companyId_skuCode_key"
ON "Item"("companyId", "skuCode");

CREATE INDEX "Item_companyId_styleCode_idx"
ON "Item"("companyId", "styleCode");

ALTER TABLE "Item"
ADD CONSTRAINT "Item_companyId_fkey"
FOREIGN KEY ("companyId") REFERENCES "Company"("id")
ON DELETE CASCADE ON UPDATE CASCADE;

-- Create Hold
CREATE TABLE "Hold" (
    "id" TEXT NOT NULL,
    "companyId" TEXT NOT NULL,
    "item" TEXT NOT NULL,
    "site" TEXT NOT NULL,
    "holdType" TEXT NOT NULL,
    "quantity" INTEGER NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'ACTIVE',
    "reference" TEXT NOT NULL,
    "actor" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "resolvedAt" TIMESTAMP(3),
    CONSTRAINT "Hold_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "Hold_companyId_item_site_status_idx"
ON "Hold"("companyId", "item", "site", "status");

ALTER TABLE "Hold"
ADD CONSTRAINT "Hold_companyId_fkey"
FOREIGN KEY ("companyId") REFERENCES "Company"("id")
ON DELETE CASCADE ON UPDATE CASCADE;

-- Complete the Movement ledger schema.
-- The preflight guarantees this historical table is empty.
ALTER TABLE "Movement"
ADD COLUMN "companyId" TEXT NOT NULL DEFAULT 'default-company',
ADD COLUMN "movementType" TEXT NOT NULL DEFAULT 'ADJUSTMENT',
ADD COLUMN "reference" TEXT;

CREATE INDEX "Movement_companyId_item_site_idx"
ON "Movement"("companyId", "item", "site");