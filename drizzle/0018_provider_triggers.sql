-- One row per paid job trigger, written before the call, so a crash or redelivery resumes the job instead of paying again.
CREATE TABLE IF NOT EXISTS "provider_triggers" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "provider" text NOT NULL,
  "params_hash" text NOT NULL,
  "job_id" text,
  "created_at" timestamptz DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "provider_triggers_once" ON "provider_triggers" ("provider", "params_hash");
