import fs from "node:fs/promises";
import path from "node:path";

import type { PoolClient } from "pg";

import { env } from "../config/env.js";
import { withTransaction } from "../db/transaction.js";
import { syncApplicationTags } from "./application-service.js";
import { parseCsvObjects, toCsv } from "../utils/csv-utils.js";
import { normalizeOptionalString, normalizeStatusKey, parseOptionalDate } from "../utils/value-utils.js";

const SNAPSHOT_VERSION = 1;

const SNAPSHOT_TABLES = [
  "statuses",
  "companies",
  "resumes",
  "job_postings",
  "applications",
  "application_notes",
  "application_activities",
  "tags",
  "application_tags",
  "application_contacts",
  "application_interviews",
  "application_interview_events",
] as const;

type SnapshotTable = (typeof SNAPSHOT_TABLES)[number];

type SnapshotData = Record<SnapshotTable, Array<Record<string, unknown>>>;

export type BackupSnapshot = {
  version: number;
  exportedAt: string;
  source: string;
  data: SnapshotData;
};

export type BackupSnapshotFile = {
  fileName: string;
  createdAt: string;
  sizeBytes: number;
};

export type CsvDataset = "applications" | "contacts" | "interviews";

export type CsvImportResult = {
  dataset: CsvDataset;
  inserted: number;
  updated: number;
  skipped: number;
  errors: string[];
};

let backupTimer: NodeJS.Timeout | null = null;
let backupInFlight = false;

export async function exportBackupSnapshot(): Promise<BackupSnapshot> {
  return withTransaction(async (client) => {
    await client.query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ");

    const data: Partial<SnapshotData> = {};

    for (const table of SNAPSHOT_TABLES) {
      const { rows } = await client.query(`SELECT * FROM ${table}`);
      data[table] = rows as Array<Record<string, unknown>>;
    }

    return {
      version: SNAPSHOT_VERSION,
      exportedAt: new Date().toISOString(),
      source: "job-application-tracker",
      data: data as SnapshotData,
    };
  });
}

