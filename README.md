# Patient’s Appointment & Record Management System (Vercel + PostgreSQL)

## What is inside
- `public/index.html` – the website (served by Vercel as static files)
- `api/index.js` + `app.js` – the API (runs as a Vercel serverless function)
- `db.js` – database layer (online PostgreSQL through `DATABASE_URL`)
- `server.js` – only for running on your laptop (`npm start`)
- `vercel.json` – tells Vercel where the website and the API are

## Database
Online PostgreSQL (Neon, created from the Vercel "Storage" tab). Tables are created automatically on the first request.
Lab report files (PDF/PNG/JPG, max 3 MB each) are stored in the database too.
Without `DATABASE_URL` the app uses a local PostgreSQL folder (`data/pglite`), so `npm install` and `npm start` work on a laptop with no setup.

## Environment variables (Vercel -> Project -> Settings -> Environment Variables)
| Name | Value |
| --- | --- |
| `DATABASE_URL` | added automatically when you connect the Neon database to the project |
| `SEED_DEMO` | `1` for a presentation (creates demo hospitals, doctors, lab, patient with demo passwords). Remove or set `0` for real use |
| `OWNER_CNIC`, `OWNER_PASSWORD`, `OWNER_NAME` | creates your Owner account when `SEED_DEMO` is not 1 |
| `APP_TZ` | optional, default `Asia/Karachi` |

## Demo logins (only when SEED_DEMO=1 or on a laptop)
Owner 99999-9999999-9 / owner123 · Admin 11111-1111111-1 / admin123 · Doctor 22222-2222222-2 / doctor123 · Lab 88888-8888888-8 / lab123 · Patient 33333-3333333-3 / patient123

## Go live (short version)
1. Put this folder on GitHub (do not upload `node_modules` or `data`).
2. vercel.com -> Add New -> Project -> import the repo -> Framework Preset "Other" -> Deploy.
3. Project -> Storage -> Create Database -> Neon (Postgres) -> connect it to the project.
4. Settings -> Environment Variables -> add `SEED_DEMO=1` (or the OWNER_* variables).
5. Deployments -> Redeploy. Open the link.
