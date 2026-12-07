/**
 * Loads api/.env for local development. On Render there is no file and the
 * variables come from the service settings, so a missing file is not an error.
 */
try {
  process.loadEnvFile();
} catch (error) {
  if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
}