export async function restoreBackupSnapshot(snapshot: BackupSnapshot): Promise<void> {
  validateSnapshot(snapshot);

  await withTransaction(async (client) => {
    await client.query(
      `
      TRUNCATE TABLE
        application_interview_events,
        application_interviews,
        application_contacts,
        application_tags,
        tags,
        application_notes,
        application_activities,
        applications,
        job_postings,
        resumes,
        companies,
        statuses
      RESTART IDENTITY CASCADE
      `,
    );

    for (const status of snapshot.data.statuses) {
      await client.query(
        `
        INSERT INTO statuses (key, label, sort_order, color, created_at, updated_at)
        VALUES ($1, $2, $3, $4, $5, $6)
        `,
        [
          status.key,
          status.label,
          status.sort_order,
          status.color,
          status.created_at,
          status.updated_at,
        ],
      );
    }

    for (const company of snapshot.data.companies) {
      await client.query(
        `
        INSERT INTO companies (id, name, website_url, private_notes, extra, created_at, updated_at)
        VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7)
        `,
        [
          company.id,
          company.name,
          company.website_url,
          company.private_notes,
          JSON.stringify(company.extra ?? {}),
          company.created_at,
          company.updated_at,
        ],
      );
    }

    let assignedDefaultResume = false;

    for (const resume of snapshot.data.resumes) {
      const archivedAt = resume.archived_at ?? null;
      const isDefault = Boolean(resume.is_default) && !archivedAt && !assignedDefaultResume;

      if (isDefault) {
        assignedDefaultResume = true;
      }

      await client.query(
        `
        INSERT INTO resumes (
          id,
          name,
          version_label,
          strategy,
          target_roles,
          tags,
          notes,
          storage_path,
          original_file_name,
          stored_file_name,
          file_mime_type,
          file_extension,
          file_size_bytes,
          file_uploaded_at,
          is_default,
          archived_at,
          extra,
          created_at,
          updated_at
        )
        VALUES (
          $1,
          $2,
          $3,
          $4,
          $5::text[],
          $6::text[],
          $7,
          $8,
          $9,
          $10,
          $11,
          $12,
          $13,
          $14,
          $15,
          $16,
          $17::jsonb,
          $18,
          $19
        )
        `,
        [
          resume.id,
          resume.name,
          resume.version_label,
          typeof resume.strategy === "string"
            ? resume.strategy
            : (typeof resume.version_label === "string" && resume.version_label.trim()) || "General",
          normalizeTextArray(resume.target_roles),
          normalizeTextArray(resume.tags),
          resume.notes,
          resume.storage_path,
          resume.original_file_name,
          resume.stored_file_name,
          resume.file_mime_type,
          resume.file_extension,
          typeof resume.file_size_bytes === "number" ? resume.file_size_bytes : null,
          resume.file_uploaded_at,
          isDefault,
          archivedAt,
          JSON.stringify(resume.extra ?? {}),
          resume.created_at,
          resume.updated_at,
        ],
      );
    }

    for (const posting of snapshot.data.job_postings) {
      await client.query(
        `
        INSERT INTO job_postings (id, source_url, posting_text, extra, created_at, updated_at)
        VALUES ($1, $2, $3, $4::jsonb, $5, $6)
        `,
        [
          posting.id,
          posting.source_url,
          posting.posting_text,
          JSON.stringify(posting.extra ?? {}),
          posting.created_at,
          posting.updated_at,
        ],
      );
    }

    for (const application of snapshot.data.applications) {
      await client.query(
        `
        INSERT INTO applications (
          id,
          title,
          status,
          channel,
          company_id,
          resume_id,
          job_posting_id,
          applied_at,
          follow_up_at,
          first_reply_at,
          archived_at,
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
          $10,
          $11,
          $12,
          $13,
          $14::jsonb,
          $15,
          $16
        )
        `,
        [
          application.id,
          application.title,
          application.status,
          application.channel,
          application.company_id,
          application.resume_id,
          application.job_posting_id,
          application.applied_at,
          application.follow_up_at,
          application.first_reply_at,
          application.archived_at ?? null,
          application.last_activity_at,
          application.last_status_change_at,
          JSON.stringify(application.extra ?? {}),
          application.created_at,
          application.updated_at,
        ],
      );
    }

    for (const note of snapshot.data.application_notes) {
      await client.query(
        `
        INSERT INTO application_notes (id, application_id, content, created_at, updated_at)
        VALUES ($1, $2, $3, $4, $5)
        `,
        [
          note.id,
          note.application_id,
          note.content,
          note.created_at,
          note.updated_at,
        ],
      );
    }

    for (const activity of snapshot.data.application_activities) {
      await client.query(
        `
        INSERT INTO application_activities (id, application_id, activity_type, body, payload, created_at)
        VALUES ($1, $2, $3, $4, $5::jsonb, $6)
        `,
        [
          activity.id,
          activity.application_id,
          activity.activity_type,
          activity.body,
          JSON.stringify(activity.payload ?? {}),
          activity.created_at,
        ],
      );
    }

    for (const tag of snapshot.data.tags) {
      await client.query(
        `
        INSERT INTO tags (id, category, name, normalized_name, created_at, updated_at)
        VALUES ($1, $2, $3, $4, $5, $6)
        `,
        [
          tag.id,
          tag.category,
          tag.name,
          tag.normalized_name,
          tag.created_at,
          tag.updated_at,
        ],
      );
    }

    for (const applicationTag of snapshot.data.application_tags) {
      await client.query(
        `
        INSERT INTO application_tags (application_id, tag_id, created_at)
        VALUES ($1, $2, $3)
        `,
        [
          applicationTag.application_id,
          applicationTag.tag_id,
          applicationTag.created_at,
        ],
      );
    }

    for (const contact of snapshot.data.application_contacts) {
      await client.query(
        `
        INSERT INTO application_contacts (
          id,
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
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
        `,
        [
          contact.id,
          contact.application_id,
          contact.full_name,
          contact.role_title,
          contact.email,
          contact.linkedin_url,
          contact.notes,
          contact.last_contact_at,
          contact.created_at,
          contact.updated_at,
        ],
      );
    }

    for (const interview of snapshot.data.application_interviews) {
      await client.query(
        `
        INSERT INTO application_interviews (
          id,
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
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)
        `,
        [
          interview.id,
          interview.application_id,
          interview.round_label,
          interview.round_type,
          interview.status,
          interview.scheduled_at,
          interview.completed_at,
          interview.interviewer_name,
          interview.interviewer_role,
          interview.interviewer_notes,
          interview.decision,
          interview.decision_at,
          interview.decision_notes,
          interview.created_at,
          interview.updated_at,
        ],
      );
    }

    for (const event of snapshot.data.application_interview_events) {
      await client.query(
        `
        INSERT INTO application_interview_events (
          id,
          interview_id,
          application_id,
          event_type,
          body,
          payload,
          created_at
        )
        VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7)
        `,
        [
          event.id,
          event.interview_id,
          event.application_id,
          event.event_type,
          event.body,
          JSON.stringify(event.payload ?? {}),
          event.created_at,
        ],
      );
    }
  });
}

