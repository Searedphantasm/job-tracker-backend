import { Router } from "express";
import { z } from "zod";

import { pool } from "../db/pool.js";
import { withTransaction } from "../db/transaction.js";
import {
  applicationPayloadSchema,
  listApplicationsPageQuerySchema,
  listApplicationsQuerySchema,
  patchApplicationPayloadSchema,
} from "../schemas/api-schemas.js";
import {
  createActivity,
  getApplicationById,
  getRawApplication,
  resolveCompanyId,
  resolveResumeId,
  syncApplicationTags,
  upsertPosting,
} from "../services/application-service.js";
import {
  isSameDateValue,
  normalizeOptionalString,
  normalizeStatusKey,
  parseOptionalDate,
} from "../utils/value-utils.js";

type ListApplicationsFilters = z.infer<typeof listApplicationsQuerySchema>;

function buildApplicationsWhereClause(query: ListApplicationsFilters): {
  whereClause: string;
  values: Array<string | number | string[]>;
} {
  const statuses = query.status
    .split(",")
    .map((status) => status.trim())
    .filter(Boolean);

  const filters: string[] = [];
  const values: Array<string | number | string[]> = [];

  if (query.q.trim()) {
    values.push(`%${query.q.trim()}%`);
    const idx = values.length;

    filters.push(`
      (
        a.title ILIKE $${idx}
        OR c.name ILIKE $${idx}
        OR c.private_notes ILIKE $${idx}
        OR COALESCE(jp.posting_text, '') ILIKE $${idx}
        OR EXISTS (
          SELECT 1
          FROM application_notes n
          WHERE n.application_id = a.id
            AND n.content ILIKE $${idx}
        )
        OR EXISTS (
          SELECT 1
          FROM application_tags at
          INNER JOIN tags tg ON tg.id = at.tag_id
          WHERE at.application_id = a.id
            AND tg.name ILIKE $${idx}
        )
      )
    `);
  }

  if (statuses.length > 0) {
    values.push(statuses);
    filters.push(`a.status = ANY($${values.length}::text[])`);
  }

  if (query.archived === "active") {
    filters.push("a.archived_at IS NULL");
  } else if (query.archived === "archived") {
    filters.push("a.archived_at IS NOT NULL");
  }

  if (query.companyId) {
    values.push(query.companyId);
    filters.push(`a.company_id = $${values.length}`);
  }

  if (query.channel.trim()) {
    values.push(query.channel.trim());
    filters.push(`COALESCE(a.channel, '') = $${values.length}`);
  }

  if (query.updatedWithinDays) {
    values.push(Number(query.updatedWithinDays));
    filters.push(`a.last_activity_at >= NOW() - ($${values.length}::int * INTERVAL '1 day')`);
  }

  return {
    whereClause: filters.length ? `WHERE ${filters.join(" AND ")}` : "",
    values,
  };
}

