import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const apiDir = dirname(fileURLToPath(import.meta.url));
const prismaCli = join(apiDir, "node_modules", "prisma", "build", "index.js");
const prismaSchema = join(apiDir, "prisma", "schema.prisma");
const migrationsDir = join(apiDir, "prisma", "migrations");
const preflightMigration = "20261224190000_preflight_company_tenant_ownership";
const schemaMigration = "20261224200000_add_auth_company_provisioning";
const nonce = randomBytes(6).toString("hex");
const containerName = `stockroom-mig-${nonce}`;
const freshDatabase = `stockroom_mig_fresh_${nonce}`;
const legacyDatabase = `stockroom_mig_legacy_${nonce}`;
const password = randomBytes(18).toString("hex");
const tempDir = mkdtempSync(join(tmpdir(), `stockroom-migration-${nonce}-`));
let containerStarted = false;

function docker(args, options = {}) {
  return execFileSync("docker", args, {
    encoding: "utf8",
    stdio: options.stdio ?? ["ignore", "pipe", "pipe"],
    ...options,
  }).trim();
}

function databaseUrl(database) {
  return `postgresql://postgres:${password}@127.0.0.1:${port}/${database}?schema=public`;
}

function runPrisma(args, url, schemaPath = prismaSchema) {
  const schemaArgs = schemaPath ? ["--schema", schemaPath] : [];
  const result = spawnSync(
    process.execPath,
    [prismaCli, ...args, ...schemaArgs],
    {
      cwd: apiDir,
      encoding: "utf8",
      env: { ...process.env, DATABASE_URL: url },
      timeout: 180_000,
    },
  );
  return {
    status: result.status,
    output: `${result.stdout ?? ""}${result.stderr ?? ""}`,
  };
}

function psql(database, sql) {
  return docker([
    "exec",
    containerName,
    "psql",
    "-U",
    "postgres",
    "-d",
    database,
    "-v",
    "ON_ERROR_STOP=1",
    "-At",
    "-c",
    sql,
  ]);
}

function assertSqlFails(database, sql, pattern) {
  const result = spawnSync(
    "docker",
    [
      "exec",
      containerName,
      "psql",
      "-U",
      "postgres",
      "-d",
      database,
      "-v",
      "ON_ERROR_STOP=1",
      "-c",
      sql,
    ],
    { encoding: "utf8" },
  );
  assert.notEqual(result.status, 0, "Expected database constraint to reject the SQL.");
  assert.match(`${result.stdout ?? ""}${result.stderr ?? ""}`, pattern);
}

function assertPrismaSuccess(args, url, schemaPath = prismaSchema) {
  const result = runPrisma(args, url, schemaPath);
  assert.equal(result.status, 0, `${args.join(" ")} failed:\n${result.output}`);
  return result.output;
}

function buildLegacyMigrationsDirectory() {
  const tempPrismaDir = join(tempDir, "legacy-prisma");
  const tempMigrationsDir = join(tempPrismaDir, "migrations");
  mkdirSync(tempMigrationsDir, { recursive: true });

  cpSync(prismaSchema, join(tempPrismaDir, "schema.prisma"));
  cpSync(join(migrationsDir, "migration_lock.toml"), join(tempMigrationsDir, "migration_lock.toml"));

  for (const entry of readdirSync(migrationsDir)) {
    const source = join(migrationsDir, entry);
    if (
      entry === preflightMigration
      || entry === schemaMigration
      || entry === "migration_lock.toml"
      || !lstatSync(source).isDirectory()
    ) {
      continue;
    }
    cpSync(source, join(tempMigrationsDir, entry), { recursive: true });
  }

  return { tempPrismaDir, tempMigrationsDir, tempSchema: join(tempPrismaDir, "schema.prisma") };
}

let port;