export async function exportCsvDataset(dataset: CsvDataset): Promise<string> {
  if (dataset === "applications") {
    return exportApplicationsCsv();
  }

  if (dataset === "contacts") {
    return exportContactsCsv();
  }

  return exportInterviewsCsv();
}

export async function importCsvDataset(dataset: CsvDataset, csvText: string): Promise<CsvImportResult> {
  if (dataset === "applications") {
    return importApplicationsCsv(csvText);
  }

  if (dataset === "contacts") {
    return importContactsCsv(csvText);
  }

  return importInterviewsCsv(csvText);
}

export function startAutoBackupScheduler(): void {
  const intervalMs = Math.max(0, env.autoBackupIntervalMinutes) * 60_000;

  if (!Number.isFinite(intervalMs) || intervalMs <= 0) {
    return;
  }

  if (backupTimer) {
    clearInterval(backupTimer);
  }

  backupTimer = setInterval(() => {
    void runScheduledBackup();
  }, intervalMs);

  backupTimer.unref();
}

export async function createSnapshotFile(): Promise<BackupSnapshotFile> {
  const snapshot = await exportBackupSnapshot();
  await ensureBackupDir();

  const fileName = `snapshot-${toFileTimestamp(new Date())}.json`;
  const targetPath = resolveBackupPath(fileName);
  const content = `${JSON.stringify(snapshot, null, 2)}\n`;

  await fs.writeFile(targetPath, content, "utf8");
  await pruneSnapshotFiles();

  const stat = await fs.stat(targetPath);

  return {
    fileName,
    createdAt: stat.mtime.toISOString(),
    sizeBytes: stat.size,
  };
}

export async function listSnapshotFiles(): Promise<BackupSnapshotFile[]> {
  await ensureBackupDir();

  const entries = await fs.readdir(env.backupDir, { withFileTypes: true });
  const files = entries.filter((entry) => entry.isFile() && entry.name.endsWith(".json"));

  const snapshots: BackupSnapshotFile[] = [];

  for (const entry of files) {
    const fullPath = resolveBackupPath(entry.name);
    const stat = await fs.stat(fullPath);
    snapshots.push({
      fileName: entry.name,
      createdAt: stat.mtime.toISOString(),
      sizeBytes: stat.size,
    });
  }

  snapshots.sort((left, right) => right.createdAt.localeCompare(left.createdAt));
  return snapshots;
}

export async function restoreSnapshotFile(fileName: string): Promise<void> {
  const safeName = sanitizeSnapshotFileName(fileName);
  const fullPath = resolveBackupPath(safeName);
  const content = await fs.readFile(fullPath, "utf8");
  const snapshot = JSON.parse(content) as BackupSnapshot;
  await restoreBackupSnapshot(snapshot);
}

