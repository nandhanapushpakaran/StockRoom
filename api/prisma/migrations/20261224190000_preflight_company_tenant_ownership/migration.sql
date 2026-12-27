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
