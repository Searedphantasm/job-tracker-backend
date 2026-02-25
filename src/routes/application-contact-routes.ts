import { Router } from "express";
import { z } from "zod";

import { pool } from "../db/pool.js";
import { withTransaction } from "../db/transaction.js";
import { createActivity, getRawApplication } from "../services/application-service.js";
import { normalizeOptionalString, parseOptionalDate } from "../utils/value-utils.js";

const applicationIdSchema = z.object({ id: z.string().uuid() });

const contactCreateSchema = z.object({
  fullName: z.string().min(1).max(180),
  roleTitle: z.string().max(180).optional(),
  email: z.string().max(320).optional().nullable(),
  linkedinUrl: z.string().max(1000).optional().nullable(),
  notes: z.string().max(8000).optional(),
  lastContactAt: z.string().optional().nullable(),
});

const contactUpdateSchema = z.object({
  fullName: z.string().min(1).max(180).optional(),
  roleTitle: z.string().max(180).optional(),
  email: z.string().max(320).optional().nullable(),
  linkedinUrl: z.string().max(1000).optional().nullable(),
  notes: z.string().max(8000).optional(),
  lastContactAt: z.string().optional().nullable(),
});

export function createApplicationContactRouter(): Router {
  const router = Router();

  router.get("/:id/contacts", async (req, res) => {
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

    const { rows } = await pool.query(
      `
      SELECT
        id,
        application_id AS "applicationId",
        full_name AS "fullName",
        role_title AS "roleTitle",
        email,
        linkedin_url AS "linkedinUrl",
        notes,
        last_contact_at AS "lastContactAt",
        created_at AS "createdAt",
        updated_at AS "updatedAt"
      FROM application_contacts
      WHERE application_id = $1
      ORDER BY COALESCE(last_contact_at, created_at) DESC
      `,
      [parsed.data.id],
    );

    res.json(rows);
  });

  router.post("/:id/contacts", async (req, res) => {
    const paramsParsed = applicationIdSchema.safeParse(req.params);
    const bodyParsed = contactCreateSchema.safeParse(req.body);

    if (!paramsParsed.success || !bodyParsed.success) {
      res.status(400).json({ error: "INVALID_PAYLOAD" });
      return;
    }

    const created = await withTransaction(async (client) => {
      const application = await getRawApplication(client, paramsParsed.data.id);

      if (!application) {
        return null;
      }

      const insert = await client.query(
        `
        INSERT INTO application_contacts (
          application_id,
          full_name,
          role_title,
          email,
          linkedin_url,
          notes,
          last_contact_at,
          created_at,
          updated_at
        )
        VALUES ($1, $2, $3, $4, $5, $6, $7, NOW(), NOW())
        RETURNING
          id,
          application_id AS "applicationId",
          full_name AS "fullName",
          role_title AS "roleTitle",
          email,
          linkedin_url AS "linkedinUrl",
          notes,
          last_contact_at AS "lastContactAt",
          created_at AS "createdAt",
          updated_at AS "updatedAt"
        `,
        [
          paramsParsed.data.id,
          bodyParsed.data.fullName.trim(),
          bodyParsed.data.roleTitle?.trim() ?? "",
          normalizeOptionalString(bodyParsed.data.email),
          normalizeOptionalString(bodyParsed.data.linkedinUrl),
          bodyParsed.data.notes?.trim() ?? "",
          parseOptionalDate(bodyParsed.data.lastContactAt),
        ],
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
        type: "contact_added",
        body: `مخاطب ${bodyParsed.data.fullName.trim()} اضافه شد`,
        payload: {
          fullName: bodyParsed.data.fullName.trim(),
          roleTitle: bodyParsed.data.roleTitle?.trim() ?? "",
        },
      });

      return insert.rows[0];
    });

    if (!created) {
      res.status(404).json({ error: "NOT_FOUND" });
      return;
    }

    res.status(201).json(created);
  });

  router.patch("/:id/contacts/:contactId", async (req, res) => {
    const paramsParsed = z
      .object({
        id: z.string().uuid(),
        contactId: z.string().uuid(),
      })
      .safeParse(req.params);
    const bodyParsed = contactUpdateSchema.safeParse(req.body);

    if (!paramsParsed.success || !bodyParsed.success) {
      res.status(400).json({ error: "INVALID_PAYLOAD" });
      return;
    }

    const updated = await withTransaction(async (client) => {
      const application = await getRawApplication(client, paramsParsed.data.id);

      if (!application) {
        return null;
      }

      const current = await client.query(
        `
        SELECT
          id,
          full_name,
          role_title,
          email,
          linkedin_url,
          notes,
          last_contact_at
        FROM application_contacts
        WHERE id = $1 AND application_id = $2
        `,
        [paramsParsed.data.contactId, paramsParsed.data.id],
      );

      const existing = current.rows[0] as
        | {
            id: string;
            full_name: string;
            role_title: string;
            email: string | null;
            linkedin_url: string | null;
            notes: string;
            last_contact_at: string | Date | null;
          }
        | undefined;

      if (!existing) {
        return null;
      }

      const payload = bodyParsed.data;
      const nextFullName = payload.fullName?.trim() ?? existing.full_name;
      const nextRoleTitle = payload.roleTitle?.trim() ?? existing.role_title;
      const nextEmail =
        payload.email !== undefined ? normalizeOptionalString(payload.email) : existing.email;
      const nextLinkedin =
        payload.linkedinUrl !== undefined
          ? normalizeOptionalString(payload.linkedinUrl)
          : existing.linkedin_url;
      const nextNotes = payload.notes !== undefined ? payload.notes.trim() : existing.notes;
      const nextLastContactAt =
        payload.lastContactAt !== undefined
          ? parseOptionalDate(payload.lastContactAt)
          : existing.last_contact_at;

      const update = await client.query(
        `
        UPDATE application_contacts
        SET
          full_name = $3,
          role_title = $4,
          email = $5,
          linkedin_url = $6,
          notes = $7,
          last_contact_at = $8,
          updated_at = NOW()
        WHERE id = $1 AND application_id = $2
        RETURNING
          id,
          application_id AS "applicationId",
          full_name AS "fullName",
          role_title AS "roleTitle",
          email,
          linkedin_url AS "linkedinUrl",
          notes,
          last_contact_at AS "lastContactAt",
          created_at AS "createdAt",
          updated_at AS "updatedAt"
        `,
        [
          paramsParsed.data.contactId,
          paramsParsed.data.id,
          nextFullName,
          nextRoleTitle,
          nextEmail,
          nextLinkedin,
          nextNotes,
          nextLastContactAt,
        ],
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
        type: "contact_updated",
        body: `اطلاعات مخاطب ${nextFullName} به‌روزرسانی شد`,
        payload: {
          contactId: paramsParsed.data.contactId,
        },
      });

      return update.rows[0];
    });

    if (!updated) {
      res.status(404).json({ error: "NOT_FOUND" });
      return;
    }

    res.json(updated);
  });

  router.delete("/:id/contacts/:contactId", async (req, res) => {
    const paramsParsed = z
      .object({
        id: z.string().uuid(),
        contactId: z.string().uuid(),
      })
      .safeParse(req.params);

    if (!paramsParsed.success) {
      res.status(400).json({ error: "INVALID_ID" });
      return;
    }

    const removed = await withTransaction(async (client) => {
      const current = await client.query(
        `
        SELECT id, full_name
        FROM application_contacts
        WHERE id = $1 AND application_id = $2
        `,
        [paramsParsed.data.contactId, paramsParsed.data.id],
      );

      const existing = current.rows[0] as { id: string; full_name: string } | undefined;

      if (!existing) {
        return null;
      }

      await client.query(
        `
        DELETE FROM application_contacts
        WHERE id = $1
        `,
        [paramsParsed.data.contactId],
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
        type: "contact_removed",
        body: `مخاطب ${existing.full_name} حذف شد`,
        payload: {
          contactId: paramsParsed.data.contactId,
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
