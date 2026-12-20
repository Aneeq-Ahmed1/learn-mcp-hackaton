-- Better Auth's rate limiter stores its counters in D1 (see src/auth.ts).
--
-- 0001 already contains this table for a database created after the limiter
-- was enabled. This migration exists for a database that applied the earlier
-- 0001 (before rate limiting), where D1 would otherwise never re-run it. It is
-- idempotent, so applying it on a fresh database is a no-op.
create table if not exists "rateLimit" ("id" text not null primary key, "key" text not null unique, "count" integer not null, "lastRequest" bigint not null);
