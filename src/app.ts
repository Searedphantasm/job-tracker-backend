import cors from "cors";
import express from "express";

import { env } from "./config/env.js";
import { createLocalAuthMiddleware } from "./middleware/local-auth.js";
import { errorHandler } from "./middleware/error-handler.js";
import { createApplicationRouter } from "./routes/application-routes.js";
import { createApplicationContactRouter } from "./routes/application-contact-routes.js";
import { createApplicationInterviewRouter } from "./routes/application-interview-routes.js";
import { createAuthRouter } from "./routes/auth-routes.js";
import { createBackupRouter } from "./routes/backup-routes.js";
import { createCompanyRouter } from "./routes/company-routes.js";
import { createMetricsRouter } from "./routes/metrics-routes.js";
import { createResumeRouter } from "./routes/resume-routes.js";
import { createStatusRouter } from "./routes/status-routes.js";
import { createTagRouter } from "./routes/tag-routes.js";

export function createApp() {
  const app = express();

  app.use(
    cors({
      origin: env.frontendOrigin,
      methods: ["GET", "POST", "PATCH", "PUT", "DELETE", "OPTIONS"],
      allowedHeaders: ["Content-Type", "x-local-auth"],
    }),
  );
  app.use(express.json({ limit: "20mb" }));

  app.get("/health", (_req, res) => {
    res.json({ ok: true, service: "job-application-tracker-api" });
  });

  app.use("/api/auth", createAuthRouter(env.appAuthKey));
  app.use(createLocalAuthMiddleware(env.appAuthKey));

  app.use("/api/statuses", createStatusRouter());
  app.use("/api/tags", createTagRouter());
  app.use("/api/companies", createCompanyRouter());
  app.use("/api/resumes", createResumeRouter());
  app.use("/api/applications", createApplicationContactRouter());
  app.use("/api/applications", createApplicationInterviewRouter());
  app.use("/api/applications", createApplicationRouter());
  app.use("/api/metrics", createMetricsRouter());
  app.use("/api/backups", createBackupRouter());

  app.use(errorHandler);

  return app;
}
