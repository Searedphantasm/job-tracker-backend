import "dotenv/config";

export const env = {
  port: Number(process.env.PORT ?? 4000),
  databaseUrl:
    process.env.DATABASE_URL ??
    "postgresql://jobtracker:jobtracker@localhost:5432/jobtracker",
  frontendOrigin: process.env.FRONTEND_ORIGIN ?? "http://localhost:3000",
  appAuthKey: process.env.APP_AUTH_KEY ?? "jobtracker-local",
  backupDir: process.env.BACKUP_DIR ?? "./backups",
  resumeStorageDir: process.env.RESUME_STORAGE_DIR ?? "./resume-storage",
  autoBackupIntervalMinutes: Number(process.env.AUTO_BACKUP_INTERVAL_MINUTES ?? 30),
  autoBackupRetentionCount: Number(process.env.AUTO_BACKUP_RETENTION_COUNT ?? 96),
};
