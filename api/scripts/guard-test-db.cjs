const fs = require("node:fs");
const path = require("node:path");

function readDatabaseUrlFromEnvFile() {
  const envFile = path.join(__dirname, "..", ".env");
  if (!fs.existsSync(envFile)) return undefined;

  const line = fs.readFileSync(envFile, "utf8")
    .split(/\r?\n/)
    .find((entry) => /^\s*(?:export\s+)?DATABASE_URL\s*=/.test(entry));
  if (!line) return undefined;

  const value = line.slice(line.indexOf("=") + 1).trim();
  return value.replace(/^(['"])(.*)\1$/, "$2");
}

const databaseUrlFromEnvFile = readDatabaseUrlFromEnvFile();
const checks = [
  ["DATABASE_URL", "stockroom_import_test", ["55440"], databaseUrlFromEnvFile],
  ["AUTH_TEST_DATABASE_URL", "stockroom_auth_primitives_test", ["55439", "55440"]],
  ["INVITATIONS_TEST_DATABASE_URL", "stockroom_invitations_test", ["55439", "55440"]],
  ["COMPANY_PROVISIONING_TEST_DATABASE_URL", "stockroom_company_provisioning_test", ["55439", "55440"]],
  ["TENANT_SECURITY_TEST_DATABASE_URL", "stockroom_tenant_security_test", ["55439", "55440"]],
];

let failed = false;

for (const [variable, expectedDatabase, allowedPorts, envFileValue] of checks) {
  const value = process.env[variable] ?? envFileValue;
  if (!value) continue;

  try {
    const url = new URL(value);
    const database = decodeURIComponent(url.pathname.replace(/^\/+/, ""));

    if (
      url.hostname !== "127.0.0.1" ||
      !allowedPorts.includes(url.port) ||
      database !== expectedDatabase
    ) {
      console.error(
        `Unsafe test database configuration: ${variable} must use 127.0.0.1, an approved local port, and database ${expectedDatabase}.`
      );
      failed = true;
    }
  } catch {
    console.error(`Invalid database URL in ${variable}.`);
    failed = true;
  }
}

if (failed) {
  console.error("Tests stopped. No test files were started.");
  process.exit(1);
}

console.log("Test database safety check passed.");
