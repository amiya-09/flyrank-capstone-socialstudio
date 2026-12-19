# Multi-Platform Social Campaign Publisher (FlyRank capstone)

Turns one published blog post into a scheduled, multi-platform social campaign
(Instagram 1080x1080, X 1600x900) published through a SocialPublisher adapter
layer. The core of the project is reliability: idempotency, rate limits, durable
scheduling, signed webhooks. Everything runs against our OWN fake platform
server in /fake-platform. NEVER connect to a real social account.

## Repo layout
- /fake-platform  standalone test-double server (own package.json, own Dockerfile)
- /app            main service (not started yet)
- /docs           design docs
- Root files required at submission: README.md, capstone.yaml, EVIDENCE.md,
  BUILDLOG.md, .env.example

## Stack and conventions
- Node 20+, TypeScript strict mode, Express, Zod validation, Pino logging,
  Jest (+ supertest for HTTP). The app will add Prisma, PostgreSQL, Redis, BullMQ.
- Each package (fake-platform, app) is independent: no shared code or database.
- Layered code: HTTP (routes) / logic (services) / data (repositories). No
  business logic in route handlers.

## Non-negotiable rules
- Never commit secrets. Tokens and secrets live in .env; .env.example has
  placeholders only. Never log token values or request bodies containing them.
- Always run the relevant tests and show the real output before saying
  something works. Never claim it works without running it.
- Only touch files inside the folder named by the task.
- Small, focused changes. Do not generate unrelated features.
- End each task by listing files created/changed and any decisions you made.

## Key design decisions
- Two idempotency layers: client -> our API (idempotency_keys table, unique per
  user + key, with request hash; same key + different body = reject) and
  worker -> platform (key = "{social_posts.id}:{revision}", identical on every
  retry of the same post).
- Database is the source of truth; the queue only wakes workers.
- Post status: queued -> publishing -> published | failed. A post becomes
  "published" ONLY after a signature-verified delivery webhook, never just
  because the HTTP publish call succeeded.
- Worker claims rows with an atomic conditional UPDATE; rows stuck in
  "publishing" past a lease timeout (and with no external_post_id) are retried
  with the SAME idempotency key.
- Multi-user isolation: every user-owned table has user_id; every repository
  method takes userId; other users' resources return 404.
- Fake platform: issues access + refresh tokens, honors Idempotency-Key,
  injects faults on demand, sends HMAC-signed webhooks containing only the
  platform's post id.