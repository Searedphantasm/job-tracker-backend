import { Router } from "express";
import { z } from "zod";

import { pool } from "../db/pool.js";
import { tagCategorySchema } from "../schemas/api-schemas.js";

export function createTagRouter(): Router {
  const router = Router();

  router.get("/", async (req, res) => {
    const schema = z.object({
      category: tagCategorySchema.optional(),
      query: z.string().optional().default(""),
    });
    const parsed = schema.safeParse(req.query);

    if (!parsed.success) {
      res.status(400).json({ error: "INVALID_QUERY" });
      return;
    }

    const category = parsed.data.category ?? null;
    const query = parsed.data.query.trim();

    const { rows } = await pool.query(
      `
      SELECT
        t.id,
        t.name,
        t.category,
        t.normalized_name AS "normalizedName",
        (
          SELECT COUNT(*)::int
          FROM application_tags at
          WHERE at.tag_id = t.id
        ) AS "usageCount"
      FROM tags t
      WHERE
        ($1::text IS NULL OR t.category = $1)
        AND ($2 = '' OR t.name ILIKE $3)
      ORDER BY t.category ASC, "usageCount" DESC, t.name ASC
      LIMIT 300
      `,
      [category, query, `%${query}%`],
    );

    res.json(rows);
  });

  return router;
}
