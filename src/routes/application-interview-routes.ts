import { Router } from "express";
import type { PoolClient } from "pg";
import { z } from "zod";

import { pool } from "../db/pool.js";
import { withTransaction } from "../db/transaction.js";
import { createActivity, getRawApplication } from "../services/application-service.js";
import {
  isSameDateValue,
  normalizeOptionalString,
  parseOptionalDate,
} from "../utils/value-utils.js";

const applicationIdSchema = z.object({ id: z.string().uuid() });

const interviewPayloadSchema = z.object({
  roundLabel: z.string().min(1).max(220),
  roundType: z.string().max(100).optional(),
  status: z.string().max(80).optional(),
  scheduledAt: z.string().optional().nullable(),
  completedAt: z.string().optional().nullable(),
  interviewerName: z.string().max(180).optional().nullable(),
  interviewerRole: z.string().max(180).optional().nullable(),
  interviewerNotes: z.string().max(8000).optional(),
  decision: z.string().max(80).optional().nullable(),
  decisionAt: z.string().optional().nullable(),
  decisionNotes: z.string().max(8000).optional(),
});

const patchInterviewPayloadSchema = interviewPayloadSchema.partial();

const interviewEventPayloadSchema = z.object({
  eventType: z.string().min(1).max(80).optional(),
  body: z.string().min(1).max(500),
  payload: z.record(z.string(), z.unknown()).optional(),
  createdAt: z.string().optional(),
});

type InterviewRow = {
  id: string;
  applicationId: string;
  roundLabel: string;
  roundType: string;
  status: string;
  scheduledAt: string | null;
  completedAt: string | null;
  interviewerName: string | null;
  interviewerRole: string | null;
  interviewerNotes: string;
  decision: string | null;
  decisionAt: string | null;
  decisionNotes: string;
  createdAt: string;
  updatedAt: string;
  events: unknown[];
};

