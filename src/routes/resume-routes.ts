import { Router } from "express";
import { z } from "zod";

import { pool } from "../db/pool.js";
import { resumePayloadSchema } from "../schemas/api-schemas.js";
import { normalizeOptionalString } from "../utils/value-utils.js";

export function createResumeRouter(): Router {
  const router = Router();

  router.get("/", async (req, res) => {
    const query = (req.query.query as string | undefined)?.trim() ?? "";

    const { rows } = await pool.query(
      `
      SELECT
        id,
        name,
        version_label AS "versionLabel",
        notes,
        storage_path AS "storagePath",
        extra,
        created_at AS "createdAt",
        updated_at AS "updatedAt"
      FROM resumes
      WHERE (
        $1 = ''
        OR name ILIKE $2
        OR version_label ILIKE $2
        OR notes ILIKE $2
      )
      ORDER BY updated_at DESC
      LIMIT 150
      `,
      [query, `%${query}%`],
    );

    res.json(rows);
  });

  router.post("/", async (req, res) => {
    const parsed = resumePayloadSchema.safeParse(req.body);

    if (!parsed.success || !parsed.data.name) {
      res.status(400).json({ error: "INVALID_PAYLOAD" });
      return;
    }

    const { rows } = await pool.query(
      `
      INSERT INTO resumes (name, version_label, notes, storage_path, extra, updated_at)
      VALUES ($1, $2, $3, $4, $5::jsonb, NOW())
      ON CONFLICT (name, version_label) DO UPDATE
        SET
          notes = EXCLUDED.notes,
          storage_path = EXCLUDED.storage_path,
          extra = EXCLUDED.extra,
          updated_at = NOW()
      RETURNING
        id,
        name,
        version_label AS "versionLabel",
        notes,
        storage_path AS "storagePath",
        extra,
        created_at AS "createdAt",
        updated_at AS "updatedAt"
      `,
      [
        parsed.data.name.trim(),
        parsed.data.versionLabel?.trim() ?? "",
        parsed.data.notes?.trim() ?? "",
        normalizeOptionalString(parsed.data.storagePath),
        JSON.stringify(parsed.data.extra ?? {}),
      ],
    );

    res.status(201).json(rows[0]);
  });

  router.patch("/:id", async (req, res) => {
    const idSchema = z.object({ id: z.string().uuid() });
    const idParsed = idSchema.safeParse(req.params);
    const payloadParsed = resumePayloadSchema.safeParse(req.body);

    if (!idParsed.success || !payloadParsed.success) {
      res.status(400).json({ error: "INVALID_PAYLOAD" });
      return;
    }

    const payload = payloadParsed.data;

    const { rows } = await pool.query(
      `
      UPDATE resumes
      SET
        name = COALESCE($2, name),
        version_label = COALESCE($3, version_label),
        notes = COALESCE($4, notes),
        storage_path = COALESCE($5, storage_path),
        extra = COALESCE($6::jsonb, extra),
        updated_at = NOW()
      WHERE id = $1
      RETURNING
        id,
        name,
        version_label AS "versionLabel",
        notes,
        storage_path AS "storagePath",
        extra,
        created_at AS "createdAt",
        updated_at AS "updatedAt"
      `,
      [
        idParsed.data.id,
        normalizeOptionalString(payload.name),
        payload.versionLabel,
        payload.notes,
        normalizeOptionalString(payload.storagePath),
        payload.extra ? JSON.stringify(payload.extra) : null,
      ],
    );

    if (!rows[0]) {
      res.status(404).json({ error: "NOT_FOUND" });
      return;
    }

    res.json(rows[0]);
  });

  return router;
}
