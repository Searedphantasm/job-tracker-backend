import type { Request, Response } from "express";
import { Router } from "express";
import multer from "multer";
import { z } from "zod";

import { pool } from "../db/pool.js";
import { withTransaction } from "../db/transaction.js";
import { resumePayloadSchema } from "../schemas/api-schemas.js";
import {
  normalizeResumeList,
  normalizeResumeStrategy,
  statStoredResumeFile,
  storeResumeFile,
} from "../services/resume-storage-service.js";
import { normalizeOptionalString } from "../utils/value-utils.js";

type Queryable = {
  query: (queryText: string, values?: unknown[]) => Promise<{ rows: Array<Record<string, unknown>> }>;
};

const listResumeQuerySchema = z.object({
  q: z.string().optional().default(""),
  tag: z.string().optional().default(""),
  jobTitle: z.string().optional().default(""),
  archived: z.enum(["active", "archived", "all"]).optional().default("active"),
  limit: z
    .string()
    .regex(/^\d+$/)
    .optional()
    .default("150"),
});

const resumeIdParamsSchema = z.object({ id: z.string().uuid() });

const resumeUploadBodySchema = z.object({
  overwrite: z
    .preprocess((value) => {
      if (typeof value === "boolean") {
        return value;
      }

      if (typeof value === "string") {
        const normalized = value.trim().toLowerCase();

        if (normalized === "true" || normalized === "1") {
          return true;
        }

        if (normalized === "false" || normalized === "0" || normalized === "") {
          return false;
        }
      }

      return undefined;
    }, z.boolean().optional())
    .default(false),
});

const uploadMiddleware = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: 25 * 1024 * 1024,
  },
});

const resumeSelectProjection = `
  r.id,
  r.name,
  r.version_label AS "versionLabel",
  r.strategy,
  r.target_roles AS "targetRoles",
  r.tags,
  r.notes,
  r.storage_path AS "storagePath",
  r.original_file_name AS "originalFileName",
  r.file_mime_type AS "fileMimeType",
  r.file_extension AS "fileExtension",
  r.file_size_bytes AS "fileSizeBytes",
  r.file_uploaded_at AS "fileUploadedAt",
  r.is_default AS "isDefault",
  r.archived_at AS "archivedAt",
  r.extra,
  r.created_at AS "createdAt",
  r.updated_at AS "updatedAt",
  COALESCE(usage_stats.usage_count, 0)::int AS "usageCount",
  usage_stats.last_used_at AS "lastUsedAt"
`;