export function createApplicationInterviewRouter(): Router {
  const router = Router();

  router.get("/:id/interviews", async (req, res) => {
    const parsed = applicationIdSchema.safeParse(req.params);

    if (!parsed.success) {
      res.status(400).json({ error: "INVALID_ID" });
      return;
    }

    const app = await pool.query("SELECT id FROM applications WHERE id = $1", [parsed.data.id]);

    if (!app.rows[0]) {
      res.status(404).json({ error: "NOT_FOUND" });
      return;
    }

    const rows = await listInterviews(parsed.data.id);
    res.json(rows);
  });

  router.post("/:id/interviews", async (req, res) => {
    const paramsParsed = applicationIdSchema.safeParse(req.params);
    const bodyParsed = interviewPayloadSchema.safeParse(req.body);

    if (!paramsParsed.success || !bodyParsed.success) {
      res.status(400).json({ error: "INVALID_PAYLOAD" });
      return;
    }

    const created = await withTransaction(async (client) => {
      const application = await getRawApplication(client, paramsParsed.data.id);

      if (!application) {
        return null;
      }

      const payload = bodyParsed.data;
      const scheduledAt = parseOptionalDate(payload.scheduledAt);
      const completedAt = parseOptionalDate(payload.completedAt);
      const decisionAt = parseOptionalDate(payload.decisionAt);

      const insert = await client.query(
        `
        INSERT INTO application_interviews (
          application_id,
          round_label,
          round_type,
          status,
          scheduled_at,
          completed_at,
          interviewer_name,
          interviewer_role,
          interviewer_notes,
          decision,
          decision_at,
          decision_notes,
          created_at,
          updated_at
        )
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, NOW(), NOW())
        RETURNING id
        `,
        [
          paramsParsed.data.id,
          payload.roundLabel.trim(),
          payload.roundType?.trim() || "general",
          payload.status?.trim() || "scheduled",
          scheduledAt,
          completedAt,
          normalizeOptionalString(payload.interviewerName),
          normalizeOptionalString(payload.interviewerRole),
          payload.interviewerNotes?.trim() ?? "",
          normalizeOptionalString(payload.decision),
          decisionAt,
          payload.decisionNotes?.trim() ?? "",
        ],
      );

      const interviewId = insert.rows[0].id as string;

      await insertInterviewEvent(client, {
        interviewId,
        applicationId: paramsParsed.data.id,
        eventType: "round_created",
        body: `راند ${payload.roundLabel.trim()} ایجاد شد`,
      });

      if (scheduledAt) {
        await insertInterviewEvent(client, {
          interviewId,
          applicationId: paramsParsed.data.id,
          eventType: "scheduled",
          body: "زمان مصاحبه ثبت شد",
          payload: { scheduledAt },
        });
      }

      if (decisionAt || payload.decision) {
        await insertInterviewEvent(client, {
          interviewId,
          applicationId: paramsParsed.data.id,
          eventType: "decision_recorded",
          body: payload.decision?.trim()
            ? `تصمیم راند ثبت شد: ${payload.decision.trim()}`
            : "تصمیم راند ثبت شد",
          payload: {
            decision: normalizeOptionalString(payload.decision),
            decisionAt,
          },
        });
      }

      await client.query(
        `
        UPDATE applications
        SET last_activity_at = NOW(), updated_at = NOW()
        WHERE id = $1
        `,
        [paramsParsed.data.id],
      );

      await createActivity(client, {
        applicationId: paramsParsed.data.id,
        type: "interview_round_added",
        body: `راند مصاحبه ${payload.roundLabel.trim()} اضافه شد`,
        payload: {
          interviewId,
          roundType: payload.roundType?.trim() || "general",
          status: payload.status?.trim() || "scheduled",
        },
      });

      const rows = await listInterviews(paramsParsed.data.id, client);
      return rows.find((item) => item.id === interviewId) ?? null;
    });

    if (!created) {
      res.status(404).json({ error: "NOT_FOUND" });
      return;
    }

    res.status(201).json(created);
  });

  router.patch("/:id/interviews/:interviewId", async (req, res) => {
    const paramsParsed = z
      .object({
        id: z.string().uuid(),
        interviewId: z.string().uuid(),
      })
      .safeParse(req.params);
    const bodyParsed = patchInterviewPayloadSchema.safeParse(req.body);

    if (!paramsParsed.success || !bodyParsed.success) {
      res.status(400).json({ error: "INVALID_PAYLOAD" });
      return;
    }

    const updated = await withTransaction(async (client) => {
      const current = await client.query(
        `
        SELECT
          id,
          round_label,
          round_type,
          status,
          scheduled_at,
          completed_at,
          interviewer_name,
          interviewer_role,
          interviewer_notes,
          decision,
          decision_at,
          decision_notes
        FROM application_interviews
        WHERE id = $1 AND application_id = $2
        `,
        [paramsParsed.data.interviewId, paramsParsed.data.id],
      );

      const existing = current.rows[0] as
        | {
            id: string;
            round_label: string;
            round_type: string;
            status: string;
            scheduled_at: string | Date | null;
            completed_at: string | Date | null;
            interviewer_name: string | null;
            interviewer_role: string | null;
            interviewer_notes: string;
            decision: string | null;
            decision_at: string | Date | null;
            decision_notes: string;
          }
        | undefined;

      if (!existing) {
        return null;
      }

      const payload = bodyParsed.data;

      const nextRoundLabel = payload.roundLabel?.trim() ?? existing.round_label;
      const nextRoundType = payload.roundType?.trim() ?? existing.round_type;
      const nextStatus = payload.status?.trim() ?? existing.status;
      const nextScheduledAt =
        payload.scheduledAt !== undefined
          ? parseOptionalDate(payload.scheduledAt)
          : existing.scheduled_at;
      const nextCompletedAt =
        payload.completedAt !== undefined
          ? parseOptionalDate(payload.completedAt)
          : existing.completed_at;
      const nextInterviewerName =
        payload.interviewerName !== undefined
          ? normalizeOptionalString(payload.interviewerName)
          : existing.interviewer_name;
      const nextInterviewerRole =
        payload.interviewerRole !== undefined
          ? normalizeOptionalString(payload.interviewerRole)
          : existing.interviewer_role;
      const nextInterviewerNotes =
        payload.interviewerNotes !== undefined
          ? payload.interviewerNotes.trim()
          : existing.interviewer_notes;
      const nextDecision =
        payload.decision !== undefined ? normalizeOptionalString(payload.decision) : existing.decision;
      const nextDecisionAt =
        payload.decisionAt !== undefined ? parseOptionalDate(payload.decisionAt) : existing.decision_at;
      const nextDecisionNotes =
        payload.decisionNotes !== undefined ? payload.decisionNotes.trim() : existing.decision_notes;

      await client.query(
        `
        UPDATE application_interviews
        SET
          round_label = $3,
          round_type = $4,
          status = $5,
          scheduled_at = $6,
          completed_at = $7,
          interviewer_name = $8,
          interviewer_role = $9,
          interviewer_notes = $10,
          decision = $11,
          decision_at = $12,
          decision_notes = $13,
          updated_at = NOW()
        WHERE id = $1 AND application_id = $2
        `,
        [
          paramsParsed.data.interviewId,
          paramsParsed.data.id,
          nextRoundLabel,
          nextRoundType,
          nextStatus,
          nextScheduledAt,
          nextCompletedAt,
          nextInterviewerName,
          nextInterviewerRole,
          nextInterviewerNotes,
          nextDecision,
          nextDecisionAt,
          nextDecisionNotes,
        ],
      );

      if (payload.roundLabel !== undefined && payload.roundLabel.trim() !== existing.round_label) {
        await insertInterviewEvent(client, {
          interviewId: paramsParsed.data.interviewId,
          applicationId: paramsParsed.data.id,
          eventType: "round_renamed",
          body: `عنوان راند به ${nextRoundLabel} تغییر کرد`,
        });
      }

      if (payload.status !== undefined && nextStatus !== existing.status) {
        await insertInterviewEvent(client, {
          interviewId: paramsParsed.data.interviewId,
          applicationId: paramsParsed.data.id,
          eventType: "status_updated",
          body: `وضعیت راند از ${existing.status} به ${nextStatus} تغییر کرد`,
          payload: {
            from: existing.status,
            to: nextStatus,
          },
        });
      }

      if (payload.scheduledAt !== undefined && !isSameDateValue(existing.scheduled_at, nextScheduledAt)) {
        await insertInterviewEvent(client, {
          interviewId: paramsParsed.data.interviewId,
          applicationId: paramsParsed.data.id,
          eventType: "schedule_updated",
          body: nextScheduledAt ? "زمان‌بندی راند تغییر کرد" : "زمان‌بندی راند حذف شد",
          payload: { scheduledAt: nextScheduledAt },
        });
      }

      if (payload.completedAt !== undefined && !isSameDateValue(existing.completed_at, nextCompletedAt)) {
        await insertInterviewEvent(client, {
          interviewId: paramsParsed.data.interviewId,
          applicationId: paramsParsed.data.id,
          eventType: "completion_updated",
          body: nextCompletedAt ? "زمان پایان راند ثبت شد" : "زمان پایان راند حذف شد",
          payload: { completedAt: nextCompletedAt },
        });
      }

      if (
        (payload.decision !== undefined && nextDecision !== existing.decision) ||
        (payload.decisionAt !== undefined && !isSameDateValue(existing.decision_at, nextDecisionAt)) ||
        (payload.decisionNotes !== undefined && nextDecisionNotes !== existing.decision_notes)
      ) {
        await insertInterviewEvent(client, {
          interviewId: paramsParsed.data.interviewId,
          applicationId: paramsParsed.data.id,
          eventType: "decision_updated",
          body: nextDecision ? `تصمیم راند به ${nextDecision} به‌روزرسانی شد` : "تصمیم راند پاک شد",
          payload: {
            decision: nextDecision,
            decisionAt: nextDecisionAt,
            decisionNotes: nextDecisionNotes,
          },
        });
      }

      if (payload.interviewerNotes !== undefined && nextInterviewerNotes !== existing.interviewer_notes) {
        await insertInterviewEvent(client, {
          interviewId: paramsParsed.data.interviewId,
          applicationId: paramsParsed.data.id,
          eventType: "interviewer_notes_updated",
          body: "یادداشت مصاحبه‌کننده به‌روزرسانی شد",
        });
      }

      await client.query(
        `
        UPDATE applications
        SET last_activity_at = NOW(), updated_at = NOW()
        WHERE id = $1
        `,
        [paramsParsed.data.id],
      );

      await createActivity(client, {
        applicationId: paramsParsed.data.id,
        type: "interview_round_updated",
        body: `راند مصاحبه ${nextRoundLabel} به‌روزرسانی شد`,
        payload: {
          interviewId: paramsParsed.data.interviewId,
        },
      });

      const rows = await listInterviews(paramsParsed.data.id, client);
      return rows.find((item) => item.id === paramsParsed.data.interviewId) ?? null;
    });

    if (!updated) {
      res.status(404).json({ error: "NOT_FOUND" });
      return;
    }

    res.json(updated);
  });

  router.post("/:id/interviews/:interviewId/events", async (req, res) => {
    const paramsParsed = z
      .object({
        id: z.string().uuid(),
        interviewId: z.string().uuid(),
      })
      .safeParse(req.params);
    const bodyParsed = interviewEventPayloadSchema.safeParse(req.body);

    if (!paramsParsed.success || !bodyParsed.success) {
      res.status(400).json({ error: "INVALID_PAYLOAD" });
      return;
    }

    const event = await withTransaction(async (client) => {
      const current = await client.query(
        `
        SELECT id
        FROM application_interviews
        WHERE id = $1 AND application_id = $2
        `,
        [paramsParsed.data.interviewId, paramsParsed.data.id],
      );

      if (!current.rows[0]) {
        return null;
      }

      const inserted = await insertInterviewEvent(client, {
        interviewId: paramsParsed.data.interviewId,
        applicationId: paramsParsed.data.id,
        eventType: bodyParsed.data.eventType?.trim() || "note",
        body: bodyParsed.data.body.trim(),
        payload: bodyParsed.data.payload,
        createdAt: parseOptionalDate(bodyParsed.data.createdAt),
      });

      await client.query(
        `
        UPDATE applications
        SET last_activity_at = NOW(), updated_at = NOW()
        WHERE id = $1
        `,
        [paramsParsed.data.id],
      );

      await createActivity(client, {
        applicationId: paramsParsed.data.id,
        type: "interview_event_added",
        body: `رویداد جدید برای راند مصاحبه ثبت شد`,
        payload: {
          interviewId: paramsParsed.data.interviewId,
          eventType: bodyParsed.data.eventType?.trim() || "note",
        },
      });

      return inserted;
    });

    if (!event) {
      res.status(404).json({ error: "NOT_FOUND" });
      return;
    }

    res.status(201).json(event);
  });

  router.delete("/:id/interviews/:interviewId", async (req, res) => {
    const paramsParsed = z
      .object({
        id: z.string().uuid(),
        interviewId: z.string().uuid(),
      })
      .safeParse(req.params);

    if (!paramsParsed.success) {
      res.status(400).json({ error: "INVALID_ID" });
      return;
    }

    const removed = await withTransaction(async (client) => {
      const current = await client.query(
        `
        SELECT id, round_label
        FROM application_interviews
        WHERE id = $1 AND application_id = $2
        `,
        [paramsParsed.data.interviewId, paramsParsed.data.id],
      );

      const existing = current.rows[0] as { id: string; round_label: string } | undefined;

      if (!existing) {
        return null;
      }

      await client.query(
        `
        DELETE FROM application_interviews
        WHERE id = $1
        `,
        [paramsParsed.data.interviewId],
      );

      await client.query(
        `
        UPDATE applications
        SET last_activity_at = NOW(), updated_at = NOW()
        WHERE id = $1
        `,
        [paramsParsed.data.id],
      );

      await createActivity(client, {
        applicationId: paramsParsed.data.id,
        type: "interview_round_removed",
        body: `راند مصاحبه ${existing.round_label} حذف شد`,
        payload: {
          interviewId: paramsParsed.data.interviewId,
        },
      });

      return true;
    });

    if (!removed) {
      res.status(404).json({ error: "NOT_FOUND" });
      return;
    }

    res.json({ ok: true });
  });

  return router;
}

