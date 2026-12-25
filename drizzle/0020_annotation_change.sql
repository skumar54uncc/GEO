-- WAVE 10 H1: optional record of a content change on a campaign annotation.
-- { url, changed_on, description, target_prompt_ids }
ALTER TABLE "campaign_annotations" ADD COLUMN IF NOT EXISTS "change" jsonb;