export function createResumeRouter(): Router {
  const router = Router();

  router.get("/", async (req, res) => {
    const parsed = listResumeQuerySchema.safeParse(req.query);

    if (!parsed.success) {
      res.status(400).json({ error: "INVALID_QUERY" });
      return;
    }

    const query = parsed.data;
    const limit = Math.max(20, Math.min(300, Number(query.limit)));

    const filters: string[] = [];
    const values: Array<string | string[] | number> = [];

    if (query.q.trim()) {
      values.push(`%${query.q.trim()}%`);
      const qIndex = values.length;

      filters.push(`
        (
          r.name ILIKE $${qIndex}
          OR r.version_label ILIKE $${qIndex}
          OR r.strategy ILIKE $${qIndex}
          OR r.notes ILIKE $${qIndex}
          OR EXISTS (
            SELECT 1
            FROM unnest(r.target_roles) AS target_role
            WHERE target_role ILIKE $${qIndex}
          )
          OR EXISTS (
            SELECT 1
            FROM unnest(r.tags) AS resume_tag
            WHERE resume_tag ILIKE $${qIndex}
          )
          OR EXISTS (
            SELECT 1
            FROM applications a
            WHERE a.resume_id = r.id
              AND a.title ILIKE $${qIndex}
          )
        )
      `);
    }

    if (query.jobTitle.trim()) {
      values.push(`%${query.jobTitle.trim()}%`);
      const jobTitleIndex = values.length;

      filters.push(`
        (
          EXISTS (
            SELECT 1
            FROM unnest(r.target_roles) AS target_role
            WHERE target_role ILIKE $${jobTitleIndex}
          )
          OR EXISTS (
            SELECT 1
            FROM applications a
            WHERE a.resume_id = r.id
              AND a.title ILIKE $${jobTitleIndex}
          )
        )
      `);
    }

    const normalizedTags = query.tag
      .split(",")
      .map((tag) => tag.trim().toLowerCase())
      .filter(Boolean);

    if (normalizedTags.length > 0) {
      values.push(normalizedTags);
      const tagsIndex = values.length;

      filters.push(`
        EXISTS (
          SELECT 1
          FROM unnest(r.tags) AS resume_tag
          WHERE lower(resume_tag) = ANY($${tagsIndex}::text[])
        )
      `);
    }

    if (query.archived === "active") {
      filters.push("r.archived_at IS NULL");
    } else if (query.archived === "archived") {
      filters.push("r.archived_at IS NOT NULL");
    }

    values.push(limit);
    const limitParam = values.length;

    const whereClause = filters.length > 0 ? `WHERE ${filters.join(" AND ")}` : "";

    const { rows } = await pool.query(
      `
      SELECT
        ${resumeSelectProjection}
      FROM resumes r
      LEFT JOIN LATERAL (
        SELECT
          COUNT(*)::int AS usage_count,
          MAX(a.applied_at) AS last_used_at
        FROM applications a
        WHERE a.resume_id = r.id
      ) usage_stats ON true
      ${whereClause}
      ORDER BY r.is_default DESC, COALESCE(usage_stats.usage_count, 0) DESC, r.updated_at DESC
      LIMIT $${limitParam}
      `,
      values,
    );

    res.json(rows);
  });

  router.get("/:id", async (req, res) => {
    const parsed = resumeIdParamsSchema.safeParse(req.params);

    if (!parsed.success) {
      res.status(400).json({ error: "INVALID_ID" });
      return;
    }

    const resume = await fetchResumeDetailById(pool, parsed.data.id);

    if (!resume) {
      res.status(404).json({ error: "NOT_FOUND" });
      return;
    }

    res.json(resume);
  });

  router.post("/", async (req, res) => {
    const parsed = resumePayloadSchema.safeParse(req.body);

    if (!parsed.success || !parsed.data.name?.trim()) {
      res.status(400).json({ error: "INVALID_PAYLOAD" });
      return;
    }

    const payload = parsed.data;
    const normalizedName = payload.name?.trim();

    if (!normalizedName) {
      res.status(400).json({ error: "INVALID_PAYLOAD" });
      return;
    }
    const normalizedVersionLabel = payload.versionLabel?.trim() ?? "";
    const normalizedStrategy = normalizeResumeStrategy(payload.strategy, payload.versionLabel);
    const normalizedTargetRoles = normalizeResumeList(payload.targetRoles);
    const normalizedTags = normalizeResumeList(payload.tags);
    const normalizedNotes = payload.notes?.trim() ?? "";
    const normalizedStoragePath = normalizeOptionalString(payload.storagePath);
    const archivedAt = payload.archived ? new Date() : null;
    const shouldBeDefault = Boolean(payload.isDefault) && !archivedAt;

    try {
      const result = await withTransaction(async (client) => {
        const existing = await client.query(
          `
          SELECT id
          FROM resumes
          WHERE name = $1 AND version_label = $2
          `,
          [normalizedName, normalizedVersionLabel],
        );

        if (existing.rows[0] && !payload.confirmOverwrite) {
          return {
            conflict: true,
            resumeId: existing.rows[0].id as string,
          };
        }

        if (shouldBeDefault) {
          await client.query(`UPDATE resumes SET is_default = FALSE WHERE is_default = TRUE`);
        }

        let resumeId: string;

        if (existing.rows[0]) {
          resumeId = existing.rows[0].id as string;

          await client.query(
            `
            UPDATE resumes
            SET
              name = $2,
              version_label = $3,
              strategy = $4,
              target_roles = $5::text[],
              tags = $6::text[],
              notes = $7,
              storage_path = COALESCE($8, storage_path),
              is_default = $9,
              archived_at = $10,
              extra = COALESCE($11::jsonb, extra),
              updated_at = NOW()
            WHERE id = $1
            `,
            [
              resumeId,
              normalizedName,
              normalizedVersionLabel,
              normalizedStrategy,
              normalizedTargetRoles,
              normalizedTags,
              normalizedNotes,
              normalizedStoragePath,
              shouldBeDefault,
              archivedAt,
              payload.extra ? JSON.stringify(payload.extra) : null,
            ],
          );
        } else {
          const insertResult = await client.query(
            `
            INSERT INTO resumes (
              name,
              version_label,
              strategy,
              target_roles,
              tags,
              notes,
              storage_path,
              is_default,
              archived_at,
              extra,
              created_at,
              updated_at
            )
            VALUES ($1, $2, $3, $4::text[], $5::text[], $6, $7, $8, $9, $10::jsonb, NOW(), NOW())
            RETURNING id
            `,
            [
              normalizedName,
              normalizedVersionLabel,
              normalizedStrategy,
              normalizedTargetRoles,
              normalizedTags,
              normalizedNotes,
              normalizedStoragePath,
              shouldBeDefault,
              archivedAt,
              JSON.stringify(payload.extra ?? {}),
            ],
          );

          resumeId = insertResult.rows[0].id as string;
        }

        const full = await fetchResumeById(client, resumeId);

        return {
          conflict: false,
          resume: full,
        };
      });

      if (result.conflict) {
        res.status(409).json({
          error: "RESUME_VERSION_EXISTS",
          resumeId: result.resumeId,
          message: "A resume with this name/version already exists. Confirm overwrite to update it.",
        });
        return;
      }

      res.status(201).json(result.resume);
    } catch (error) {
      if (isUniqueViolation(error)) {
        res.status(409).json({ error: "RESUME_VERSION_EXISTS" });
        return;
      }

      throw error;
    }
  });

  router.patch("/:id", async (req, res) => {
    const idParsed = resumeIdParamsSchema.safeParse(req.params);
    const payloadParsed = resumePayloadSchema.safeParse(req.body);

    if (!idParsed.success || !payloadParsed.success) {
      res.status(400).json({ error: "INVALID_PAYLOAD" });
      return;
    }

    const payload = payloadParsed.data;

    try {
      const updated = await withTransaction(async (client) => {
        const existingResult = await client.query(
          `
          SELECT
            id,
            name,
            version_label,
            strategy,
            target_roles,
            tags,
            notes,
            storage_path,
            is_default,
            archived_at,
            extra
          FROM resumes
          WHERE id = $1
          `,
          [idParsed.data.id],
        );

        const existing = existingResult.rows[0];

        if (!existing) {
          return null;
        }

        const nextName = payload.name !== undefined ? payload.name.trim() : (existing.name as string);

        if (!nextName) {
          throw new Error("INVALID_PAYLOAD");
        }

        const nextVersionLabel =
          payload.versionLabel !== undefined
            ? payload.versionLabel.trim()
            : (existing.version_label as string);

        const nextStrategy =
          payload.strategy !== undefined
            ? normalizeResumeStrategy(payload.strategy, nextVersionLabel)
            : (existing.strategy as string);

        const nextTargetRoles =
          payload.targetRoles !== undefined
            ? normalizeResumeList(payload.targetRoles)
            : ((existing.target_roles as string[] | null) ?? []);

        const nextTags =
          payload.tags !== undefined
            ? normalizeResumeList(payload.tags)
            : ((existing.tags as string[] | null) ?? []);

        const nextNotes = payload.notes !== undefined ? payload.notes.trim() : (existing.notes as string);

        const nextStoragePath =
          payload.storagePath !== undefined
            ? normalizeOptionalString(payload.storagePath)
            : (existing.storage_path as string | null);

        let nextArchivedAt = existing.archived_at as string | Date | null;

        if (payload.archived !== undefined) {
          nextArchivedAt = payload.archived ? nextArchivedAt ?? new Date() : null;
        }

        let nextIsDefault = existing.is_default as boolean;

        if (payload.isDefault !== undefined) {
          nextIsDefault = payload.isDefault;
        }

        if (nextArchivedAt) {
          nextIsDefault = false;
        }

        if (nextIsDefault) {
          await client.query(
            `
            UPDATE resumes
            SET is_default = FALSE
            WHERE is_default = TRUE AND id <> $1
            `,
            [idParsed.data.id],
          );
        }

        await client.query(
          `
          UPDATE resumes
          SET
            name = $2,
            version_label = $3,
            strategy = $4,
            target_roles = $5::text[],
            tags = $6::text[],
            notes = $7,
            storage_path = $8,
            is_default = $9,
            archived_at = $10,
            extra = COALESCE($11::jsonb, extra),
            updated_at = NOW()
          WHERE id = $1
          `,
          [
            idParsed.data.id,
            nextName,
            nextVersionLabel,
            nextStrategy,
            nextTargetRoles,
            nextTags,
            nextNotes,
            nextStoragePath,
            nextIsDefault,
            nextArchivedAt,
            payload.extra ? JSON.stringify(payload.extra) : null,
          ],
        );

        return fetchResumeById(client, idParsed.data.id);
      });

      if (!updated) {
        res.status(404).json({ error: "NOT_FOUND" });
        return;
      }

      res.json(updated);
    } catch (error) {
      if (error instanceof Error && error.message === "INVALID_PAYLOAD") {
        res.status(400).json({ error: "INVALID_PAYLOAD" });
        return;
      }

      if (isUniqueViolation(error)) {
        res.status(409).json({ error: "RESUME_VERSION_EXISTS" });
        return;
      }

      throw error;
    }
  });

  router.post("/:id/file", uploadMiddleware.single("file"), async (req, res) => {
    const idParsed = resumeIdParamsSchema.safeParse(req.params);
    const bodyParsed = resumeUploadBodySchema.safeParse(req.body ?? {});

    if (!idParsed.success || !bodyParsed.success) {
      res.status(400).json({ error: "INVALID_PAYLOAD" });
      return;
    }

    const uploadedFile = req.file;

    if (!uploadedFile) {
      res.status(400).json({ error: "RESUME_FILE_REQUIRED" });
      return;
    }

    try {
      const uploaded = await withTransaction(async (client) => {
        const existingResult = await client.query(
          `
          SELECT id, storage_path, extra
          FROM resumes
          WHERE id = $1
          `,
          [idParsed.data.id],
        );

        const existing = existingResult.rows[0];

        if (!existing) {
          return null;
        }

        const stored = await storeResumeFile({
          resumeId: idParsed.data.id,
          file: {
            originalName: uploadedFile.originalname,
            mimeType: uploadedFile.mimetype,
            size: uploadedFile.size,
            buffer: uploadedFile.buffer,
          },
          previousStoragePath: (existing.storage_path as string | null) ?? null,
          overwrite: bodyParsed.data.overwrite,
        });

        const mergedExtra = {
          ...(typeof existing.extra === "object" && existing.extra ? (existing.extra as Record<string, unknown>) : {}),
          fileChecksumSha256: stored.checksumSha256,
        };

        await client.query(
          `
          UPDATE resumes
          SET
            storage_path = $2,
            stored_file_name = $3,
            original_file_name = $4,
            file_mime_type = $5,
            file_extension = $6,
            file_size_bytes = $7,
            file_uploaded_at = NOW(),
            extra = $8::jsonb,
            updated_at = NOW()
          WHERE id = $1
          `,
          [
            idParsed.data.id,
            stored.storagePath,
            stored.storagePath,
            stored.originalFileName,
            stored.mimeType,
            stored.extension,
            stored.sizeBytes,
            JSON.stringify(mergedExtra),
          ],
        );

        return fetchResumeById(client, idParsed.data.id);
      });

      if (!uploaded) {
        res.status(404).json({ error: "NOT_FOUND" });
        return;
      }

      res.status(201).json(uploaded);
    } catch (error) {
      if (error instanceof Error) {
        if (error.message === "RESUME_FILE_EXISTS_CONFIRM_REQUIRED") {
          res.status(409).json({ error: "RESUME_FILE_EXISTS_CONFIRM_REQUIRED" });
          return;
        }

        if (
          error.message === "RESUME_FILE_REQUIRED" ||
          error.message === "RESUME_FILE_EMPTY" ||
          error.message === "RESUME_FILE_TOO_LARGE" ||
          error.message === "RESUME_FILE_TYPE_NOT_ALLOWED"
        ) {
          res.status(400).json({ error: error.message });
          return;
        }
      }

      throw error;
    }
  });

  router.get("/:id/file", async (req, res) => {
    await serveResumeFile(req, res, "inline");
  });

  router.get("/:id/file/download", async (req, res) => {
    await serveResumeFile(req, res, "attachment");
  });

  return router;
}

