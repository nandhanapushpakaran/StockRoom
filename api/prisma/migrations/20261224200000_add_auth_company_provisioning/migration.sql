BEGIN;

DO $company_provisioning_preflight$
DECLARE
    missing_tables TEXT;
    orphan_movements BIGINT;
    default_company_movements BIGINT;
    orphan_transfers BIGINT;
    orphan_stock_counts BIGINT;
    orphan_items BIGINT;
    orphan_holds BIGINT;
BEGIN
    SELECT string_agg(required.table_name, ', ')
    INTO missing_tables
    FROM (VALUES
        ('Company'),
        ('Movement'),
        ('Transfer'),
        ('StockCount'),
        ('Item'),
        ('Hold')
    ) AS required(table_name)
    WHERE to_regclass(format('%I', required.table_name)) IS NULL;

    IF missing_tables IS NOT NULL THEN
        RAISE EXCEPTION
            'Company provisioning migration requires existing tables: %',
            missing_tables;
    END IF;

    SELECT count(*) INTO orphan_movements
    FROM "Movement" record
    LEFT JOIN "Company" company ON company."id" = record."companyId"
    WHERE company."id" IS NULL;

    SELECT count(*) INTO default_company_movements
    FROM "Movement"
    WHERE "companyId" = 'default-company';

    SELECT count(*) INTO orphan_transfers
    FROM "Transfer" record
    LEFT JOIN "Company" company ON company."id" = record."companyId"
    WHERE company."id" IS NULL;

    SELECT count(*) INTO orphan_stock_counts
    FROM "StockCount" record
    LEFT JOIN "Company" company ON company."id" = record."companyId"
    WHERE company."id" IS NULL;

    SELECT count(*) INTO orphan_items
    FROM "Item" record
    LEFT JOIN "Company" company ON company."id" = record."companyId"
    WHERE company."id" IS NULL;

    SELECT count(*) INTO orphan_holds
    FROM "Hold" record
    LEFT JOIN "Company" company ON company."id" = record."companyId"
    WHERE company."id" IS NULL;

    IF orphan_movements > 0
       OR default_company_movements > 0
       OR orphan_transfers > 0
       OR orphan_stock_counts > 0
       OR orphan_items > 0
       OR orphan_holds > 0 THEN
        RAISE EXCEPTION
            'Company provisioning migration preflight failed: % orphan Movement row(s), % Movement row(s) using default-company, % orphan Transfer row(s), % orphan StockCount row(s), % orphan Item row(s), and % orphan Hold row(s). Review and explicitly resolve tenant ownership before retrying; no records were changed.',
            orphan_movements,
            default_company_movements,
            orphan_transfers,
            orphan_stock_counts,
            orphan_items,
            orphan_holds;
    END IF;
END
$company_provisioning_preflight$;

CREATE TYPE "PlatformRole" AS ENUM ('PLATFORM_ADMIN');
CREATE TYPE "CompanyRole" AS ENUM ('OWNER', 'ADMIN', 'MEMBER');
CREATE TYPE "InvitationPurpose" AS ENUM ('INITIAL_OWNER', 'MEMBER');

ALTER TABLE "Company"
ADD COLUMN "deletedAt" TIMESTAMP(3),
ADD COLUMN "activatedAt" TIMESTAMP(3);

CREATE TABLE "User" (
    "id" TEXT NOT NULL,
    "email" TEXT NOT NULL,
    "passwordHash" TEXT NOT NULL,
    "platformRole" "PlatformRole",
    "disabledAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "User_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "User_email_canonical_check"
        CHECK ("email" = lower(regexp_replace("email", '^[[:space:]]+|[[:space:]]+$', '', 'g'))),
    CONSTRAINT "User_email_nonempty_check"
        CHECK ("email" <> '')
);

CREATE UNIQUE INDEX "User_email_key" ON "User"("email");