async function listInterviews(applicationId: string, clientParam?: PoolClient): Promise<InterviewRow[]> {
  if (clientParam) {
    const { rows } = await clientParam.query(
      `
      SELECT
        ai.id,
        ai.application_id AS "applicationId",
        ai.round_label AS "roundLabel",
        ai.round_type AS "roundType",
        ai.status,
        ai.scheduled_at AS "scheduledAt",
        ai.completed_at AS "completedAt",
        ai.interviewer_name AS "interviewerName",
        ai.interviewer_role AS "interviewerRole",
        ai.interviewer_notes AS "interviewerNotes",
        ai.decision,
        ai.decision_at AS "decisionAt",
        ai.decision_notes AS "decisionNotes",
        ai.created_at AS "createdAt",
        ai.updated_at AS "updatedAt",
        COALESCE((
          SELECT json_agg(
            json_build_object(
              'id', aie.id,
              'eventType', aie.event_type,
              'body', aie.body,
              'payload', aie.payload,
              'createdAt', aie.created_at
            )
            ORDER BY aie.created_at ASC
          )
          FROM application_interview_events aie
          WHERE aie.interview_id = ai.id
        ), '[]'::json) AS events
      FROM application_interviews ai
      WHERE ai.application_id = $1
      ORDER BY COALESCE(ai.scheduled_at, ai.created_at) DESC
      `,
      [applicationId],
    );

    return rows as InterviewRow[];
  }

  const { rows } = await pool.query(
    `
    SELECT
      ai.id,
      ai.application_id AS "applicationId",
      ai.round_label AS "roundLabel",
      ai.round_type AS "roundType",
      ai.status,
      ai.scheduled_at AS "scheduledAt",
      ai.completed_at AS "completedAt",
      ai.interviewer_name AS "interviewerName",
      ai.interviewer_role AS "interviewerRole",
      ai.interviewer_notes AS "interviewerNotes",
      ai.decision,
      ai.decision_at AS "decisionAt",
      ai.decision_notes AS "decisionNotes",
      ai.created_at AS "createdAt",
      ai.updated_at AS "updatedAt",
      COALESCE((
        SELECT json_agg(
          json_build_object(
            'id', aie.id,
            'eventType', aie.event_type,
            'body', aie.body,
            'payload', aie.payload,
            'createdAt', aie.created_at
          )
          ORDER BY aie.created_at ASC
        )
        FROM application_interview_events aie
        WHERE aie.interview_id = ai.id
      ), '[]'::json) AS events
    FROM application_interviews ai
    WHERE ai.application_id = $1
    ORDER BY COALESCE(ai.scheduled_at, ai.created_at) DESC
    `,
    [applicationId],
  );

  return rows as InterviewRow[];
}

async function insertInterviewEvent(
  client: PoolClient,
  args: {
    interviewId: string;
    applicationId: string;
    eventType: string;
    body: string;
    payload?: Record<string, unknown>;
    createdAt?: Date | null;
  },
) {
  const { rows } = await client.query(
    `
    INSERT INTO application_interview_events (
      interview_id,
      application_id,
      event_type,
      body,
      payload,
      created_at
    )
    VALUES ($1, $2, $3, $4, $5::jsonb, COALESCE($6, NOW()))
    RETURNING
      id,
      interview_id AS "interviewId",
      application_id AS "applicationId",
      event_type AS "eventType",
      body,
      payload,
      created_at AS "createdAt"
    `,
    [
      args.interviewId,
      args.applicationId,
      args.eventType,
      args.body,
      JSON.stringify(args.payload ?? {}),
      args.createdAt ?? null,
    ],
  );

  return rows[0];
}