try {
  assert.ok(existsSync(prismaCli), "Install API dependencies with npm ci before running this test.");
  const dockerInfo = spawnSync("docker", ["info"], { stdio: "ignore" });
  assert.equal(
    dockerInfo.status,
    0,
    "Docker must be running. This test creates and removes only its own disposable PostgreSQL container and databases.",
  );

  docker([
    "run",
    "--detach",
    "--rm",
    "--name",
    containerName,
    "--env",
    `POSTGRES_PASSWORD=${password}`,
    "--publish",
    "127.0.0.1::5432",
    "postgres:16-alpine",
  ]);
  containerStarted = true;

  const publishedPort = docker(["port", containerName, "5432/tcp"]).split(/\r?\n/)[0];
  const portMatch = publishedPort.match(/:(\d+)$/);
  assert.ok(portMatch, `Could not determine the disposable PostgreSQL port from ${publishedPort}`);
  port = Number(portMatch[1]);

  let ready = false;
  for (let attempt = 0; attempt < 60; attempt += 1) {
    const result = spawnSync(
      "docker",
      ["exec", containerName, "psql", "-U", "postgres", "-d", "postgres", "-Atqc", "SELECT 1"],
      { stdio: "ignore" },
    );
    if (result.status === 0) {
      ready = true;
      break;
    }
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 500));
  }
  assert.ok(ready, "Disposable PostgreSQL did not become ready.");

  docker(["exec", containerName, "createdb", "-U", "postgres", freshDatabase]);
  docker(["exec", containerName, "createdb", "-U", "postgres", legacyDatabase]);

  const { tempMigrationsDir, tempSchema } = buildLegacyMigrationsDirectory();
  const freshUrl = databaseUrl(freshDatabase);
  assertPrismaSuccess(["migrate", "deploy"], freshUrl, tempSchema);
  psql(
    freshDatabase,
    `INSERT INTO "Company" ("id", "name", "code")
     VALUES ('preexisting-company', 'Preexisting Company', 'PREEXISTING');`,
  );
  assertPrismaSuccess(["migrate", "deploy"], freshUrl);
  assertPrismaSuccess(["validate"], freshUrl);
  assertPrismaSuccess(
    ["migrate", "diff", "--from-url", freshUrl, "--to-schema-datamodel", prismaSchema, "--exit-code"],
    freshUrl,
    null,
  );

  const expectedRestrictiveForeignKeys = psql(
    freshDatabase,
    `SELECT count(*) FROM pg_constraint
     WHERE conname IN (
       'Item_companyId_fkey',
       'Hold_companyId_fkey',
       'Movement_companyId_fkey',
       'Transfer_companyId_fkey',
       'StockCount_companyId_fkey',
       'CompanyMembership_userId_fkey',
       'CompanyMembership_companyId_fkey',
       'CompanyInvitation_companyId_fkey'
     ) AND confdeltype = 'r'`,
  );
  assert.equal(expectedRestrictiveForeignKeys, "8", "Expected all tenant and membership foreign keys to restrict deletion.");
  assert.equal(
    psql(
      freshDatabase,
      `SELECT count(*) FROM pg_indexes
       WHERE indexname = 'CompanyInvitation_companyId_normalizedEmail_active_key'`,
    ),
    "1",
    "Expected the partial unique outstanding-invitation index.",
  );
  assert.equal(
    psql(freshDatabase, `SELECT count(*) FROM information_schema.columns WHERE table_name = 'Company' AND column_name = 'activatedAt'`),
    "1",
    "Expected Company.activatedAt to exist.",
  );
  assert.equal(
    psql(freshDatabase, `SELECT count(*) FROM "Company" WHERE "activatedAt" IS NOT NULL`),
    "0",
    "Migration must not automatically activate pre-existing companies.",
  );
  assert.equal(
    psql(
      freshDatabase,
      `SELECT count(*) FROM information_schema.columns
       WHERE table_name = 'Movement'
         AND column_name = 'companyId'
         AND column_default IS NOT NULL`,
    ),
    "0",
    "Movement.companyId must not retain the default-company default.",
  );

  psql(
    freshDatabase,
    `INSERT INTO "Company" ("id", "name", "code") VALUES ('migration-test-company', 'Migration Test', 'MIG-TEST');`,
  );
  psql(
    freshDatabase,
    `INSERT INTO "User" ("id", "email", "passwordHash", "updatedAt")
     VALUES ('migration-test-user', 'owner@example.test', 'not-a-real-password-hash', CURRENT_TIMESTAMP);`,
  );
  assertSqlFails(
    freshDatabase,
    `INSERT INTO "User" ("id", "email", "passwordHash", "updatedAt")
     VALUES ('migration-test-user-upper', ' Owner@example.test ', 'x', CURRENT_TIMESTAMP)`,
    /User_email_canonical_check/,
  );
  assertSqlFails(
    freshDatabase,
    `INSERT INTO "User" ("id", "email", "passwordHash", "updatedAt")
     VALUES ('migration-test-user-empty', '', 'x', CURRENT_TIMESTAMP)`,
    /User_email_nonempty_check/,
  );
  assertSqlFails(
    freshDatabase,
    `INSERT INTO "User" ("id", "email", "passwordHash", "updatedAt")
     VALUES ('migration-test-user-duplicate', 'owner@example.test', 'x', CURRENT_TIMESTAMP)`,
    /User_email_key/,
  );
  psql(
    freshDatabase,
    `INSERT INTO "CompanyInvitation"
       ("id", "companyId", "tokenHash", "email", "role", "purpose", "expiresAt")
     VALUES ('migration-test-invitation', 'migration-test-company', 'token-hash-1',
       'owner@example.test', 'OWNER', 'INITIAL_OWNER', CURRENT_TIMESTAMP - INTERVAL '1 day');`,
  );
  assertSqlFails(
    freshDatabase,
    `INSERT INTO "CompanyInvitation"
       ("id", "companyId", "tokenHash", "email", "role", "purpose", "expiresAt")
     VALUES ('migration-test-invitation-duplicate', 'migration-test-company', 'token-hash-2',
       'owner@example.test', 'MEMBER', 'MEMBER', CURRENT_TIMESTAMP + INTERVAL '1 day')`,
    /CompanyInvitation_companyId_normalizedEmail_active_key/,
  );
  assertSqlFails(
    freshDatabase,
    `INSERT INTO "CompanyInvitation"
       ("id", "companyId", "tokenHash", "email", "role", "purpose", "expiresAt")
     VALUES ('migration-test-invalid-purpose', 'migration-test-company', 'token-hash-3',
       'other@example.test', 'MEMBER', 'INITIAL_OWNER', CURRENT_TIMESTAMP + INTERVAL '1 day')`,
    /CompanyInvitation_purpose_role_check/,
  );
  assertSqlFails(
    freshDatabase,
    `INSERT INTO "CompanyInvitation"
       ("id", "companyId", "tokenHash", "email", "role", "purpose", "expiresAt")
     VALUES ('migration-test-invalid-owner', 'migration-test-company', 'token-hash-4',
       'other@example.test', 'OWNER', 'MEMBER', CURRENT_TIMESTAMP + INTERVAL '1 day')`,
    /CompanyInvitation_purpose_role_check/,
  );
  assertSqlFails(
    freshDatabase,
    `INSERT INTO "CompanyInvitation"
       ("id", "companyId", "tokenHash", "email", "role", "purpose", "expiresAt")
     VALUES ('migration-test-member-admin', 'migration-test-company', 'token-hash-5',
       'admin@example.test', 'ADMIN', 'MEMBER', CURRENT_TIMESTAMP + INTERVAL '1 day')`,
    /CompanyInvitation_purpose_role_check/,
  );
  assertSqlFails(
    freshDatabase,
    `INSERT INTO "CompanyInvitation"
       ("id", "companyId", "tokenHash", "email", "role", "purpose", "expiresAt")
     VALUES ('migration-test-empty-email', 'migration-test-company', 'token-hash-6',
       '', 'MEMBER', 'MEMBER', CURRENT_TIMESTAMP + INTERVAL '1 day')`,
    /CompanyInvitation_email_nonempty_check/,
  );
  assertSqlFails(
    freshDatabase,
    `INSERT INTO "CompanyInvitation"
       ("id", "companyId", "tokenHash", "email", "role", "purpose", "expiresAt")
     VALUES ('migration-test-second-owner', 'migration-test-company', 'token-hash-7',
       'another-owner@example.test', 'OWNER', 'INITIAL_OWNER', CURRENT_TIMESTAMP + INTERVAL '1 day')`,
    /CompanyInvitation_one_outstanding_initial_owner_per_company_key/,
  );

  const legacyUrl = databaseUrl(legacyDatabase);
  assertPrismaSuccess(["migrate", "deploy"], legacyUrl, tempSchema);

  psql(
    legacyDatabase,
    `ALTER TABLE "Item" DROP CONSTRAINT "Item_companyId_fkey";
     ALTER TABLE "Hold" DROP CONSTRAINT "Hold_companyId_fkey";
     INSERT INTO "Movement" ("id", "companyId", "item", "site", "quantity", "actor")
       VALUES ('movement-orphan', 'orphan-company', 'SKU-M', 'SITE-A', 3, 'migration-test'),
              ('movement-default', 'default-company', 'SKU-M', 'SITE-A', 4, 'migration-test');
     INSERT INTO "Transfer" ("id", "companyId", "reference", "item", "fromSite", "toSite", "quantity", "actor")
       VALUES ('transfer-orphan', 'orphan-company', 'TRF-1', 'SKU-T', 'SITE-A', 'SITE-B', 1, 'migration-test');
     INSERT INTO "StockCount" ("id", "companyId", "item", "site", "countedQuantity", "systemQuantity", "difference", "actor")
       VALUES ('count-orphan', 'orphan-company', 'SKU-C', 'SITE-A', 1, 0, 1, 'migration-test');
     INSERT INTO "Item" ("id", "companyId", "skuCode", "styleCode", "colour", "size")
       VALUES ('item-orphan', 'orphan-company', 'SKU-I', 'STYLE-I', 'BLUE', 'M');
     INSERT INTO "Hold" ("id", "companyId", "item", "site", "holdType", "quantity", "reference", "actor")
       VALUES ('hold-orphan', 'orphan-company', 'SKU-H', 'SITE-A', 'CUSTOMER', 1, 'HOLD-1', 'migration-test');`,
  );

  const beforeCounts = psql(
    legacyDatabase,
    `SELECT (SELECT count(*) FROM "Movement") || ',' ||
            (SELECT count(*) FROM "Transfer") || ',' ||
            (SELECT count(*) FROM "StockCount") || ',' ||
            (SELECT count(*) FROM "Item") || ',' ||
            (SELECT count(*) FROM "Hold")`,
  );

  cpSync(join(migrationsDir, preflightMigration), join(tempMigrationsDir, preflightMigration), { recursive: true });
  cpSync(join(migrationsDir, schemaMigration), join(tempMigrationsDir, schemaMigration), { recursive: true });
  const migrationResult = runPrisma(["migrate", "deploy"], legacyUrl, tempSchema);
  assert.notEqual(migrationResult.status, 0, "Migration should reject orphan and default-company records.");
  assert.match(migrationResult.output, /Company provisioning migration preflight failed/);

  const sqlPreflightResult = spawnSync(
    "docker",
    [
      "exec",
      "-i",
      containerName,
      "psql",
      "-U",
      "postgres",
      "-d",
      legacyDatabase,
      "-v",
      "ON_ERROR_STOP=1",
      "-f",
      "-",
    ],
    {
      encoding: "utf8",
      input: readFileSync(join(migrationsDir, preflightMigration, "migration.sql"), "utf8"),
    },
  );
  const sqlPreflightOutput = `${sqlPreflightResult.stdout ?? ""}${sqlPreflightResult.stderr ?? ""}`;
  assert.notEqual(sqlPreflightResult.status, 0, "SQL preflight should reject orphan and default-company records.");
  assert.match(sqlPreflightOutput, /Company provisioning migration preflight failed/);
  assert.match(sqlPreflightOutput, /2 orphan Movement row\(s\), 1 Movement row\(s\) using default-company/);
  assert.match(sqlPreflightOutput, /1 orphan Transfer row\(s\), 1 orphan StockCount row\(s\)/);
  assert.match(sqlPreflightOutput, /1 orphan Item row\(s\), and 1 orphan Hold row\(s\)/);

  const afterCounts = psql(
    legacyDatabase,
    `SELECT (SELECT count(*) FROM "Movement") || ',' ||
            (SELECT count(*) FROM "Transfer") || ',' ||
            (SELECT count(*) FROM "StockCount") || ',' ||
            (SELECT count(*) FROM "Item") || ',' ||
            (SELECT count(*) FROM "Hold")`,
  );
  assert.equal(afterCounts, beforeCounts, "Failed migration must leave all legacy records unchanged.");
  assert.equal(
    psql(legacyDatabase, `SELECT count(*) FROM information_schema.columns WHERE table_name = 'Company' AND column_name = 'activatedAt'`),
    "0",
    "Failed migration must not partially add Company lifecycle fields.",
  );

  console.log("Fresh database: all migrations, Prisma validation, schema diff, and constraint checks passed.");
  console.log("Legacy database: migration rejected all seeded unsafe tenant records; record counts remained unchanged.");
} finally {
  if (containerStarted) {
    try {
      docker(["rm", "--force", containerName]);
    } catch (error) {
      console.error(`Could not remove disposable PostgreSQL container ${containerName}:`, error.message);
    }
  }
  rmSync(tempDir, { recursive: true, force: true });
}
