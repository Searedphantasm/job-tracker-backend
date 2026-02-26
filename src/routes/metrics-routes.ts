import { Router } from "express";

import { pool } from "../db/pool.js";
import { toNumberOrNull } from "../utils/value-utils.js";

export function createMetricsRouter(): Router {
  const router = Router();

  router.get("/", async (_req, res) => {
    const [responseByChannel, averageReplyTime, interviewsByResume] = await Promise.all([
      pool.query(
        `
        SELECT
          COALESCE(NULLIF(channel, ''), 'unknown') AS channel,
          COUNT(*)::int AS total,
          COUNT(*) FILTER (WHERE first_reply_at IS NOT NULL)::int AS replied,
          ROUND(
            (
              COUNT(*) FILTER (WHERE first_reply_at IS NOT NULL)::numeric
              / NULLIF(COUNT(*), 0)
            ) * 100,
            2
          ) AS "responseRatePct"
        FROM applications
        WHERE archived_at IS NULL
        GROUP BY 1
        ORDER BY total DESC, channel ASC
        `,
      ),
      pool.query(
        `
        SELECT
          AVG(EXTRACT(EPOCH FROM (first_reply_at - applied_at)) / 3600.0) AS "averageHours"
        FROM applications
        WHERE first_reply_at IS NOT NULL
          AND archived_at IS NULL
        `,
      ),
      pool.query(
        `
        SELECT
          r.id AS "resumeId",
          r.name AS "resumeName",
          r.version_label AS "resumeVersionLabel",
          COUNT(a.id)::int AS "totalApplications",
          COUNT(*) FILTER (
            WHERE
              a.status IN ('interview', 'offer')
              OR EXISTS (
                SELECT 1
                FROM application_activities aa
                WHERE
                  aa.application_id = a.id
                  AND aa.activity_type = 'status_changed'
                  AND aa.payload->>'to' = 'interview'
              )
          )::int AS "interviewedApplications",
          ROUND(
            (
              COUNT(*) FILTER (
                WHERE
                  a.status IN ('interview', 'offer')
                  OR EXISTS (
                    SELECT 1
                    FROM application_activities aa
                    WHERE
                      aa.application_id = a.id
                      AND aa.activity_type = 'status_changed'
                      AND aa.payload->>'to' = 'interview'
                  )
              )::numeric
              / NULLIF(COUNT(a.id), 0)
            ) * 100,
            2
          ) AS "interviewRatePct"
        FROM resumes r
        INNER JOIN applications a ON a.resume_id = r.id
        WHERE a.archived_at IS NULL
        GROUP BY r.id, r.name, r.version_label
        ORDER BY "interviewRatePct" DESC NULLS LAST, "totalApplications" DESC, r.name ASC
        `,
      ),
    ]);

    const averageTimeToFirstReplyHours = toNumberOrNull(averageReplyTime.rows[0]?.averageHours);

    res.json({
      responseRateByChannel: responseByChannel.rows.map((row) => ({
        channel: row.channel,
        total: Number(row.total ?? 0),
        replied: Number(row.replied ?? 0),
        responseRatePct: toNumberOrNull(row.responseRatePct) ?? 0,
      })),
      averageTimeToFirstReplyHours,
      interviewsPerResumeVersion: interviewsByResume.rows.map((row) => ({
        resumeId: row.resumeId,
        resumeName: row.resumeName,
        resumeVersionLabel: row.resumeVersionLabel,
        totalApplications: Number(row.totalApplications ?? 0),
        interviewedApplications: Number(row.interviewedApplications ?? 0),
        interviewRatePct: toNumberOrNull(row.interviewRatePct) ?? 0,
      })),
    });
  });

  return router;
}
