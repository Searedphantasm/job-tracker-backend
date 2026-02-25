import { createApp } from "./app.js";
import { env } from "./config/env.js";
import { runMigrations, waitForDatabase } from "./db/migrations.js";
import { startAutoBackupScheduler } from "./services/backup-service.js";

const app = createApp();

async function bootstrap(): Promise<void> {
  await waitForDatabase();
  await runMigrations();

  app.listen(env.port, () => {
    console.log(`Job Tracker API listening on http://localhost:${env.port}`);
  });

  startAutoBackupScheduler();
}

bootstrap().catch((error) => {
  console.error("Failed to start server", error);
  process.exit(1);
});