async function serveResumeFile(
  req: Request,
  res: Response,
  dispositionType: "inline" | "attachment",
): Promise<void> {
  const parsed = resumeIdParamsSchema.safeParse(req.params);

  if (!parsed.success) {
    res.status(400).json({ error: "INVALID_ID" });
    return;
  }

  const { rows } = await pool.query(
    `
    SELECT
      id,
      name,
      version_label,
      storage_path AS "storagePath",
      original_file_name AS "originalFileName",
      file_mime_type AS "fileMimeType",
      file_extension AS "fileExtension"
    FROM resumes
    WHERE id = $1
    `,
    [parsed.data.id],
  );

  const resume = rows[0];

  if (!resume) {
    res.status(404).json({ error: "NOT_FOUND" });
    return;
  }

  const storagePath = resume.storagePath as string | null;

  if (!storagePath) {
    res.status(404).json({ error: "RESUME_FILE_NOT_FOUND" });
    return;
  }

  try {
    const fileInfo = await statStoredResumeFile(storagePath);
    const fallbackFileName = `${resume.name as string}${(resume.version_label as string) ? `-${resume.version_label as string}` : ""}.${(resume.fileExtension as string | null) ?? "pdf"}`;
    const originalFileName =
      typeof resume.originalFileName === "string" && resume.originalFileName.trim()
        ? resume.originalFileName
        : fallbackFileName;

    const sanitizedFileName = originalFileName
      .replace(/[\r\n"]/g, "_")
      .replace(/[^a-zA-Z0-9._\- ]/g, "_")
      .slice(0, 180);

    const fileMimeType =
      typeof resume.fileMimeType === "string" && resume.fileMimeType.trim()
        ? resume.fileMimeType
        : inferMimeTypeFromExtension((resume.fileExtension as string | null) ?? "");

    res.setHeader("Content-Type", fileMimeType);
    res.setHeader("Content-Length", String(fileInfo.sizeBytes));
    res.setHeader("Content-Disposition", `${dispositionType}; filename=\"${sanitizedFileName || "resume-file"}\"`);
    res.sendFile(fileInfo.absolutePath);
  } catch (error) {
    if (error instanceof Error && error.message === "RESUME_FILE_NOT_FOUND") {
      res.status(404).json({ error: "RESUME_FILE_NOT_FOUND" });
      return;
    }

    throw error;
  }
}

async function fetchResumeById(client: Queryable, id: string): Promise<Record<string, unknown> | null> {
  const { rows } = await client.query(
    `
    SELECT
      ${resumeSelectProjection}
    FROM resumes r
    LEFT JOIN LATERAL (
      SELECT
        COUNT(*)::int AS usage_count,
        MAX(a.applied_at) AS last_used_at
      FROM applications a
      WHERE a.resume_id = r.id
    ) usage_stats ON true
    WHERE r.id = $1
    `,
    [id],
  );

  return rows[0] ?? null;
}

async function fetchResumeDetailById(
  client: Queryable,
  id: string,
): Promise<Record<string, unknown> | null> {
  const { rows } = await client.query(
    `
    SELECT
      ${resumeSelectProjection},
      COALESCE((
        SELECT json_agg(app_row ORDER BY (app_row->>'appliedAt') DESC)
        FROM (
          SELECT json_build_object(
            'id', a.id,
            'title', a.title,
            'status', a.status,
            'appliedAt', a.applied_at,
            'companyName', c.name,
            'archivedAt', a.archived_at
          ) AS app_row
          FROM applications a
          INNER JOIN companies c ON c.id = a.company_id
          WHERE a.resume_id = r.id
          ORDER BY a.applied_at DESC
          LIMIT 80
        ) recent
      ), '[]'::json) AS applications
    FROM resumes r
    LEFT JOIN LATERAL (
      SELECT
        COUNT(*)::int AS usage_count,
        MAX(a.applied_at) AS last_used_at
      FROM applications a
      WHERE a.resume_id = r.id
    ) usage_stats ON true
    WHERE r.id = $1
    `,
    [id],
  );

  return rows[0] ?? null;
}

function inferMimeTypeFromExtension(extension: string): string {
  if (extension === "pdf") {
    return "application/pdf";
  }

  if (extension === "tex") {
    return "text/plain; charset=utf-8";
  }

  if (extension === "zip") {
    return "application/zip";
  }

  return "application/octet-stream";
}

function isUniqueViolation(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: string }).code === "23505"
  );
}
