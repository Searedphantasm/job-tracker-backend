import type { PoolClient } from "pg";

import type {
  CompanyPayload,
  PostingPayload,
  ResumePayload,
  TagsPayload,
} from "../schemas/api-schemas.js";
import { normalizeResumeStrategy } from "./resume-storage-service.js";
import { normalizeTagsPayload } from "../utils/tag-utils.js";
import { normalizeOptionalString } from "../utils/value-utils.js";

export async function resolveCompanyId(client: PoolClient, company: CompanyPayload): Promise<string> {
  if (company.id) {
    const existing = await client.query("SELECT id FROM companies WHERE id = $1", [company.id]);

    if (!existing.rows[0]) {
      throw new Error("Company not found");
    }

    await client.query(
      `
      UPDATE companies
      SET
        private_notes = COALESCE($2, private_notes),
        website_url = COALESCE($3, website_url),
        extra = COALESCE($4::jsonb, extra),
        updated_at = NOW()
      WHERE id = $1
      `,
      [
        company.id,
        company.privateNotes,
        normalizeOptionalString(company.websiteUrl),
        company.extra ? JSON.stringify(company.extra) : null,
      ],
    );

    return company.id;
  }

  if (!company.name) {
    throw new Error("Company name is required");
  }

  const upsert = await client.query(
    `
    INSERT INTO companies (name, website_url, private_notes, extra, created_at, updated_at)
    VALUES ($1, $2, $3, $4::jsonb, NOW(), NOW())
    ON CONFLICT (name) DO UPDATE
      SET
        website_url = EXCLUDED.website_url,
        private_notes = EXCLUDED.private_notes,
        extra = EXCLUDED.extra,
        updated_at = NOW()
    RETURNING id
    `,
    [
      company.name.trim(),
      normalizeOptionalString(company.websiteUrl),
      company.privateNotes?.trim() ?? "",
      JSON.stringify(company.extra ?? {}),
    ],
  );

  return upsert.rows[0].id as string;
}

export async function resolveResumeId(
  client: PoolClient,
  resume: ResumePayload | undefined,
): Promise<string | null> {
  if (!resume) {
    return null;
  }

  if (resume.id) {
    const existing = await client.query("SELECT id FROM resumes WHERE id = $1", [resume.id]);

    if (!existing.rows[0]) {
      throw new Error("Resume not found");
    }

    await client.query(
      `
      UPDATE resumes
      SET
        strategy = COALESCE($2, strategy),
        notes = COALESCE($3, notes),
        storage_path = COALESCE($4, storage_path),
        extra = COALESCE($5::jsonb, extra),
        updated_at = NOW()
      WHERE id = $1
      `,
      [
        resume.id,
        resume.strategy?.trim() || null,
        resume.notes,
        normalizeOptionalString(resume.storagePath),
        resume.extra ? JSON.stringify(resume.extra) : null,
      ],
    );

    return resume.id;
  }

  if (!resume.name) {
    return null;
  }

  const upsert = await client.query(
    `
    INSERT INTO resumes (
      name,
      version_label,
      strategy,
      notes,
      storage_path,
      extra,
      created_at,
      updated_at
    )
    VALUES ($1, $2, $3, $4, $5, $6::jsonb, NOW(), NOW())
    ON CONFLICT (name, version_label) DO UPDATE
      SET
        strategy = COALESCE(NULLIF(EXCLUDED.strategy, ''), resumes.strategy),
        notes = EXCLUDED.notes,
        storage_path = EXCLUDED.storage_path,
        extra = EXCLUDED.extra,
        updated_at = NOW()
    RETURNING id
    `,
    [
      resume.name.trim(),
      resume.versionLabel?.trim() ?? "",
      normalizeResumeStrategy(resume.strategy, resume.versionLabel),
      resume.notes?.trim() ?? "",
      normalizeOptionalString(resume.storagePath),
      JSON.stringify(resume.extra ?? {}),
    ],
  );

  return upsert.rows[0].id as string;
}

