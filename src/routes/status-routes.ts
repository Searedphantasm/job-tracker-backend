import { Router } from "express";
import { z } from "zod";

import { pool } from "../db/pool.js";
import { normalizeStatusKey } from "../utils/value-utils.js";

export function createStatusRouter(): Router {
  const router = Router();

  router.get("/", async (_req, res) => {
    const { rows } = await pool.query(
      `
      SELECT key, label, sort_order AS "sortOrder", color
      FROM statuses
      ORDER BY sort_order ASC, label ASC
      `,
    );

    res.json(rows);
  });

  router.post("/", async (req, res) => {
    const schema = z.object({
      key: z.string().min(1).max(80),
      label: z.string().min(1).max(120),
      color: z.string().min(1).max(30).optional().default("slate"),
    });
    const parsed = schema.safeParse(req.body);

    if (!parsed.success) {
      res.status(400).json({ error: "INVALID_PAYLOAD" });
      return;
    }

    const key = normalizeStatusKey(parsed.data.key);

    const { rows } = await pool.query(
      `
      INSERT INTO statuses (key, label, sort_order, color)
      VALUES (
        $1,
        $2,
        COALESCE((SELECT MAX(sort_order) FROM statuses), 0) + 10,
        $3
      )
      ON CONFLICT (key) DO UPDATE
        SET label = EXCLUDED.label,
            color = EXCLUDED.color
      RETURNING key, label, sort_order AS "sortOrder", color
      `,
      [key, parsed.data.label.trim(), parsed.data.color],
    );

    res.json(rows[0]);
  });

  return router;
}