async function exportApplicationsCsv(): Promise<string> {
  const { rows } = await withTransaction(async (client) => {
    const query = await client.query(
      `
      SELECT
        a.id AS "applicationId",
        a.title,
        a.status,
        COALESCE(a.channel, '') AS channel,
        a.applied_at AS "appliedAt",
        a.follow_up_at AS "followUpAt",
        a.first_reply_at AS "firstReplyAt",
        a.archived_at AS "archivedAt",
        a.last_activity_at AS "lastActivityAt",
        a.last_status_change_at AS "lastStatusChangeAt",
        a.extra AS "extraJson",

        c.name AS "companyName",
        COALESCE(c.website_url, '') AS "companyWebsiteUrl",
        c.private_notes AS "companyPrivateNotes",

        COALESCE(r.name, '') AS "resumeName",
        COALESCE(r.version_label, '') AS "resumeVersionLabel",
        COALESCE(r.notes, '') AS "resumeNotes",
        COALESCE(r.storage_path, '') AS "resumeStoragePath",

        COALESCE(jp.source_url, '') AS "postingUrl",
        COALESCE(jp.posting_text, '') AS "postingText",

        COALESCE((
          SELECT string_agg(tg.name, '|' ORDER BY tg.name)
          FROM application_tags at
          INNER JOIN tags tg ON tg.id = at.tag_id
          WHERE at.application_id = a.id AND tg.category = 'role'
        ), '') AS "roleTags",

        COALESCE((
          SELECT string_agg(tg.name, '|' ORDER BY tg.name)
          FROM application_tags at
          INNER JOIN tags tg ON tg.id = at.tag_id
          WHERE at.application_id = a.id AND tg.category = 'tech'
        ), '') AS "techTags",

        COALESCE((
          SELECT string_agg(tg.name, '|' ORDER BY tg.name)
          FROM application_tags at
          INNER JOIN tags tg ON tg.id = at.tag_id
          WHERE at.application_id = a.id AND tg.category = 'location'
        ), '') AS "locationTags"

      FROM applications a
      INNER JOIN companies c ON c.id = a.company_id
      LEFT JOIN resumes r ON r.id = a.resume_id
      LEFT JOIN job_postings jp ON jp.id = a.job_posting_id
      ORDER BY a.created_at ASC
      `,
    );

    return query;
  });

  return toCsv(
    [
      { key: "applicationId", header: "applicationId" },
      { key: "title", header: "title" },
      { key: "status", header: "status" },
      { key: "channel", header: "channel" },
      { key: "appliedAt", header: "appliedAt" },
      { key: "followUpAt", header: "followUpAt" },
      { key: "firstReplyAt", header: "firstReplyAt" },
      { key: "archivedAt", header: "archivedAt" },
      { key: "lastActivityAt", header: "lastActivityAt" },
      { key: "lastStatusChangeAt", header: "lastStatusChangeAt" },
      { key: "companyName", header: "companyName" },
      { key: "companyWebsiteUrl", header: "companyWebsiteUrl" },
      { key: "companyPrivateNotes", header: "companyPrivateNotes" },
      { key: "resumeName", header: "resumeName" },
      { key: "resumeVersionLabel", header: "resumeVersionLabel" },
      { key: "resumeNotes", header: "resumeNotes" },
      { key: "resumeStoragePath", header: "resumeStoragePath" },
      { key: "postingUrl", header: "postingUrl" },
      { key: "postingText", header: "postingText" },
      { key: "roleTags", header: "roleTags" },
      { key: "techTags", header: "techTags" },
      { key: "locationTags", header: "locationTags" },
      { key: "extraJson", header: "extraJson" },
    ],
    rows as Array<Record<string, unknown>>,
  );
}

async function exportContactsCsv(): Promise<string> {
  const { rows } = await withTransaction(async (client) => {
    return client.query(
      `
      SELECT
        ac.id AS "contactId",
        ac.application_id AS "applicationId",
        a.title AS "applicationTitle",
        c.name AS "companyName",
        ac.full_name AS "fullName",
        ac.role_title AS "roleTitle",
        COALESCE(ac.email, '') AS email,
        COALESCE(ac.linkedin_url, '') AS "linkedinUrl",
        ac.last_contact_at AS "lastContactAt",
        ac.notes,
        ac.created_at AS "createdAt",
        ac.updated_at AS "updatedAt"
      FROM application_contacts ac
      INNER JOIN applications a ON a.id = ac.application_id
      INNER JOIN companies c ON c.id = a.company_id
      ORDER BY ac.created_at ASC
      `,
    );
  });

  return toCsv(
    [
      { key: "contactId", header: "contactId" },
      { key: "applicationId", header: "applicationId" },
      { key: "applicationTitle", header: "applicationTitle" },
      { key: "companyName", header: "companyName" },
      { key: "fullName", header: "fullName" },
      { key: "roleTitle", header: "roleTitle" },
      { key: "email", header: "email" },
      { key: "linkedinUrl", header: "linkedinUrl" },
      { key: "lastContactAt", header: "lastContactAt" },
      { key: "notes", header: "notes" },
      { key: "createdAt", header: "createdAt" },
      { key: "updatedAt", header: "updatedAt" },
    ],
    rows as Array<Record<string, unknown>>,
  );
}

