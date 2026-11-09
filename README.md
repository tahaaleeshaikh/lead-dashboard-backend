# LeadScope API

Node.js + Express + TypeScript + MongoDB (Mongoose) + Agenda (jobs stored in MongoDB) + Playwright.
No Docker, no Redis: everything runs with npm commands.

## Run

```bash
npm install
npm run browsers          # downloads Chromium for screenshots and mobile checks
cp .env.example .env      # then fill it in (see below)
npm run dev               # http://localhost:4000
```

### Database


Either paste a MongoDB Atlas connection string into `MONGODB_URI`, or for local work run `npm run dev:db`
(a local MongoDB with no install, data in `.mongo-data`) and use `MONGODB_URI=mongodb://127.0.0.1:27017/leadscope`.

### Secrets

```bash
node -e "console.log(require('crypto').randomBytes(48).toString('hex'))"   # JWT_SECRET
```

### API keys

Google, PageSpeed and AI keys (`OPENAI_API_KEY`, or `ANTHROPIC_API_KEY` for Claude; `AI_PROVIDER` forces one) are set **only in `.env`**.
They are never sent to or stored by the browser or the database. The dashboard's Settings page only shows whether each key is set
(last 4 characters) and has a Test button. Restart the API after changing `.env`.

## Scripts

| Command | What it does |
| --- | --- |
| `npm run dev` | API with auto-reload |
| `npm run build` / `npm start` | compile to `dist/` and run it |
| `npm test` | unit and integration tests (uses an in-memory MongoDB) |
| `npm run typecheck` | TypeScript check |
| `npm run audit:url -- https://example.com` | run the real audit on one URL, print issues, scores and skipped checks |

## Structure

```
src/routes        paths and middleware only
src/controllers   validate input (Zod), call a service, return JSON
src/services      business logic (auth, settings, places, search, leads, audits, usage)
src/models        Mongoose schemas and indexes
src/audit         audit engine: checks/ (availability, pagespeed, crawl, seo, security, browser), scoring.ts, runner.ts
src/jobs          Agenda queue and the audit job (retries with backoff, timeout)
src/lib           SSRF guard, safe HTTP client, encryption, robots parser, helpers
tests/            Vitest
```

Indexes: unique leads on `userId+domain` and `userId+placeId`, 30-day TTL on cached Google searches, `userId` on every collection.

## API (all under /api, JSON)

Responses are `{ data, meta? }` or `{ error: { code, message, details? } }`.

* Auth: `POST /auth/register`, `/auth/login`, `/auth/logout`, `GET /auth/me`, `GET /auth/registration`
* Settings: `GET/PUT /settings`, `PUT /settings/keys`, `POST /settings/keys/test`
* Finder: `POST /searches/estimate`, `POST /searches`, `GET /searches`, `GET /searches/:id`, `POST /searches/:id/leads`
* Leads: `GET/POST /leads`, `GET /leads/options`, `GET/PATCH/DELETE /leads/:id`, `POST /leads/bulk`, `GET /leads/:id/activities`
* Audits: `POST /leads/:id/audit`, `POST /audits/bulk`, `GET /audits/queue`, `GET /audits/stream` (SSE), `GET /audits/:id`,
  `POST /audits/:id/retry`, `POST /audits/:id/cancel`, `GET /leads/:id/audits`
* Issues and files: `PATCH /issues/:id`, `GET /screenshots/:id/file`
* `GET /dashboard/overview`
* AI: `POST /audits/:id/explain`, `GET /audits/:id/ai` (also runs automatically after every audit when an AI key is set)
* Contacts: `POST /leads/:id/contacts` (reads home, /contact and /about pages; MX-verified)
* Reports: `POST /leads/:id/report`, `GET /leads/:id/reports`, `GET /reports`, `GET /reports/:id/download`, `DELETE /reports/:id`
* Emails: `POST /leads/:id/email/draft`, `GET /leads/:id/emails`, `PATCH|DELETE /emails/:id`, `GET /emails/:id/preflight`, `POST /emails/:id/approve|test|send`
* Public: `GET|POST /public/unsubscribe/:token` (signed link, no login)

## Email and AI

* AI input is always the structured audit data, output is JSON validated with Zod (one retry), and text is only stored for real issue ids.
  Model names come from `OPENAI_MODEL_FAST`/`OPENAI_MODEL_STRONG` (or the `ANTHROPIC_` ones). Tokens and estimated cost go to the usage log.
* Sending uses SMTP (`SMTP_*`, `EMAIL_FROM_ADDRESS`): Gmail app password, Resend SMTP or any provider.
  Default flow is draft, human approval, send (`autoApprove` is off). Every email has your address and an unsubscribe link (also as List-Unsubscribe),
  checks the unsubscribe list, respects the daily limit and a 60 second gap, attaches the PDF, and warns for EU/UK recipients.
* Set `PUBLIC_API_URL` to the public address of this API so unsubscribe links work for the people who receive them.
* Deliverability is on you: use a separate outreach domain with SPF, DKIM and DMARC, and start with about 20 emails a day.
* Not built yet (Phase 3): scheduling, follow-ups, open/click/reply tracking, bounce handling, domain health check.

## Security notes

bcrypt passwords, JWT in an httpOnly cookie, CSRF double-submit token on every state-changing request, Helmet, CORS limited to
`CLIENT_ORIGIN`, rate limits (login, search, audit, key tests), Zod validation that rejects unknown fields, every query scoped
by `userId`, API keys only in the server environment (never in the database or the browser) and only reported masked, and SSRF protection (private and loopback addresses are
blocked at DNS time, on every redirect and inside the browser).

The first account is always allowed and becomes the owner. More accounts need `ALLOW_REGISTRATION=true`.

## Notes

* Audits never submit forms or log in, respect robots.txt and fetch at most 1 request per second per domain.
* A check that cannot run (for example PageSpeed quota exceeded) is recorded as skipped with a reason and is never reported as a problem.
* Antivirus "HTTPS scanning" (for example Avast) re-signs certificates on your own machine, which can make the SSL check show
  misleading results locally. It does not affect a deployed server.