export async function upsertPosting(
  client: PoolClient,
  posting: PostingPayload | undefined,
  existingPostingId: string | null,
): Promise<string | null> {
  if (!posting) {
    return existingPostingId;
  }

  const hasContent = Boolean(normalizeOptionalString(posting.url) || normalizeOptionalString(posting.text));

  if (!hasContent) {
    return null;
  }

  if (posting.id) {
    const update = await client.query(
      `
      UPDATE job_postings
      SET
        source_url = COALESCE($2, source_url),
        posting_text = COALESCE($3, posting_text),
        extra = COALESCE($4::jsonb, extra),
        updated_at = NOW()
      WHERE id = $1
      RETURNING id
      `,
      [
        posting.id,
        normalizeOptionalString(posting.url),
        normalizeOptionalString(posting.text),
        posting.extra ? JSON.stringify(posting.extra) : null,
      ],
    );

    if (update.rows[0]) {
      return update.rows[0].id as string;
    }
  }

  if (existingPostingId) {
    const update = await client.query(
      `
      UPDATE job_postings
      SET
        source_url = COALESCE($2, source_url),
        posting_text = COALESCE($3, posting_text),
        extra = COALESCE($4::jsonb, extra),
        updated_at = NOW()
      WHERE id = $1
      RETURNING id
      `,
      [
        existingPostingId,
        normalizeOptionalString(posting.url),
        normalizeOptionalString(posting.text),
        posting.extra ? JSON.stringify(posting.extra) : null,
      ],
    );

    if (update.rows[0]) {
      return update.rows[0].id as string;
    }
  }

  const insert = await client.query(
    `
    INSERT INTO job_postings (source_url, posting_text, extra, created_at, updated_at)
    VALUES ($1, $2, $3::jsonb, NOW(), NOW())
    RETURNING id
    `,
    [
      normalizeOptionalString(posting.url),
      normalizeOptionalString(posting.text) ?? "",
      JSON.stringify(posting.extra ?? {}),
    ],
  );

  return insert.rows[0].id as string;
}

export async function createActivity(
  client: PoolClient,
  args: {
    applicationId: string;
    type: string;
    body: string;
    payload?: Record<string, unknown>;
  },
): Promise<void> {
  await client.query(
    `
    INSERT INTO application_activities (application_id, activity_type, body, payload, created_at)
    VALUES ($1, $2, $3, $4::jsonb, NOW())
    `,
    [args.applicationId, args.type, args.body, JSON.stringify(args.payload ?? {})],
  );
}

export async function syncApplicationTags(
  client: PoolClient,
  applicationId: string,
  tagsPayload: TagsPayload | undefined,
): Promise<void> {
  const normalizedTags = normalizeTagsPayload(tagsPayload);

  await client.query(
    `
    DELETE FROM application_tags
    WHERE application_id = $1
    `,
    [applicationId],
  );

  if (normalizedTags.length === 0) {
    return;
  }

  for (const tag of normalizedTags) {
    const upsertTag = await client.query(
      `
      INSERT INTO tags (category, name, normalized_name, created_at, updated_at)
      VALUES ($1, $2, $3, NOW(), NOW())
      ON CONFLICT (category, normalized_name) DO UPDATE
        SET
          name = EXCLUDED.name,
          updated_at = NOW()
      RETURNING id
      `,
      [tag.category, tag.name, tag.normalizedName],
    );

    await client.query(
      `
      INSERT INTO application_tags (application_id, tag_id, created_at)
      VALUES ($1, $2, NOW())
      ON CONFLICT (application_id, tag_id) DO NOTHING
      `,
      [applicationId, upsertTag.rows[0].id],
    );
  }
}

type RawApplication = {
  id: string;
  title: string;
  status: string;
  channel: string | null;
  company_id: string;
  resume_id: string | null;
  job_posting_id: string | null;
  applied_at: string | Date;
  follow_up_at: string | Date | null;
  first_reply_at: string | Date | null;
  archived_at: string | Date | null;
  extra: unknown;
};

export async function getRawApplication(
  client: PoolClient,
  applicationId: string,
): Promise<RawApplication | undefined> {
  const { rows } = await client.query(
    `
    SELECT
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
      extra
    FROM applications
    WHERE id = $1
    `,
    [applicationId],
  );

  return rows[0] as RawApplication | undefined;
}

export async function getApplicationById(client: PoolClient, applicationId: string): Promise<unknown> {
  const { rows } = await client.query(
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

      COALESCE((
        SELECT json_agg(
          json_build_object(
            'id', aa.id,
            'type', aa.activity_type,
            'body', aa.body,
            'payload', aa.payload,
            'createdAt', aa.created_at
          )
          ORDER BY aa.created_at DESC
        )
        FROM application_activities aa
        WHERE aa.application_id = a.id
      ), '[]'::json) AS timeline,

      COALESCE((
        SELECT json_agg(
          json_build_object(
            'id', an.id,
            'content', an.content,
            'createdAt', an.created_at,
            'updatedAt', an.updated_at
          )
          ORDER BY an.created_at DESC
        )
        FROM application_notes an
        WHERE an.application_id = a.id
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
    [applicationId],
  );

  return rows[0] ?? null;
}
