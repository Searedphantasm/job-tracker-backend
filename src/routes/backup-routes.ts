import { Router } from "express";
import { z } from "zod";

import {
  createSnapshotFile,
  exportBackupSnapshot,
  exportCsvDataset,
  importCsvDataset,
  listSnapshotFiles,
  restoreBackupSnapshot,
  restoreSnapshotFile,
  type BackupSnapshot,
} from "../services/backup-service.js";

const csvDatasetSchema = z.enum(["applications", "contacts", "interviews"]);

export function createBackupRouter(): Router {
  const router = Router();

  router.get("/export/json", async (_req, res) => {
    const snapshot = await exportBackupSnapshot();
    const fileName = `job-tracker-backup-${new Date().toISOString().slice(0, 19).replace(/[:T]/g, "-")}.json`;

    res.setHeader("Content-Type", "application/json; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename=\"${fileName}\"`);
    res.send(JSON.stringify(snapshot, null, 2));
  });

  router.get("/export/csv", async (req, res) => {
    const parsed = z.object({ dataset: csvDatasetSchema }).safeParse(req.query);

    if (!parsed.success) {
      res.status(400).json({ error: "INVALID_QUERY" });
      return;
    }

    const csv = await exportCsvDataset(parsed.data.dataset);
    const fileName = `job-tracker-${parsed.data.dataset}-${new Date().toISOString().slice(0, 19).replace(/[:T]/g, "-")}.csv`;

    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename=\"${fileName}\"`);
    res.send(csv);
  });

  router.post("/import/json", async (req, res) => {
    const parsed = z.object({ snapshot: z.unknown() }).safeParse(req.body);

    if (!parsed.success) {
      res.status(400).json({ error: "INVALID_PAYLOAD" });
      return;
    }

    try {
      await restoreBackupSnapshot(parsed.data.snapshot as BackupSnapshot);
    } catch (error) {
      if (
        error instanceof Error &&
        (error.message.startsWith("INVALID_BACKUP_") || error.message === "UNSUPPORTED_SNAPSHOT_VERSION")
      ) {
        res.status(400).json({ error: error.message });
        return;
      }
      throw error;
    }
    res.json({ ok: true });
  });

  router.post("/import/csv", async (req, res) => {
    const parsed = z
      .object({
        dataset: csvDatasetSchema,
        csvText: z.string().min(1),
      })
      .safeParse(req.body);

    if (!parsed.success) {
      res.status(400).json({ error: "INVALID_PAYLOAD" });
      return;
    }

    const result = await importCsvDataset(parsed.data.dataset, parsed.data.csvText);
    res.json({ ok: true, result });
  });

  router.get("/snapshots", async (_req, res) => {
    const files = await listSnapshotFiles();
    res.json(files);
  });

  router.post("/snapshots/create", async (_req, res) => {
    const snapshot = await createSnapshotFile();
    res.status(201).json(snapshot);
  });

  router.post("/snapshots/restore", async (req, res) => {
    const parsed = z.object({ fileName: z.string().min(1) }).safeParse(req.body);

    if (!parsed.success) {
      res.status(400).json({ error: "INVALID_PAYLOAD" });
      return;
    }

    try {
      await restoreSnapshotFile(parsed.data.fileName);
    } catch (error) {
      if (error instanceof Error && error.message === "INVALID_SNAPSHOT_FILE") {
        res.status(400).json({ error: "INVALID_SNAPSHOT_FILE" });
        return;
      }
      throw error;
    }

    res.json({ ok: true });
  });

  return router;
}
