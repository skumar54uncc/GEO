/**
 * How packs and requests cross between Scout and the email bot. Callers know only this interface, so another
 * transport (for example a Google Sheets one, see BACKLOG V1_1) can replace the folder without touching them.
 */
export type PackFile = { name: string; content: string };

export type ExchangeTarget =
  /** The newest published pack. Replaced as a whole. */
  | { area: "latest" }
  /** One dated pack, `<YYYY-MM-DD>_<scan id>`. Replaced as a whole; only the newest archives are kept. */
  | { area: "archive"; name: string }
  /** One request's folder. Files are added or replaced one at a time. */
  | { area: "request"; requestId: string };

export type InboxFile = { name: string; text: string; modifiedAt: Date };
export type RejectReason = { code: string; reason: string };

export type Heartbeat = {
  last_seen: string;
  worker_up: boolean;
  app_version: string;
  freeze_tag: string;
  pending_requests: number;
};

export interface ExchangeTransport {
  /** Readers see the old content or the new content, never a mixture within one file or one pack. */
  writeAtomic(target: ExchangeTarget, files: readonly PackFile[]): Promise<void>;
  /** Readable request files, oldest first. Anything that is not a small regular .json file is ignored. */
  listRequests(): Promise<InboxFile[]>;
  moveRequest(name: string, to: "processed" | "rejected", why?: RejectReason): Promise<void>;
  heartbeat(beat: Heartbeat): Promise<void>;
}