async function exportInterviewsCsv(): Promise<string> {
  const { rows } = await withTransaction(async (client) => {
    return client.query(
      `
      SELECT
        ai.id AS "interviewId",
        ai.application_id AS "applicationId",
        a.title AS "applicationTitle",
        c.name AS "companyName",
        ai.round_label AS "roundLabel",
        ai.round_type AS "roundType",
        ai.status,
        ai.scheduled_at AS "scheduledAt",
        ai.completed_at AS "completedAt",
        COALESCE(ai.interviewer_name, '') AS "interviewerName",
        COALESCE(ai.interviewer_role, '') AS "interviewerRole",
        ai.interviewer_notes AS "interviewerNotes",
        COALESCE(ai.decision, '') AS decision,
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
        ), '[]'::json) AS "eventsJson"
      FROM application_interviews ai
      INNER JOIN applications a ON a.id = ai.application_id
      INNER JOIN companies c ON c.id = a.company_id
      ORDER BY ai.created_at ASC
      `,
    );
  });

  return toCsv(
    [
      { key: "interviewId", header: "interviewId" },
      { key: "applicationId", header: "applicationId" },
      { key: "applicationTitle", header: "applicationTitle" },
      { key: "companyName", header: "companyName" },
      { key: "roundLabel", header: "roundLabel" },
      { key: "roundType", header: "roundType" },
      { key: "status", header: "status" },
      { key: "scheduledAt", header: "scheduledAt" },
      { key: "completedAt", header: "completedAt" },
      { key: "interviewerName", header: "interviewerName" },
      { key: "interviewerRole", header: "interviewerRole" },
      { key: "interviewerNotes", header: "interviewerNotes" },
      { key: "decision", header: "decision" },
      { key: "decisionAt", header: "decisionAt" },
      { key: "decisionNotes", header: "decisionNotes" },
      { key: "eventsJson", header: "eventsJson" },
      { key: "createdAt", header: "createdAt" },
      { key: "updatedAt", header: "updatedAt" },
    ],
    rows as Array<Record<string, unknown>>,
  );
}

async function importApplicationsCsv(csvText: string): Promise<CsvImportResult> {
  const rows = parseCsvObjects(csvText);
  const result: CsvImportResult = {
    dataset: "applications",
    inserted: 0,
    updated: 0,
    skipped: 0,
    errors: [],
  };

  await withTransaction(async (client) => {
    for (let index = 0; index < rows.length; index += 1) {
      const row = rows[index];

      const applicationId = row.applicationId?.trim();
      const title = row.title?.trim();
      const companyName = row.companyName?.trim();

      if (!applicationId || !title || !companyName) {
        result.skipped += 1;
        continue;
      }

      try {
        const companyId = await upsertCompanyForImport(client, {
          name: companyName,
          websiteUrl: row.companyWebsiteUrl,
          privateNotes: row.companyPrivateNotes,
        });

        const resumeId = await upsertResumeForImport(client, {
          name: row.resumeName,
          versionLabel: row.resumeVersionLabel,
          notes: row.resumeNotes,
          storagePath: row.resumeStoragePath,
        });

        const postingId = await upsertPostingForImport(client, {
          url: row.postingUrl,
          text: row.postingText,
        });

        const status = normalizeStatusKey(row.status || "applied") || "applied";
        const appliedAt = parseOptionalDate(row.appliedAt) ?? new Date();
        const followUpAt = parseOptionalDate(row.followUpAt);
        const firstReplyAt = parseOptionalDate(row.firstReplyAt);
        const lastActivityAt = parseOptionalDate(row.lastActivityAt) ?? new Date();
        const lastStatusChangeAt = parseOptionalDate(row.lastStatusChangeAt) ?? new Date();
        const extraJson = safeParseJson(row.extraJson, {});

        const existing = await client.query("SELECT id FROM applications WHERE id = $1", [applicationId]);

        if (existing.rows[0]) {
          await client.query(
            `
            UPDATE applications
            SET
              title = $2,
              status = $3,
              channel = $4,
              company_id = $5,
              resume_id = $6,
              job_posting_id = $7,
              applied_at = $8,
              follow_up_at = $9,
              first_reply_at = $10,
              archived_at = $11,
              last_activity_at = $12,
              last_status_change_at = $13,
              extra = $14::jsonb,
              updated_at = NOW()
            WHERE id = $1
            `,
            [
              applicationId,
              title,
              status,
              normalizeOptionalString(row.channel),
              companyId,
              resumeId,
              postingId,
              appliedAt,
              followUpAt,
              firstReplyAt,
              parseOptionalDate(row.archivedAt),
              lastActivityAt,
              lastStatusChangeAt,
              JSON.stringify(extraJson),
            ],
          );
          result.updated += 1;
        } else {
          await client.query(
            `
            INSERT INTO applications (
              id,
              title,
              status,
              channel,
              company_id,
              resume_id,
              job_posting_id,
              applied_at,
              follow_up_at,
              first_reply_at,
              archived_at,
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
              $10,
              $11,
              $12,
              $13,
              $14::jsonb,
              NOW(),
              NOW()
            )
            `,
            [
              applicationId,
              title,
              status,
              normalizeOptionalString(row.channel),
              companyId,
              resumeId,
              postingId,
              appliedAt,
              followUpAt,
              firstReplyAt,
              parseOptionalDate(row.archivedAt),
              lastActivityAt,
              lastStatusChangeAt,
              JSON.stringify(extraJson),
            ],
          );
          result.inserted += 1;
        }

        await syncApplicationTags(client, applicationId, {
          roles: splitTagCell(row.roleTags),
          tech: splitTagCell(row.techTags),
          location: splitTagCell(row.locationTags),
        });
      } catch (error) {
        result.errors.push(`row ${index + 2}: ${toErrorMessage(error)}`);
      }
    }
  });

  return result;
}

