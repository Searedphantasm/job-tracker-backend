import { Router } from "express";
import { z } from "zod";

import { pool } from "../db/pool.js";
import { companyPayloadSchema } from "../schemas/api-schemas.js";
import { normalizeOptionalString } from "../utils/value-utils.js";

export function createCompanyRouter(): Router {
  const router = Router();

  router.get("/", async (req, res) => {
    const query = (req.query.query as string | undefined)?.trim() ?? "";

    const { rows } = await pool.query(
      `
      SELECT
        id,
        name,
        website_url AS "websiteUrl",
        private_notes AS "privateNotes",
        extra,
        created_at AS "createdAt",
        updated_at AS "updatedAt"
      FROM companies
      WHERE ($1 = '' OR name ILIKE $2 OR private_notes ILIKE $2)
      ORDER BY updated_at DESC
      LIMIT 100
      `,
      [query, `%${query}%`],
    );

    res.json(rows);
  });

  router.post("/", async (req, res) => {
    const parsed = companyPayloadSchema.safeParse(req.body);

    if (!parsed.success || !parsed.data.name) {
      res.status(400).json({ error: "INVALID_PAYLOAD" });
      return;
    }

    const { rows } = await pool.query(
      `
      INSERT INTO companies (name, website_url, private_notes, extra, updated_at)
      VALUES ($1, $2, $3, $4::jsonb, NOW())
      ON CONFLICT (name) DO UPDATE
        SET
          website_url = EXCLUDED.website_url,
          private_notes = EXCLUDED.private_notes,
          extra = EXCLUDED.extra,
          updated_at = NOW()
      RETURNING
        id,
        name,
        website_url AS "websiteUrl",
        private_notes AS "privateNotes",
        extra,
        created_at AS "createdAt",
        updated_at AS "updatedAt"
      `,
      [
        parsed.data.name.trim(),
        normalizeOptionalString(parsed.data.websiteUrl),
        parsed.data.privateNotes?.trim() ?? "",
        JSON.stringify(parsed.data.extra ?? {}),
      ],
    );

    res.status(201).json(rows[0]);
  });

  router.patch("/:id", async (req, res) => {
    const idSchema = z.object({ id: z.string().uuid() });
    const idParsed = idSchema.safeParse(req.params);
    const payloadParsed = companyPayloadSchema.safeParse(req.body);

    if (!idParsed.success || !payloadParsed.success) {
      res.status(400).json({ error: "INVALID_PAYLOAD" });
      return;
    }

    const payload = payloadParsed.data;

    const { rows } = await pool.query(
      `
      UPDATE companies
      SET
        name = COALESCE($2, name),
        website_url = COALESCE($3, website_url),
        private_notes = COALESCE($4, private_notes),
        extra = COALESCE($5::jsonb, extra),
        updated_at = NOW()
      WHERE id = $1
      RETURNING
        id,
        name,
        website_url AS "websiteUrl",
        private_notes AS "privateNotes",
        extra,
        created_at AS "createdAt",
        updated_at AS "updatedAt"
      `,
      [
        idParsed.data.id,
        normalizeOptionalString(payload.name),
        normalizeOptionalString(payload.websiteUrl),
        payload.privateNotes,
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
