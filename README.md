# Job Application Tracker Backend

Express + PostgreSQL API for the Job Application Tracker.

This backend is intended for local self-hosting on each user's own device.

## Stack
- Node.js 22+
- Express 5
- PostgreSQL 16
- TypeScript
- Zod for request validation

## What This Service Does
- Passcode-based local authentication
- CRUD for applications, companies, resumes, contacts, interview rounds
- Metrics endpoints for dashboard summaries
- Resume file upload/preview/download
- JSON snapshot backup/restore
- CSV export/import (`applications`, `contacts`, `interviews`)
- Auto-run database migrations on startup
- Auto snapshot scheduler

## Setup
```bash
npm install
```

Create `.env` (or set environment variables):

```bash
PORT=4000
DATABASE_URL=postgresql://jobtracker:jobtracker@localhost:5432/jobtracker
FRONTEND_ORIGIN=http://localhost:3000
APP_AUTH_KEY=jobtracker-local
BACKUP_DIR=./backups
RESUME_STORAGE_DIR=./resume-storage
AUTO_BACKUP_INTERVAL_MINUTES=30
AUTO_BACKUP_RETENTION_COUNT=96
```

Run in development:
```bash
npm run dev
```

Run production build:
```bash
npm run build
npm run start
```

## Scripts
- `npm run dev` - Start API with `tsx watch`
- `npm run build` - Compile TypeScript
- `npm run start` - Run compiled server (`dist/server.js`)

## API Summary
- `GET /health`
- `POST /api/auth/login`

Protected routes require header:
- `x-local-auth: <APP_AUTH_KEY>`

Main route groups:
- `/api/statuses`
- `/api/tags`
- `/api/companies`
- `/api/resumes`
- `/api/applications`
- `/api/metrics`
- `/api/backups`

## Important Route Examples
- `GET /api/applications/list` (paginated list)
- `PATCH /api/applications/:id/status`
- `PATCH /api/applications/:id/archive`
- `POST /api/applications/:id/notes`
- `GET /api/applications/:id/contacts`
- `GET /api/applications/:id/interviews`
- `POST /api/resumes/:id/file` (multipart upload, max 25MB)
- `GET /api/backups/export/json`
- `POST /api/backups/import/json`
- `GET /api/backups/export/csv?dataset=applications|contacts|interviews`

## Database and Migrations
- Migrations are executed automatically on startup (`runMigrations`).
- Required PostgreSQL extensions are created if missing:
  - `pgcrypto`
  - `pg_trgm`

## CORS
Allowed origin is controlled by `FRONTEND_ORIGIN`.

Typical local value:
- `http://localhost:3000`

## Related
- Frontend app: [`../job-application-tracker-front`](../job-application-tracker-front)
- Root docs: [`../README.md`](../README.md)
