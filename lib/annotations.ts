import { and, desc, eq, inArray } from "drizzle-orm";
import { z } from "zod";
import { NotFoundError, ValidationError, getCampaign } from "@/lib/campaigns";
import type { Db } from "@/lib/db/pg/client";
import { campaignAnnotations, prompts } from "@/lib/db/pg/schema";

export const ANNOTATION_KINDS = ["press_release", "campaign_launch", "content_launch"] as const;
export type AnnotationKind = (typeof ANNOTATION_KINDS)[number];

export const annotationKindLabel: Record<AnnotationKind, string> = {
  press_release: "Press release",
  campaign_launch: "Campaign launch",
  content_launch: "Content launch",
};

const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

/** Optional: the page that was changed, and the prompts the change was meant to win. */
export const changeInput = z
  .object({
    url: z.url({ protocol: /^https?$/, error: "Change URL must start with http:// or https://" }).max(2000),
    changed_on: z.iso.date(),
    description: z.string().trim().min(1).max(300),
    target_prompt_ids: z.array(z.uuid()).min(1, "Pick at least one target prompt").max(200),
  })
  .strict();

export const annotationInput = z.object({
  kind: z.enum(ANNOTATION_KINDS),
  occurred_on: isoDate,
  note: z.string().trim().min(1).max(2000),
  change: changeInput.nullish(),
});

export type AnnotationRow = typeof campaignAnnotations.$inferSelect;

export async function listCampaignAnnotations(db: Db, orgId: string, campaignId: string): Promise<AnnotationRow[]> {
  await getCampaign(db, orgId, campaignId);
  return db
    .select()
    .from(campaignAnnotations)
    .where(eq(campaignAnnotations.campaignId, campaignId))
    .orderBy(desc(campaignAnnotations.occurredOn), desc(campaignAnnotations.createdAt));
}

export async function createCampaignAnnotation(
  db: Db,
  opts: { orgId: string; campaignId: string; userId: string | null; input: unknown },
): Promise<AnnotationRow> {
  await getCampaign(db, opts.orgId, opts.campaignId);
  const parsed = annotationInput.safeParse(opts.input);
  if (!parsed.success) {
    throw new ValidationError(parsed.error.issues.map((i) => i.message).join("; "));
  }
  const change = parsed.data.change ? { ...parsed.data.change, target_prompt_ids: [...new Set(parsed.data.change.target_prompt_ids)] } : null;
  if (change) {
    const found = await db
      .select({ id: prompts.id })
      .from(prompts)
      .where(and(eq(prompts.campaignId, opts.campaignId), inArray(prompts.id, change.target_prompt_ids)));
    if (found.length !== change.target_prompt_ids.length) throw new ValidationError("A target prompt is not in this campaign");
  }
  const [row] = await db
    .insert(campaignAnnotations)
    .values({
      campaignId: opts.campaignId,
      kind: parsed.data.kind,
      occurredOn: parsed.data.occurred_on,
      note: parsed.data.note,
      change,
      createdBy: opts.userId,
    })
    .returning();
  return row;
}

export async function deleteCampaignAnnotation(
  db: Db,
  opts: { orgId: string; campaignId: string; id: string },
): Promise<void> {
  await getCampaign(db, opts.orgId, opts.campaignId);
  const deleted = await db
    .delete(campaignAnnotations)
    .where(and(eq(campaignAnnotations.id, opts.id), eq(campaignAnnotations.campaignId, opts.campaignId)))
    .returning({ id: campaignAnnotations.id });
  if (!deleted.length) throw new NotFoundError("Annotation not found.");
}