export function createApplicationRouter(): Router {
  const router = Router();

  router.get("/", async (req, res) => {
    const parsed = listApplicationsQuerySchema.safeParse(req.query);

    if (!parsed.success) {
      res.status(400).json({ error: "INVALID_QUERY" });
      return;
    }

    const query = parsed.data;
    const { whereClause, values } = buildApplicationsWhereClause(query);
    const limit = Math.min(Number(query.limit ?? "150"), 500);

    values.push(limit);

    const { rows } = await pool.query(
      `
      SELECT
        a.id,
        a.title,
        a.status,
        a.channel,
        a.applied_at AS "appliedAt",
        a.follow_up_at AS "followUpAt",
        a.first_reply_at AS "firstReplyAt",
        a.archived_at AS "archivedAt",
        a.last_activity_at AS "lastActivityAt",
        a.last_status_change_at AS "lastStatusChangeAt",
        a.extra,
        a.created_at AS "createdAt",
        a.updated_at AS "updatedAt",

        c.id AS "companyId",
        c.name AS "companyName",
        c.private_notes AS "companyPrivateNotes",

        r.id AS "resumeId",
        r.name AS "resumeName",
        r.version_label AS "resumeVersionLabel",

        jp.id AS "postingId",
        jp.source_url AS "postingUrl",
        LEFT(COALESCE(jp.posting_text, ''), 300) AS "postingPreview",

        latest.activity_type AS "latestActivityType",
        latest.body AS "latestActivityBody",
        latest.created_at AS "latestActivityAt",

        COALESCE((
          SELECT json_agg(
            json_build_object(
              'id', t.id,
              'type', t.activity_type,
              'body', t.body,
              'payload', t.payload,
              'createdAt', t.created_at
            )
            ORDER BY t.created_at DESC
          )
          FROM (
            SELECT id, activity_type, body, payload, created_at
            FROM application_activities
            WHERE application_id = a.id
            ORDER BY created_at DESC
            LIMIT 8
          ) t
        ), '[]'::json) AS timeline,

        COALESCE((
          SELECT json_agg(
            json_build_object(
              'id', n.id,
              'content', n.content,
              'createdAt', n.created_at
            )
            ORDER BY n.created_at DESC
          )
          FROM (
            SELECT id, content, created_at
            FROM application_notes
            WHERE application_id = a.id
            ORDER BY created_at DESC
            LIMIT 5
          ) n
        ), '[]'::json) AS notes,

        COALESCE((
          SELECT json_agg(
            json_build_object(
              'id', tg.id,
              'name', tg.name,
              'category', tg.category
            )
            ORDER BY tg.category ASC, tg.name ASC
          )
          FROM application_tags at
          INNER JOIN tags tg ON tg.id = at.tag_id
          WHERE at.application_id = a.id
        ), '[]'::json) AS tags,

        (SELECT COUNT(*)::int FROM application_notes n WHERE n.application_id = a.id) AS "noteCount",
        (SELECT COUNT(*)::int FROM application_contacts ac WHERE ac.application_id = a.id) AS "contactCount",
        (SELECT COUNT(*)::int FROM application_interviews ai WHERE ai.application_id = a.id) AS "interviewCount",
        (
          SELECT MIN(ai.scheduled_at)
          FROM application_interviews ai
          WHERE
            ai.application_id = a.id
            AND ai.scheduled_at IS NOT NULL
            AND ai.status <> 'cancelled'
            AND ai.scheduled_at >= NOW() - INTERVAL '12 hours'
        ) AS "nextInterviewAt"

      FROM applications a
      INNER JOIN companies c ON c.id = a.company_id
      LEFT JOIN resumes r ON r.id = a.resume_id
      LEFT JOIN job_postings jp ON jp.id = a.job_posting_id
      LEFT JOIN LATERAL (
        SELECT activity_type, body, created_at
        FROM application_activities aa
        WHERE aa.application_id = a.id
        ORDER BY aa.created_at DESC
        LIMIT 1
      ) latest ON true
      ${whereClause}
      ORDER BY a.last_activity_at DESC, a.applied_at DESC
      LIMIT $${values.length}
      `,
      values,
    );

    res.json(rows);
  });

  router.get("/list", async (req, res) => {
    const parsed = listApplicationsPageQuerySchema.safeParse(req.query);

    if (!parsed.success) {
      res.status(400).json({ error: "INVALID_QUERY" });
      return;
    }

    const query = parsed.data;
    const page = Math.max(1, Number(query.page));
    const limit = Math.max(10, Math.min(Number(query.limit), 30));
    const offset = (page - 1) * limit;

    const { whereClause, values: filterValues } = buildApplicationsWhereClause(query);
    const values = [...filterValues];

    values.push(limit);
    const limitParam = values.length;
    values.push(offset);
    const offsetParam = values.length;

    const [listResult, countResult] = await Promise.all([
      pool.query(
        `
      SELECT
        a.id,
        a.title,
        a.status,
        a.channel,
        a.applied_at AS "appliedAt",
        a.archived_at AS "archivedAt",
        a.last_activity_at AS "lastActivityAt",
        c.name AS "companyName"
      FROM applications a
      INNER JOIN companies c ON c.id = a.company_id
      LEFT JOIN job_postings jp ON jp.id = a.job_posting_id
      ${whereClause}
      ORDER BY a.last_activity_at DESC, a.applied_at DESC
      LIMIT $${limitParam}
      OFFSET $${offsetParam}
      `,
        values,
      ),
      pool.query(
        `
      SELECT COUNT(*)::int AS "totalCount"
      FROM applications a
      INNER JOIN companies c ON c.id = a.company_id
      LEFT JOIN job_postings jp ON jp.id = a.job_posting_id
      ${whereClause}
      `,
        filterValues,
      ),
    ]);

    const rows = listResult.rows;
    const total = Number(countResult.rows[0]?.totalCount ?? 0);
    const totalPages = total === 0 ? 0 : Math.ceil(total / limit);
    const from = rows.length === 0 ? 0 : offset + 1;
    const to = rows.length === 0 ? 0 : offset + rows.length;

    res.json({
      items: rows.map((row) => ({
        id: row.id,
        title: row.title,
        status: row.status,
        channel: row.channel,
        appliedAt: row.appliedAt,
        archivedAt: row.archivedAt,
        lastActivityAt: row.lastActivityAt,
        companyName: row.companyName,
      })),
      pagination: {
        page,
        limit,
        total,
        totalPages,
        from,
        to,
      },
      sort: {
        primary: "lastActivityAt",
        secondary: "appliedAt",
        direction: "desc",
      },
    });
  });

  router.get("/:id", async (req, res) => {
    const schema = z.object({ id: z.string().uuid() });
    const parsed = schema.safeParse(req.params);

    if (!parsed.success) {
      res.status(400).json({ error: "INVALID_ID" });
      return;
    }

    const { rows } = await pool.query(
      `
      SELECT
        a.id,
        a.title,
        a.status,
        a.channel,
        a.applied_at AS "appliedAt",
        a.follow_up_at AS "followUpAt",
        a.first_reply_at AS "firstReplyAt",
        a.archived_at AS "archivedAt",
        a.last_activity_at AS "lastActivityAt",
        a.last_status_change_at AS "lastStatusChangeAt",
        a.extra,
        a.created_at AS "createdAt",
        a.updated_at AS "updatedAt",

        c.id AS "companyId",
        c.name AS "companyName",
        c.private_notes AS "companyPrivateNotes",
        c.website_url AS "companyWebsiteUrl",

        r.id AS "resumeId",
        r.name AS "resumeName",
        r.version_label AS "resumeVersionLabel",
        r.notes AS "resumeNotes",
        r.storage_path AS "resumeStoragePath",

        jp.id AS "postingId",
        jp.source_url AS "postingUrl",
        COALESCE(jp.posting_text, '') AS "postingText",
        jp.extra AS "postingExtra",

        COALESCE((
          SELECT json_agg(
            json_build_object(
              'id', t.id,
              'type', t.activity_type,
              'body', t.body,
              'payload', t.payload,
              'createdAt', t.created_at
            )
            ORDER BY t.created_at DESC
          )
          FROM (
            SELECT id, activity_type, body, payload, created_at
            FROM application_activities
            WHERE application_id = a.id
            ORDER BY created_at DESC
            LIMIT 150
          ) t
        ), '[]'::json) AS timeline,

        COALESCE((
          SELECT json_agg(
            json_build_object(
              'id', n.id,
              'content', n.content,
              'createdAt', n.created_at,
              'updatedAt', n.updated_at
            )
            ORDER BY n.created_at DESC
          )
          FROM application_notes n
          WHERE n.application_id = a.id
        ), '[]'::json) AS notes,

        COALESCE((
          SELECT json_agg(
            json_build_object(
              'id', tg.id,
              'name', tg.name,
              'category', tg.category
            )
            ORDER BY tg.category ASC, tg.name ASC
          )
          FROM application_tags at
          INNER JOIN tags tg ON tg.id = at.tag_id
          WHERE at.application_id = a.id
        ), '[]'::json) AS tags,

        COALESCE((
          SELECT json_agg(
            json_build_object(
              'id', ac.id,
              'applicationId', ac.application_id,
              'fullName', ac.full_name,
              'roleTitle', ac.role_title,
              'email', ac.email,
              'linkedinUrl', ac.linkedin_url,
              'notes', ac.notes,
              'lastContactAt', ac.last_contact_at,
              'createdAt', ac.created_at,
              'updatedAt', ac.updated_at
            )
            ORDER BY COALESCE(ac.last_contact_at, ac.created_at) DESC
          )
          FROM application_contacts ac
          WHERE ac.application_id = a.id
        ), '[]'::json) AS contacts,

        COALESCE((
          SELECT json_agg(t.obj ORDER BY t.sort_ts DESC)
          FROM (
            SELECT
              COALESCE(ai.scheduled_at, ai.created_at) AS sort_ts,
              json_build_object(
                'id', ai.id,
                'applicationId', ai.application_id,
                'roundLabel', ai.round_label,
                'roundType', ai.round_type,
                'status', ai.status,
                'scheduledAt', ai.scheduled_at,
                'completedAt', ai.completed_at,
                'interviewerName', ai.interviewer_name,
                'interviewerRole', ai.interviewer_role,
                'interviewerNotes', ai.interviewer_notes,
                'decision', ai.decision,
                'decisionAt', ai.decision_at,
                'decisionNotes', ai.decision_notes,
                'createdAt', ai.created_at,
                'updatedAt', ai.updated_at,
                'events', COALESCE((
                  SELECT json_agg(
                    json_build_object(
                      'id', aie.id,
                      'interviewId', aie.interview_id,
                      'applicationId', aie.application_id,
                      'eventType', aie.event_type,
                      'body', aie.body,
                      'payload', aie.payload,
                      'createdAt', aie.created_at
                    )
                    ORDER BY aie.created_at ASC
                  )
                  FROM application_interview_events aie
                  WHERE aie.interview_id = ai.id
                ), '[]'::json)
              ) AS obj
            FROM application_interviews ai
            WHERE ai.application_id = a.id
          ) t
        ), '[]'::json) AS interviews,

        (SELECT COUNT(*)::int FROM application_notes n WHERE n.application_id = a.id) AS "noteCount",
        (SELECT COUNT(*)::int FROM application_contacts ac WHERE ac.application_id = a.id) AS "contactCount",
        (SELECT COUNT(*)::int FROM application_interviews ai WHERE ai.application_id = a.id) AS "interviewCount",
        (
          SELECT MIN(ai.scheduled_at)
          FROM application_interviews ai
          WHERE
            ai.application_id = a.id
            AND ai.scheduled_at IS NOT NULL
            AND ai.status <> 'cancelled'
            AND ai.scheduled_at >= NOW() - INTERVAL '12 hours'
        ) AS "nextInterviewAt"

      FROM applications a
      INNER JOIN companies c ON c.id = a.company_id
      LEFT JOIN resumes r ON r.id = a.resume_id
      LEFT JOIN job_postings jp ON jp.id = a.job_posting_id
      WHERE a.id = $1
      `,
      [parsed.data.id],
    );

    if (!rows[0]) {
      res.status(404).json({ error: "NOT_FOUND" });
      return;
    }

    res.json(rows[0]);
  });

  router.post("/", async (req, res) => {
    const parsed = applicationPayloadSchema.safeParse(req.body);

    if (!parsed.success) {
      res.status(400).json({ error: "INVALID_PAYLOAD", details: parsed.error.flatten() });
      return;
    }

    const payload = parsed.data;

    const result = await withTransaction(async (client) => {
      const companyId = await resolveCompanyId(client, payload.company);
      const resumeId = await resolveResumeId(client, payload.resume);
      const postingId = await upsertPosting(client, payload.posting, null);

      const appliedAt = parseOptionalDate(payload.appliedAt) ?? new Date();
      const followUpAt = parseOptionalDate(payload.followUpAt);
      const firstReplyAt = parseOptionalDate(payload.firstReplyAt);

      const insert = await client.query(
        `
        INSERT INTO applications (
          title,
          status,
          company_id,
          resume_id,
          job_posting_id,
          channel,
          applied_at,
          follow_up_at,
          first_reply_at,
          last_activity_at,
          last_status_change_at,
          extra,
          created_at,
          updated_at
        )
        VALUES (
          $1,
          $2,
          $3,
          $4,
          $5,
          $6,
          $7,
          $8,
          $9,
          NOW(),
          NOW(),
          $10::jsonb,
          NOW(),
          NOW()
        )
        RETURNING id
        `,
        [
          payload.title.trim(),
          normalizeStatusKey(payload.status),
          companyId,
          resumeId,
          postingId,
          normalizeOptionalString(payload.channel),
          appliedAt,
          followUpAt,
          firstReplyAt,
          JSON.stringify(payload.extra ?? {}),
        ],
      );

      const applicationId = insert.rows[0]?.id as string;
      await syncApplicationTags(client, applicationId, payload.tags);

      await createActivity(client, {
        applicationId,
        type: "application_created",
        body: `درخواست برای ${payload.title.trim()} ثبت شد`,
        payload: {
          status: normalizeStatusKey(payload.status),
        },
      });

      if (payload.notes?.trim()) {
        await client.query(
          `
          INSERT INTO application_notes (application_id, content, created_at, updated_at)
          VALUES ($1, $2, NOW(), NOW())
          `,
          [applicationId, payload.notes.trim()],
        );

        await createActivity(client, {
          applicationId,
          type: "note_added",
          body: "یادداشت اولیه اضافه شد",
          payload: { note: payload.notes.trim() },
        });
      }

      if (followUpAt) {
        await createActivity(client, {
          applicationId,
          type: "followup_set",
          body: "پیگیری زمان‌بندی شد",
          payload: { followUpAt },
        });
      }

      if (firstReplyAt) {
        await createActivity(client, {
          applicationId,
          type: "first_reply_set",
          body: "اولین پاسخ ثبت شد",
          payload: { firstReplyAt },
        });
      }

      const full = await getApplicationById(client, applicationId);
      return full;
    });

    res.status(201).json(result);
  });

  router.patch("/:id", async (req, res) => {
    const idSchema = z.object({ id: z.string().uuid() });
    const idParsed = idSchema.safeParse(req.params);
    const payloadParsed = patchApplicationPayloadSchema.safeParse(req.body);

    if (!idParsed.success || !payloadParsed.success) {
      res.status(400).json({ error: "INVALID_PAYLOAD" });
      return;
    }

    const applicationId = idParsed.data.id;
    const payload = payloadParsed.data;

    const updated = await withTransaction(async (client) => {
      const existing = await getRawApplication(client, applicationId);

      if (!existing) {
        return null;
      }

      const companyId = payload.company
        ? await resolveCompanyId(client, payload.company)
        : existing.company_id;

      let resumeId: string | null = existing.resume_id;

      if (payload.resume === null) {
        resumeId = null;
      } else if (payload.resume) {
        resumeId = await resolveResumeId(client, payload.resume);
      }

      const postingId = payload.posting
        ? await upsertPosting(client, payload.posting, existing.job_posting_id)
        : existing.job_posting_id;

      const nextStatus = payload.status !== undefined ? normalizeStatusKey(payload.status) : existing.status;

      const appliedAt =
        payload.appliedAt !== undefined ? parseOptionalDate(payload.appliedAt) : existing.applied_at;

      const followUpAt =
        payload.followUpAt !== undefined ? parseOptionalDate(payload.followUpAt) : existing.follow_up_at;

      const firstReplyAt =
        payload.firstReplyAt !== undefined ? parseOptionalDate(payload.firstReplyAt) : existing.first_reply_at;

      const nextChannel =
        payload.channel !== undefined
          ? normalizeOptionalString(payload.channel)
          : existing.channel;

      await client.query(
        `
        UPDATE applications
        SET
          title = COALESCE($2, title),
          status = $3,
          company_id = $4,
          resume_id = $5,
          job_posting_id = $6,
          applied_at = COALESCE($7, applied_at),
          follow_up_at = $8,
          channel = $9,
          first_reply_at = $10,
          extra = COALESCE($11::jsonb, extra),
          updated_at = NOW(),
          last_status_change_at = CASE
            WHEN status <> $3 THEN NOW()
            ELSE last_status_change_at
          END,
          last_activity_at = NOW()
        WHERE id = $1
        `,
        [
          applicationId,
          payload.title?.trim() ?? null,
          nextStatus,
          companyId,
          resumeId,
          postingId,
          appliedAt,
          followUpAt,
          nextChannel,
          firstReplyAt,
          payload.extra ? JSON.stringify(payload.extra) : null,
        ],
      );

      if (payload.tags !== undefined) {
        await syncApplicationTags(client, applicationId, payload.tags);
        await createActivity(client, {
          applicationId,
          type: "tags_updated",
          body: "برچسب‌ها به‌روزرسانی شد",
        });
      }

      if (payload.status !== undefined && normalizeStatusKey(payload.status) !== existing.status) {
        await createActivity(client, {
          applicationId,
          type: "status_changed",
          body: `وضعیت به ${normalizeStatusKey(payload.status)} تغییر کرد`,
          payload: {
            from: existing.status,
            to: normalizeStatusKey(payload.status),
          },
        });
      }

      if (payload.followUpAt !== undefined && String(existing.follow_up_at ?? "") !== String(followUpAt ?? "")) {
        await createActivity(client, {
          applicationId,
          type: "followup_set",
          body: followUpAt ? "تاریخ پیگیری تغییر کرد" : "تاریخ پیگیری حذف شد",
          payload: { followUpAt },
        });
      }

      if (payload.firstReplyAt !== undefined && !isSameDateValue(existing.first_reply_at, firstReplyAt)) {
        await createActivity(client, {
          applicationId,
          type: "first_reply_set",
          body: firstReplyAt ? "زمان اولین پاسخ ثبت شد" : "زمان اولین پاسخ حذف شد",
          payload: { firstReplyAt },
        });
      }

      if (payload.channel !== undefined && (existing.channel ?? "") !== (nextChannel ?? "")) {
        await createActivity(client, {
          applicationId,
          type: "channel_updated",
          body: nextChannel ? "کانال اپلای به‌روزرسانی شد" : "کانال اپلای حذف شد",
          payload: { channel: nextChannel },
        });
      }

      if (payload.title !== undefined && payload.title.trim() !== existing.title) {
        await createActivity(client, {
          applicationId,
          type: "application_updated",
          body: "عنوان موقعیت به‌روزرسانی شد",
          payload: { title: payload.title.trim() },
        });
      }

      return getApplicationById(client, applicationId);
    });

    if (!updated) {
      res.status(404).json({ error: "NOT_FOUND" });
      return;
    }

    res.json(updated);
  });

  router.patch("/:id/status", async (req, res) => {
    const paramsSchema = z.object({ id: z.string().uuid() });
    const bodySchema = z.object({ status: z.string().min(1).max(80) });

    const parsedParams = paramsSchema.safeParse(req.params);
    const parsedBody = bodySchema.safeParse(req.body);

    if (!parsedParams.success || !parsedBody.success) {
      res.status(400).json({ error: "INVALID_PAYLOAD" });
      return;
    }

    const nextStatus = normalizeStatusKey(parsedBody.data.status);

    const updated = await withTransaction(async (client) => {
      const current = await getRawApplication(client, parsedParams.data.id);

      if (!current) {
        return null;
      }

      if (current.status === nextStatus) {
        return getApplicationById(client, current.id);
      }

      await client.query(
        `
        UPDATE applications
        SET
          status = $2,
          last_status_change_at = NOW(),
          last_activity_at = NOW(),
          updated_at = NOW()
        WHERE id = $1
        `,
        [current.id, nextStatus],
      );

      await createActivity(client, {
        applicationId: current.id,
        type: "status_changed",
        body: `وضعیت از ${current.status} به ${nextStatus} تغییر کرد`,
        payload: { from: current.status, to: nextStatus },
      });

      return getApplicationById(client, current.id);
    });

    if (!updated) {
      res.status(404).json({ error: "NOT_FOUND" });
      return;
    }

    res.json(updated);
  });

  router.patch("/:id/archive", async (req, res) => {
    const paramsSchema = z.object({ id: z.string().uuid() });
    const bodySchema = z.object({ archived: z.boolean() });

    const parsedParams = paramsSchema.safeParse(req.params);
    const parsedBody = bodySchema.safeParse(req.body);

    if (!parsedParams.success || !parsedBody.success) {
      res.status(400).json({ error: "INVALID_PAYLOAD" });
      return;
    }

    const updated = await withTransaction(async (client) => {
      const current = await getRawApplication(client, parsedParams.data.id);

      if (!current) {
        return null;
      }

      const shouldArchive = parsedBody.data.archived;
      const isCurrentlyArchived = Boolean(current.archived_at);

      if (isCurrentlyArchived === shouldArchive) {
        return getApplicationById(client, current.id);
      }

      await client.query(
        `
        UPDATE applications
        SET
          archived_at = $2,
          last_activity_at = NOW(),
          updated_at = NOW()
        WHERE id = $1
        `,
        [current.id, shouldArchive ? new Date() : null],
      );

      await createActivity(client, {
        applicationId: current.id,
        type: "archive_toggled",
        body: shouldArchive ? "درخواست آرشیو شد" : "درخواست از آرشیو خارج شد",
        payload: { archived: shouldArchive },
      });

      return getApplicationById(client, current.id);
    });

    if (!updated) {
      res.status(404).json({ error: "NOT_FOUND" });
      return;
    }

    res.json(updated);
  });

  router.post("/:id/notes", async (req, res) => {
    const paramsSchema = z.object({ id: z.string().uuid() });
    const bodySchema = z.object({ content: z.string().min(1).max(8000) });

    const parsedParams = paramsSchema.safeParse(req.params);
    const parsedBody = bodySchema.safeParse(req.body);

    if (!parsedParams.success || !parsedBody.success) {
      res.status(400).json({ error: "INVALID_PAYLOAD" });
      return;
    }

    const note = await withTransaction(async (client) => {
      const exists = await getRawApplication(client, parsedParams.data.id);

      if (!exists) {
        return null;
      }

      const insert = await client.query(
        `
        INSERT INTO application_notes (application_id, content, created_at, updated_at)
        VALUES ($1, $2, NOW(), NOW())
        RETURNING id, application_id AS "applicationId", content, created_at AS "createdAt", updated_at AS "updatedAt"
        `,
        [parsedParams.data.id, parsedBody.data.content.trim()],
      );

      await client.query(
        `
        UPDATE applications
        SET last_activity_at = NOW(), updated_at = NOW()
        WHERE id = $1
        `,
        [parsedParams.data.id],
      );

      await createActivity(client, {
        applicationId: parsedParams.data.id,
        type: "note_added",
        body: "یادداشت جدید ثبت شد",
        payload: { note: parsedBody.data.content.trim() },
      });

      return insert.rows[0];
    });

    if (!note) {
      res.status(404).json({ error: "NOT_FOUND" });
      return;
    }

    res.status(201).json(note);
  });

  router.get("/:id/activities", async (req, res) => {
    const schema = z.object({ id: z.string().uuid() });
    const parsed = schema.safeParse(req.params);

    if (!parsed.success) {
      res.status(400).json({ error: "INVALID_ID" });
      return;
    }

    const { rows } = await pool.query(
      `
      SELECT
        id,
        activity_type AS type,
        body,
        payload,
        created_at AS "createdAt"
      FROM application_activities
      WHERE application_id = $1
      ORDER BY created_at DESC
      LIMIT 300
      `,
      [parsed.data.id],
    );

    res.json(rows);
  });

  return router;
}
