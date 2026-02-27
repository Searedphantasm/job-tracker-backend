import { defaultStatuses } from "../constants/domain.js";
import { pool } from "./pool.js";

export async function runMigrations(): Promise<void> {
  const client = await pool.connect();

  try {
    await client.query("BEGIN");

    await client.query("CREATE EXTENSION IF NOT EXISTS pgcrypto;");
    await client.query("CREATE EXTENSION IF NOT EXISTS pg_trgm;");

    await client.query(`
      CREATE TABLE IF NOT EXISTS statuses (
        key TEXT PRIMARY KEY,
        label TEXT NOT NULL,
        sort_order INTEGER NOT NULL DEFAULT 10,
        color TEXT NOT NULL DEFAULT 'slate',
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);

    await client.query(`
      CREATE TABLE IF NOT EXISTS companies (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        name TEXT NOT NULL UNIQUE,
        website_url TEXT,
        private_notes TEXT NOT NULL DEFAULT '',
        extra JSONB NOT NULL DEFAULT '{}'::jsonb,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);

    await client.query(`
      CREATE TABLE IF NOT EXISTS resumes (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        name TEXT NOT NULL,
        version_label TEXT NOT NULL DEFAULT '',
        strategy TEXT NOT NULL DEFAULT '',
        target_roles TEXT[] NOT NULL DEFAULT ARRAY[]::text[],
        tags TEXT[] NOT NULL DEFAULT ARRAY[]::text[],
        notes TEXT NOT NULL DEFAULT '',
        storage_path TEXT,
        original_file_name TEXT,
        stored_file_name TEXT,
        file_mime_type TEXT,
        file_extension TEXT,
        file_size_bytes INTEGER,
        file_uploaded_at TIMESTAMPTZ,
        is_default BOOLEAN NOT NULL DEFAULT FALSE,
        archived_at TIMESTAMPTZ,
        extra JSONB NOT NULL DEFAULT '{}'::jsonb,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        CONSTRAINT resumes_name_version_unique UNIQUE(name, version_label),
        CONSTRAINT resumes_file_size_non_negative CHECK (file_size_bytes IS NULL OR file_size_bytes >= 0)
      );
    `);

    await client.query(`
      ALTER TABLE resumes
      ADD COLUMN IF NOT EXISTS strategy TEXT NOT NULL DEFAULT '';
    `);

    await client.query(`
      ALTER TABLE resumes
      ADD COLUMN IF NOT EXISTS target_roles TEXT[] NOT NULL DEFAULT ARRAY[]::text[];
    `);

    await client.query(`
      ALTER TABLE resumes
      ADD COLUMN IF NOT EXISTS tags TEXT[] NOT NULL DEFAULT ARRAY[]::text[];
    `);

    await client.query(`
      ALTER TABLE resumes
      ADD COLUMN IF NOT EXISTS original_file_name TEXT;
    `);

    await client.query(`
      ALTER TABLE resumes
      ADD COLUMN IF NOT EXISTS stored_file_name TEXT;
    `);

    await client.query(`
      ALTER TABLE resumes
      ADD COLUMN IF NOT EXISTS file_mime_type TEXT;
    `);

    await client.query(`
      ALTER TABLE resumes
      ADD COLUMN IF NOT EXISTS file_extension TEXT;
    `);

    await client.query(`
      ALTER TABLE resumes
      ADD COLUMN IF NOT EXISTS file_size_bytes INTEGER;
    `);

    await client.query(`
      ALTER TABLE resumes
      ADD COLUMN IF NOT EXISTS file_uploaded_at TIMESTAMPTZ;
    `);

    await client.query(`
      ALTER TABLE resumes
      ADD COLUMN IF NOT EXISTS is_default BOOLEAN NOT NULL DEFAULT FALSE;
    `);

    await client.query(`
      ALTER TABLE resumes
      ADD COLUMN IF NOT EXISTS archived_at TIMESTAMPTZ;
    `);

    await client.query(`
      DO $$
      BEGIN
        IF NOT EXISTS (
          SELECT 1
          FROM pg_constraint
          WHERE conname = 'resumes_file_size_non_negative'
        ) THEN
          ALTER TABLE resumes
          ADD CONSTRAINT resumes_file_size_non_negative
          CHECK (file_size_bytes IS NULL OR file_size_bytes >= 0);
        END IF;
      END
      $$;
    `);

    await client.query(`
      UPDATE resumes
      SET strategy = COALESCE(NULLIF(TRIM(version_label), ''), 'General')
      WHERE TRIM(strategy) = '';
    `);

    await client.query(`
      CREATE TABLE IF NOT EXISTS job_postings (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        source_url TEXT,
        posting_text TEXT NOT NULL DEFAULT '',
        extra JSONB NOT NULL DEFAULT '{}'::jsonb,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);

    await client.query(`
      CREATE TABLE IF NOT EXISTS applications (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        title TEXT NOT NULL,
        status TEXT NOT NULL,
        channel TEXT,
        company_id UUID NOT NULL REFERENCES companies(id) ON DELETE RESTRICT,
        resume_id UUID REFERENCES resumes(id) ON DELETE SET NULL,
        job_posting_id UUID REFERENCES job_postings(id) ON DELETE SET NULL,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        follow_up_at TIMESTAMPTZ,
        first_reply_at TIMESTAMPTZ,
        archived_at TIMESTAMPTZ,
        last_activity_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        last_status_change_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        extra JSONB NOT NULL DEFAULT '{}'::jsonb,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);

    await client.query(`
      ALTER TABLE applications
      ADD COLUMN IF NOT EXISTS channel TEXT;
    `);

    await client.query(`
      ALTER TABLE applications
      ADD COLUMN IF NOT EXISTS first_reply_at TIMESTAMPTZ;
    `);

    await client.query(`
      ALTER TABLE applications
      ADD COLUMN IF NOT EXISTS archived_at TIMESTAMPTZ;
    `);

    await client.query(`
      CREATE TABLE IF NOT EXISTS application_notes (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        application_id UUID NOT NULL REFERENCES applications(id) ON DELETE CASCADE,
        content TEXT NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);

    await client.query(`
      CREATE TABLE IF NOT EXISTS application_activities (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        application_id UUID NOT NULL REFERENCES applications(id) ON DELETE CASCADE,
        activity_type TEXT NOT NULL,
        body TEXT NOT NULL,
        payload JSONB NOT NULL DEFAULT '{}'::jsonb,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);

    await client.query(`
      CREATE TABLE IF NOT EXISTS tags (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        category TEXT NOT NULL,
        name TEXT NOT NULL,
        normalized_name TEXT NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        CONSTRAINT tags_category_check CHECK (category IN ('role', 'tech', 'location')),
        CONSTRAINT tags_category_normalized_unique UNIQUE(category, normalized_name)
      );
    `);

    await client.query(`
      CREATE TABLE IF NOT EXISTS application_tags (
        application_id UUID NOT NULL REFERENCES applications(id) ON DELETE CASCADE,
        tag_id UUID NOT NULL REFERENCES tags(id) ON DELETE CASCADE,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        PRIMARY KEY (application_id, tag_id)
      );
    `);

    await client.query(`
      CREATE TABLE IF NOT EXISTS application_contacts (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        application_id UUID NOT NULL REFERENCES applications(id) ON DELETE CASCADE,
        full_name TEXT NOT NULL,
        role_title TEXT NOT NULL DEFAULT '',
        email TEXT,
        linkedin_url TEXT,
        notes TEXT NOT NULL DEFAULT '',
        last_contact_at TIMESTAMPTZ,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);

    await client.query(`
      CREATE TABLE IF NOT EXISTS application_interviews (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        application_id UUID NOT NULL REFERENCES applications(id) ON DELETE CASCADE,
        round_label TEXT NOT NULL,
        round_type TEXT NOT NULL DEFAULT 'general',
        status TEXT NOT NULL DEFAULT 'scheduled',
        scheduled_at TIMESTAMPTZ,
        completed_at TIMESTAMPTZ,
        interviewer_name TEXT,
        interviewer_role TEXT,
        interviewer_notes TEXT NOT NULL DEFAULT '',
        decision TEXT,
        decision_at TIMESTAMPTZ,
        decision_notes TEXT NOT NULL DEFAULT '',
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);

    await client.query(`
      CREATE TABLE IF NOT EXISTS application_interview_events (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        interview_id UUID NOT NULL REFERENCES application_interviews(id) ON DELETE CASCADE,
        application_id UUID NOT NULL REFERENCES applications(id) ON DELETE CASCADE,
        event_type TEXT NOT NULL,
        body TEXT NOT NULL,
        payload JSONB NOT NULL DEFAULT '{}'::jsonb,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);

    await client.query(
      `
      CREATE INDEX IF NOT EXISTS applications_status_idx
      ON applications(status);
      `,
    );

    await client.query(
      `
      CREATE INDEX IF NOT EXISTS applications_company_id_idx
      ON applications(company_id);
      `,
    );

    await client.query(
      `
      CREATE INDEX IF NOT EXISTS applications_last_activity_idx
      ON applications(last_activity_at DESC);
      `,
    );

    await client.query(
      `
      CREATE INDEX IF NOT EXISTS applications_channel_idx
      ON applications(channel);
      `,
    );

    await client.query(
      `
      CREATE INDEX IF NOT EXISTS applications_first_reply_idx
      ON applications(first_reply_at);
      `,
    );

    await client.query(
      `
      CREATE INDEX IF NOT EXISTS applications_archived_idx
      ON applications(archived_at);
      `,
    );

    await client.query(
      `
      CREATE INDEX IF NOT EXISTS applications_archived_activity_sort_idx
      ON applications(archived_at, last_activity_at DESC, applied_at DESC);
      `,
    );

    await client.query(
      `
      CREATE INDEX IF NOT EXISTS applications_status_archived_activity_idx
      ON applications(status, archived_at, last_activity_at DESC);
      `,
    );

    await client.query(
      `
      CREATE INDEX IF NOT EXISTS applications_company_archived_activity_idx
      ON applications(company_id, archived_at, last_activity_at DESC);
      `,
    );

    await client.query(
      `
      CREATE INDEX IF NOT EXISTS applications_channel_archived_activity_idx
      ON applications(channel, archived_at, last_activity_at DESC);
      `,
    );

    await client.query(
      `
      CREATE INDEX IF NOT EXISTS application_notes_application_idx
      ON application_notes(application_id, created_at DESC);
      `,
    );

    await client.query(
      `
      CREATE INDEX IF NOT EXISTS application_activities_application_idx
      ON application_activities(application_id, created_at DESC);
      `,
    );

    await client.query(
      `
      CREATE INDEX IF NOT EXISTS application_tags_application_idx
      ON application_tags(application_id);
      `,
    );

    await client.query(
      `
      CREATE INDEX IF NOT EXISTS application_tags_tag_idx
      ON application_tags(tag_id);
      `,
    );

    await client.query(
      `
      CREATE INDEX IF NOT EXISTS application_contacts_application_idx
      ON application_contacts(application_id, updated_at DESC);
      `,
    );

    await client.query(
      `
      CREATE INDEX IF NOT EXISTS application_contacts_last_contact_idx
      ON application_contacts(last_contact_at DESC);
      `,
    );

    await client.query(
      `
      CREATE INDEX IF NOT EXISTS application_interviews_application_idx
      ON application_interviews(application_id, created_at DESC);
      `,
    );

    await client.query(
      `
      CREATE INDEX IF NOT EXISTS application_interviews_scheduled_idx
      ON application_interviews(scheduled_at);
      `,
    );

    await client.query(
      `
      CREATE INDEX IF NOT EXISTS application_interview_events_interview_idx
      ON application_interview_events(interview_id, created_at DESC);
      `,
    );

    await client.query(
      `
      CREATE INDEX IF NOT EXISTS application_interview_events_application_idx
      ON application_interview_events(application_id, created_at DESC);
      `,
    );

    await client.query(
      `
      CREATE INDEX IF NOT EXISTS companies_name_trgm_idx
      ON companies USING gin (name gin_trgm_ops);
      `,
    );

    await client.query(
      `
      CREATE INDEX IF NOT EXISTS applications_title_trgm_idx
      ON applications USING gin (title gin_trgm_ops);
      `,
    );

    await client.query(
      `
      CREATE INDEX IF NOT EXISTS application_notes_content_trgm_idx
      ON application_notes USING gin (content gin_trgm_ops);
      `,
    );

    await client.query(
      `
      CREATE INDEX IF NOT EXISTS job_postings_text_trgm_idx
      ON job_postings USING gin (posting_text gin_trgm_ops);
      `,
    );

    await client.query(
      `
      CREATE INDEX IF NOT EXISTS tags_name_trgm_idx
      ON tags USING gin (name gin_trgm_ops);
      `,
    );

    await client.query(
      `
      CREATE INDEX IF NOT EXISTS resumes_updated_idx
      ON resumes(updated_at DESC);
      `,
    );

    await client.query(
      `
      CREATE INDEX IF NOT EXISTS resumes_archived_idx
      ON resumes(archived_at);
      `,
    );

    await client.query(
      `
      CREATE INDEX IF NOT EXISTS resumes_target_roles_gin_idx
      ON resumes USING gin (target_roles);
      `,
    );

    await client.query(
      `
      CREATE INDEX IF NOT EXISTS resumes_tags_gin_idx
      ON resumes USING gin (tags);
      `,
    );

    await client.query(
      `
      CREATE INDEX IF NOT EXISTS resumes_strategy_trgm_idx
      ON resumes USING gin (strategy gin_trgm_ops);
      `,
    );

    await client.query(
      `
      CREATE UNIQUE INDEX IF NOT EXISTS resumes_single_default_idx
      ON resumes ((1))
      WHERE is_default = TRUE;
      `,
    );

    for (const status of defaultStatuses) {
      await client.query(
        `
        INSERT INTO statuses (key, label, sort_order, color, created_at, updated_at)
        VALUES ($1, $2, $3, $4, NOW(), NOW())
        ON CONFLICT (key) DO NOTHING
        `,
        [status.key, status.label, status.sortOrder, status.color],
      );
    }

    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

export async function waitForDatabase(maxAttempts = 25): Promise<void> {
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      await pool.query("SELECT 1");
      return;
    } catch (error) {
      if (attempt === maxAttempts) {
        throw error;
      }

      await new Promise((resolve) => {
        setTimeout(resolve, 1500);
      });
    }
  }
}
