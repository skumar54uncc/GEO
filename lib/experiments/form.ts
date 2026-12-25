export type SavedChange = { url: string; changed_on: string; description: string; target_prompt_ids: string[] };
export type ChangeDraft = SavedChange;
export const EMPTY_CHANGE: ChangeDraft = { url: "", changed_on: "", description: "", target_prompt_ids: [] };

const started = (c: ChangeDraft) => Boolean(c.url.trim() || c.description.trim() || c.changed_on || c.target_prompt_ids.length);

/** The change part is optional, but once it is started it has to be complete. */
export const changeReady = (c: ChangeDraft): boolean => !started(c) || Boolean(c.url.trim() && c.description.trim() && c.target_prompt_ids.length);

/** Null when nothing was filled in. The change date falls back to the annotation's own date. */
export const changePayload = (c: ChangeDraft, occurredOn: string): SavedChange | null =>
  started(c) ? { url: c.url.trim(), changed_on: c.changed_on || occurredOn, description: c.description.trim(), target_prompt_ids: c.target_prompt_ids } : null;