async function importContactsCsv(csvText: string): Promise<CsvImportResult> {
  const rows = parseCsvObjects(csvText);
  const result: CsvImportResult = {
    dataset: "contacts",
    inserted: 0,
    updated: 0,
    skipped: 0,
    errors: [],
  };

  await withTransaction(async (client) => {
    for (let index = 0; index < rows.length; index += 1) {
      const row = rows[index];

      const contactId = row.contactId?.trim();
      const applicationId = row.applicationId?.trim();
      const fullName = row.fullName?.trim();

      if (!applicationId || !fullName) {
        result.skipped += 1;
        continue;
      }

      try {
        const app = await client.query("SELECT id FROM applications WHERE id = $1", [applicationId]);
        if (!app.rows[0]) {
          result.skipped += 1;
          continue;
        }

        if (contactId) {
          const existing = await client.query("SELECT id FROM application_contacts WHERE id = $1", [contactId]);
          if (existing.rows[0]) {
            await client.query(
              `
              UPDATE application_contacts
              SET
                application_id = $2,
                full_name = $3,
                role_title = $4,
                email = $5,
                linkedin_url = $6,
                notes = $7,
                last_contact_at = $8,
                updated_at = NOW()
              WHERE id = $1
              `,
              [
                contactId,
                applicationId,
                fullName,
                row.roleTitle?.trim() ?? "",
                normalizeOptionalString(row.email),
                normalizeOptionalString(row.linkedinUrl),
                row.notes?.trim() ?? "",
                parseOptionalDate(row.lastContactAt),
              ],
            );
            result.updated += 1;
            continue;
          }

          await client.query(
            `
            INSERT INTO application_contacts (
              id,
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
            VALUES ($1, $2, $3, $4, $5, $6, $7, $8, NOW(), NOW())
            `,
            [
              contactId,
              applicationId,
              fullName,
              row.roleTitle?.trim() ?? "",
              normalizeOptionalString(row.email),
              normalizeOptionalString(row.linkedinUrl),
              row.notes?.trim() ?? "",
              parseOptionalDate(row.lastContactAt),
            ],
          );
          result.inserted += 1;
          continue;
        }

        await client.query(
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
          `,
          [
            applicationId,
            fullName,
            row.roleTitle?.trim() ?? "",
            normalizeOptionalString(row.email),
            normalizeOptionalString(row.linkedinUrl),
            row.notes?.trim() ?? "",
            parseOptionalDate(row.lastContactAt),
          ],
        );

        result.inserted += 1;
      } catch (error) {
        result.errors.push(`row ${index + 2}: ${toErrorMessage(error)}`);
      }
    }
  });

  return result;
}

async function importInterviewsCsv(csvText: string): Promise<CsvImportResult> {
  const rows = parseCsvObjects(csvText);
  const result: CsvImportResult = {
    dataset: "interviews",
    inserted: 0,
    updated: 0,
    skipped: 0,
    errors: [],
  };

  await withTransaction(async (client) => {
    for (let index = 0; index < rows.length; index += 1) {
      const row = rows[index];

      const interviewId = row.interviewId?.trim();
      const applicationId = row.applicationId?.trim();
      const roundLabel = row.roundLabel?.trim();

      if (!applicationId || !roundLabel) {
        result.skipped += 1;
        continue;
      }

      try {
        const app = await client.query("SELECT id FROM applications WHERE id = $1", [applicationId]);
        if (!app.rows[0]) {
          result.skipped += 1;
          continue;
        }

        let targetInterviewId = interviewId;

        if (interviewId) {
          const existing = await client.query("SELECT id FROM application_interviews WHERE id = $1", [interviewId]);

          if (existing.rows[0]) {
            await client.query(
              `
              UPDATE application_interviews
              SET
                application_id = $2,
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
              WHERE id = $1
              `,
              [
                interviewId,
                applicationId,
                roundLabel,
                row.roundType?.trim() || "general",
                row.status?.trim() || "scheduled",
                parseOptionalDate(row.scheduledAt),
                parseOptionalDate(row.completedAt),
                normalizeOptionalString(row.interviewerName),
                normalizeOptionalString(row.interviewerRole),
                row.interviewerNotes?.trim() ?? "",
                normalizeOptionalString(row.decision),
                parseOptionalDate(row.decisionAt),
                row.decisionNotes?.trim() ?? "",
              ],
            );
            result.updated += 1;
          } else {
            await client.query(
              `
              INSERT INTO application_interviews (
                id,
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
                $10,
                $11,
                $12,
                $13,
                NOW(),
                NOW()
              )
              `,
              [
                interviewId,
                applicationId,
                roundLabel,
                row.roundType?.trim() || "general",
                row.status?.trim() || "scheduled",
                parseOptionalDate(row.scheduledAt),
                parseOptionalDate(row.completedAt),
                normalizeOptionalString(row.interviewerName),
                normalizeOptionalString(row.interviewerRole),
                row.interviewerNotes?.trim() ?? "",
                normalizeOptionalString(row.decision),
                parseOptionalDate(row.decisionAt),
                row.decisionNotes?.trim() ?? "",
              ],
            );
            result.inserted += 1;
          }
        } else {
          const inserted = await client.query(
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
              $10,
              $11,
              $12,
              NOW(),
              NOW()
            )
            RETURNING id
            `,
            [
              applicationId,
              roundLabel,
              row.roundType?.trim() || "general",
              row.status?.trim() || "scheduled",
              parseOptionalDate(row.scheduledAt),
              parseOptionalDate(row.completedAt),
              normalizeOptionalString(row.interviewerName),
              normalizeOptionalString(row.interviewerRole),
              row.interviewerNotes?.trim() ?? "",
              normalizeOptionalString(row.decision),
              parseOptionalDate(row.decisionAt),
              row.decisionNotes?.trim() ?? "",
            ],
          );

          targetInterviewId = inserted.rows[0].id as string;
          result.inserted += 1;
        }

        if (targetInterviewId && row.eventsJson?.trim()) {
          const events = safeParseJson<Array<Record<string, unknown>>>(row.eventsJson, []);

          await client.query("DELETE FROM application_interview_events WHERE interview_id = $1", [targetInterviewId]);

          for (const event of events) {
            await client.query(
              `
              INSERT INTO application_interview_events (
                interview_id,
                application_id,
                event_type,
                body,
                payload,
                created_at
              )
              VALUES ($1, $2, $3, $4, $5::jsonb, $6)
              `,
              [
                targetInterviewId,
                applicationId,
                String(event.eventType ?? event.event_type ?? "imported"),
                String(event.body ?? "رویداد وارد شده"),
                JSON.stringify(event.payload ?? {}),
                parseOptionalDate(String(event.createdAt ?? event.created_at ?? "")) ?? new Date(),
              ],
            );
          }
        }
      } catch (error) {
        result.errors.push(`row ${index + 2}: ${toErrorMessage(error)}`);
      }
    }
  });

  return result;
}