CREATE TABLE "CompanyMembership" (
    "userId" TEXT NOT NULL,
    "companyId" TEXT NOT NULL,
    "role" "CompanyRole" NOT NULL DEFAULT 'MEMBER',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "CompanyMembership_pkey" PRIMARY KEY ("userId", "companyId")
);

CREATE INDEX "CompanyMembership_companyId_role_idx"
ON "CompanyMembership"("companyId", "role");

CREATE TABLE "CompanyInvitation" (
    "id" TEXT NOT NULL,
    "companyId" TEXT NOT NULL,
    "tokenHash" TEXT NOT NULL,
    "email" TEXT NOT NULL,
    "role" "CompanyRole" NOT NULL,
    "purpose" "InvitationPurpose" NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "acceptedAt" TIMESTAMP(3),
    "revokedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "CompanyInvitation_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "CompanyInvitation_email_canonical_check"
        CHECK ("email" = lower(regexp_replace("email", '^[[:space:]]+|[[:space:]]+$', '', 'g'))),
    CONSTRAINT "CompanyInvitation_email_nonempty_check"
        CHECK ("email" <> ''),
    CONSTRAINT "CompanyInvitation_purpose_role_check"
        CHECK (
            ("purpose" = 'INITIAL_OWNER' AND "role" = 'OWNER')
            OR ("purpose" = 'MEMBER' AND "role" = 'MEMBER')
        )
);

CREATE UNIQUE INDEX "CompanyInvitation_tokenHash_key"
ON "CompanyInvitation"("tokenHash");

CREATE INDEX "CompanyInvitation_companyId_email_expiresAt_idx"
ON "CompanyInvitation"("companyId", "email", "expiresAt");

CREATE UNIQUE INDEX "CompanyInvitation_companyId_normalizedEmail_active_key"
ON "CompanyInvitation"("companyId", lower("email"))
WHERE "acceptedAt" IS NULL AND "revokedAt" IS NULL;

CREATE UNIQUE INDEX "CompanyInvitation_one_outstanding_initial_owner_per_company_key"
ON "CompanyInvitation"("companyId")
WHERE "purpose" = 'INITIAL_OWNER'
  AND "acceptedAt" IS NULL
  AND "revokedAt" IS NULL;

ALTER TABLE "Item" DROP CONSTRAINT "Item_companyId_fkey";
ALTER TABLE "Item"
ADD CONSTRAINT "Item_companyId_fkey"
FOREIGN KEY ("companyId") REFERENCES "Company"("id")
ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "Hold" DROP CONSTRAINT "Hold_companyId_fkey";
ALTER TABLE "Hold"
ADD CONSTRAINT "Hold_companyId_fkey"
FOREIGN KEY ("companyId") REFERENCES "Company"("id")
ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "Movement" ALTER COLUMN "companyId" DROP DEFAULT;
ALTER TABLE "Movement"
ADD CONSTRAINT "Movement_companyId_fkey"
FOREIGN KEY ("companyId") REFERENCES "Company"("id")
ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "Transfer"
ADD CONSTRAINT "Transfer_companyId_fkey"
FOREIGN KEY ("companyId") REFERENCES "Company"("id")
ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "StockCount"
ADD CONSTRAINT "StockCount_companyId_fkey"
FOREIGN KEY ("companyId") REFERENCES "Company"("id")
ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "CompanyMembership"
ADD CONSTRAINT "CompanyMembership_userId_fkey"
FOREIGN KEY ("userId") REFERENCES "User"("id")
ON DELETE RESTRICT ON UPDATE CASCADE,
ADD CONSTRAINT "CompanyMembership_companyId_fkey"
FOREIGN KEY ("companyId") REFERENCES "Company"("id")
ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "CompanyInvitation"
ADD CONSTRAINT "CompanyInvitation_companyId_fkey"
FOREIGN KEY ("companyId") REFERENCES "Company"("id")
ON DELETE RESTRICT ON UPDATE CASCADE;

COMMIT;
