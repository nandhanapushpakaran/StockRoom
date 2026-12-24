-- This feature migration must not repair or assign tenant ownership to the
-- historical Movement ledger. Reconcile the database baseline separately.
DO $stock_count_preflight$
DECLARE
    missing_columns TEXT;
BEGIN
    IF to_regclass('"Movement"') IS NULL THEN
        RAISE EXCEPTION
            'Cannot add StockCount: Movement table is missing; reconcile the database baseline first';
    END IF;

    SELECT string_agg(required.column_name, ', ')
    INTO missing_columns
    FROM (VALUES ('companyId'), ('movementType'), ('reference')) AS required(column_name)
    WHERE NOT EXISTS (
        SELECT 1
        FROM pg_attribute
        WHERE attrelid = to_regclass('"Movement"')
          AND attname = required.column_name
          AND attnum > 0
          AND NOT attisdropped
    );

    IF missing_columns IS NOT NULL THEN
        RAISE EXCEPTION
            'Cannot add StockCount: Movement is missing required columns (%); reconcile the database baseline first',
            missing_columns;
    END IF;

    IF EXISTS (
        SELECT 1
        FROM pg_attribute
        WHERE attrelid = to_regclass('"Movement"')
          AND attname = 'companyId'
          AND attnum > 0
          AND NOT attisdropped
          AND NOT attnotnull
    ) THEN
        RAISE EXCEPTION
            'Cannot add StockCount: Movement.companyId must be NOT NULL; reconcile and verify tenant ownership first';
    END IF;
END
$stock_count_preflight$;

CREATE TYPE "StockCountStatus" AS ENUM (
    'PENDING_APPROVAL',
    'APPROVED',
    'NO_DIFFERENCE'
);

CREATE TABLE "StockCount" (
    "id" TEXT NOT NULL,
    "companyId" TEXT NOT NULL,
    "item" TEXT NOT NULL,
    "site" TEXT NOT NULL,
    "countedQuantity" INTEGER NOT NULL,
    "systemQuantity" INTEGER NOT NULL,
    "difference" INTEGER NOT NULL,
    "status" "StockCountStatus" NOT NULL DEFAULT 'PENDING_APPROVAL',
    "actor" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "approvedAt" TIMESTAMP(3),
    "approvedBy" TEXT,
    CONSTRAINT "StockCount_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "StockCount_companyId_status_idx"
ON "StockCount"("companyId", "status");

CREATE INDEX "StockCount_companyId_item_site_idx"
ON "StockCount"("companyId", "item", "site");