async function upsertCompanyForImport(
  client: PoolClient,
  values: { name: string; websiteUrl?: string; privateNotes?: string },
): Promise<string> {
  const { rows } = await client.query(
    `
    INSERT INTO companies (name, website_url, private_notes, extra, created_at, updated_at)
    VALUES ($1, $2, $3, '{}'::jsonb, NOW(), NOW())
    ON CONFLICT (name) DO UPDATE
      SET
        website_url = COALESCE(EXCLUDED.website_url, companies.website_url),
        private_notes = CASE
          WHEN EXCLUDED.private_notes <> '' THEN EXCLUDED.private_notes
          ELSE companies.private_notes
        END,
        updated_at = NOW()
    RETURNING id
    `,
    [
      values.name.trim(),
      normalizeOptionalString(values.websiteUrl),
      values.privateNotes?.trim() ?? "",
    ],
  );

  return rows[0].id as string;
}

async function upsertResumeForImport(
  client: PoolClient,
  values: {
    name?: string;
    versionLabel?: string;
    notes?: string;
    storagePath?: string;
  },
): Promise<string | null> {
  if (!values.name?.trim()) {
    return null;
  }

  const { rows } = await client.query(
    `
    INSERT INTO resumes (name, version_label, strategy, notes, storage_path, extra, created_at, updated_at)
    VALUES ($1, $2, $3, $4, $5, '{}'::jsonb, NOW(), NOW())
    ON CONFLICT (name, version_label) DO UPDATE
      SET
        strategy = CASE WHEN EXCLUDED.strategy <> '' THEN EXCLUDED.strategy ELSE resumes.strategy END,
        notes = CASE WHEN EXCLUDED.notes <> '' THEN EXCLUDED.notes ELSE resumes.notes END,
        storage_path = COALESCE(EXCLUDED.storage_path, resumes.storage_path),
        updated_at = NOW()
    RETURNING id
    `,
    [
      values.name.trim(),
      values.versionLabel?.trim() ?? "",
      values.versionLabel?.trim() || "General",
      values.notes?.trim() ?? "",
      normalizeOptionalString(values.storagePath),
    ],
  );

  return rows[0].id as string;
}

