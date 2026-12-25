-- Prompt requests that arrive through the exchange folder. A request can never approve itself; decided_by is a person.
CREATE TABLE IF NOT EXISTS "exchange_requests" (
  "id" uuid PRIMARY KEY NOT NULL,
  "org_id" uuid NOT NULL REFERENCES "organizations"("id"),
  "campaign_id" uuid REFERENCES "campaigns"("id"),
  "requested_by" text NOT NULL,
  "received_at" timestamptz NOT NULL,
  "payload" jsonb NOT NULL,
  "source_sha256" text NOT NULL,
  "file_settled" boolean DEFAULT false NOT NULL,
  "prompt_count" integer NOT NULL,
  "status" text NOT NULL,
  "reason_code" text,
  "reason" text,
  "reason_detail" text,
  "history" jsonb DEFAULT '[]'::jsonb NOT NULL,
  "files" text[] DEFAULT '{}'::text[] NOT NULL,
  "scan_id" uuid REFERENCES "scans"("id"),
  "decided_by" uuid REFERENCES "users"("id"),
  "decided_at" timestamptz,
  "synced_at" timestamptz,
  "created_at" timestamptz DEFAULT now() NOT NULL,
  "updated_at" timestamptz DEFAULT now() NOT NULL,
  CONSTRAINT "exchange_requests_status_check" CHECK (
    "status" IN ('received', 'rejected', 'estimated', 'awaiting_approval', 'approved', 'declined', 'running', 'done', 'failed')
  )
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "exchange_requests_org_status" ON "exchange_requests" ("org_id", "status", "created_at");
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "exchange_requests_scan" ON "exchange_requests" ("scan_id") WHERE "scan_id" IS NOT NULL;