async function upsertPostingForImport(
  client: PoolClient,
  values: { url?: string; text?: string },
): Promise<string | null> {
  const url = normalizeOptionalString(values.url);
  const text = normalizeOptionalString(values.text);

  if (!url && !text) {
    return null;
  }

  const { rows } = await client.query(
    `
    INSERT INTO job_postings (source_url, posting_text, extra, created_at, updated_at)
    VALUES ($1, $2, '{}'::jsonb, NOW(), NOW())
    RETURNING id
    `,
    [url, text ?? ""],
  );

  return rows[0].id as string;
}

function splitTagCell(raw: string | undefined): string[] {
  if (!raw?.trim()) {
    return [];
  }

  return raw
    .split("|")
    .map((value) => value.trim())
    .filter(Boolean);
}

function safeParseJson<T>(raw: string | undefined, fallback: T): T {
  if (!raw?.trim()) {
    return fallback;
  }

  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function normalizeTextArray(value: unknown): string[] {
  if (!Array.isArray(value)) {
    return [];
  }

  const normalized: string[] = [];
  const seen = new Set<string>();

  for (const item of value) {
    if (typeof item !== "string") {
      continue;
    }

    const cleaned = item.trim().replace(/\s+/g, " ");
    if (!cleaned) {
      continue;
    }

    const key = cleaned.toLowerCase();
    if (seen.has(key)) {
      continue;
    }

    seen.add(key);
    normalized.push(cleaned);
  }

  return normalized;
}

async function runScheduledBackup(): Promise<void> {
  if (backupInFlight) {
    return;
  }

  backupInFlight = true;

  try {
    await createSnapshotFile();
  } catch (error) {
    console.error("Scheduled backup failed", error);
  } finally {
    backupInFlight = false;
  }
}

async function ensureBackupDir(): Promise<void> {
  await fs.mkdir(env.backupDir, { recursive: true });
}

async function pruneSnapshotFiles(): Promise<void> {
  const retention = Math.max(1, Math.floor(env.autoBackupRetentionCount));
  const snapshots = await listSnapshotFiles();

  if (snapshots.length <= retention) {
    return;
  }

  const stale = snapshots.slice(retention);

  for (const item of stale) {
    await fs.unlink(resolveBackupPath(item.fileName));
  }
}

function sanitizeSnapshotFileName(fileName: string): string {
  const normalized = fileName.trim();

  if (!normalized || normalized.includes("/") || normalized.includes("\\") || !normalized.endsWith(".json")) {
    throw new Error("INVALID_SNAPSHOT_FILE");
  }

  return normalized;
}

function resolveBackupPath(fileName: string): string {
  const base = path.resolve(env.backupDir);
  const full = path.resolve(base, fileName);

  if (!full.startsWith(base)) {
    throw new Error("INVALID_SNAPSHOT_FILE");
  }

  return full;
}

function validateSnapshot(snapshot: BackupSnapshot): void {
  if (!snapshot || typeof snapshot !== "object") {
    throw new Error("INVALID_BACKUP_SNAPSHOT");
  }

  if (snapshot.version !== SNAPSHOT_VERSION) {
    throw new Error("UNSUPPORTED_SNAPSHOT_VERSION");
  }

  if (!snapshot.data || typeof snapshot.data !== "object") {
    throw new Error("INVALID_BACKUP_SNAPSHOT");
  }

  for (const table of SNAPSHOT_TABLES) {
    if (!Array.isArray(snapshot.data[table])) {
      throw new Error(`INVALID_BACKUP_TABLE_${table.toUpperCase()}`);
    }
  }
}

function toFileTimestamp(date: Date): string {
  const iso = date.toISOString();
  return iso.replace(/[:.]/g, "-");
}

function toErrorMessage(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }

  return "UNKNOWN_ERROR";
}
