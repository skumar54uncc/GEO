import crypto from "crypto";
import fs from "fs";
import path from "path";
import { README_FOR_BOT } from "./readme";
import type { ExchangeTarget, ExchangeTransport, Heartbeat, InboxFile, PackFile, RejectReason } from "./transport";

export const MAX_ARCHIVES = 12;
export const MAX_REQUEST_BYTES = 64 * 1024;

const LAYOUT = ["outbox", "outbox/latest", "outbox/archive", "outbox/requests", "requests", "requests/inbox", "requests/processed", "requests/rejected"];
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ARCHIVE = /^\d{4}-\d{2}-\d{2}_[0-9a-f-]{36}$/i;
const PACK_FILE = /^[A-Za-z0-9_][A-Za-z0-9_.-]*$/;
const STAGING = ".staging-";
const PREVIOUS = ".previous";

/** A folder on this laptop. Google Drive for Desktop syncs it; Scout itself never talks to Google. */
export class LocalFolderTransport implements ExchangeTransport {
  /** Only the worker recovers after a crash: a second process could otherwise delete a write in progress. */
  constructor(
    private readonly root: string,
    opts: { recover?: boolean } = {},
  ) {
    for (const d of LAYOUT) {
      const dir = path.join(root, d);
      fs.mkdirSync(dir, { recursive: true });
      if (fs.lstatSync(dir).isSymbolicLink()) throw new Error(`Exchange folder ${d} is a symlink; refusing to use it`);
    }
    if (opts.recover !== false) {
      this.recover("outbox");
      this.recover("outbox/archive");
    }
    fs.mkdirSync(path.join(root, "outbox/latest"), { recursive: true });
    const readme = path.join(root, "README_FOR_BOT.md");
    if (!fs.existsSync(readme) || fs.readFileSync(readme, "utf8") !== README_FOR_BOT) this.writeFile(readme, README_FOR_BOT);
  }

  async writeAtomic(target: ExchangeTarget, files: readonly PackFile[]): Promise<void> {
    for (const f of files) if (!PACK_FILE.test(f.name)) throw new Error("Invalid pack file name");
    if (target.area === "request") {
      if (!UUID.test(target.requestId)) throw new Error("Invalid request id");
      const dir = path.join(this.root, "outbox/requests", target.requestId.toLowerCase());
      fs.mkdirSync(dir, { recursive: true });
      for (const f of files) this.writeFile(path.join(dir, f.name), f.content);
      return;
    }
    if (target.area === "archive") {
      if (!ARCHIVE.test(target.name)) throw new Error("Invalid archive name");
      this.replaceFolder("outbox/archive", target.name, files);
      this.prune();
      return;
    }
    this.replaceFolder("outbox", "latest", files);
  }

  async listRequests(): Promise<InboxFile[]> {
    const inbox = path.join(this.root, "requests/inbox");
    const out: InboxFile[] = [];
    for (const entry of fs.readdirSync(inbox, { withFileTypes: true })) {
      if (!entry.isFile() || entry.name.startsWith(".") || !entry.name.toLowerCase().endsWith(".json")) continue;
      const file = this.readSmallFile(path.join(inbox, entry.name));
      if (file) out.push({ name: entry.name, ...file });
    }
    return out.sort((a, b) => a.modifiedAt.getTime() - b.modifiedAt.getTime() || (a.name < b.name ? -1 : 1));
  }

  async moveRequest(name: string, to: "processed" | "rejected", why?: RejectReason): Promise<void> {
    if (path.basename(name) !== name || name.startsWith(".")) throw new Error("Invalid request file name");
    const dir = path.join(this.root, "requests", to);
    const ext = path.extname(name);
    const stem = name.slice(0, name.length - ext.length);
    let target = name;
    for (let i = 2; fs.existsSync(path.join(dir, target)); i++) target = `${stem}-${i}${ext}`;
    if (why) {
      const body = { file: target, reason_code: why.code, reason: why.reason, rejected_at: new Date().toISOString() };
      this.writeFile(path.join(dir, `${target}.reason.json`), `${JSON.stringify(body, null, 2)}\n`);
    }
    fs.renameSync(path.join(this.root, "requests/inbox", name), path.join(dir, target));
  }

  async heartbeat(beat: Heartbeat): Promise<void> {
    this.writeFile(path.join(this.root, "heartbeat.json"), `${JSON.stringify(beat, null, 2)}\n`);
  }

  /** Opens without following a symlink and checks size on the open file, so the file cannot be swapped in between. */
  private readSmallFile(file: string): { text: string; modifiedAt: Date } | null {
    let fd: number;
    try {
      fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    } catch {
      return null;
    }
    try {
      const st = fs.fstatSync(fd);
      if (!st.isFile() || st.size > MAX_REQUEST_BYTES) return null;
      return { text: fs.readFileSync(fd, "utf8"), modifiedAt: st.mtime };
    } catch {
      return null;
    } finally {
      fs.closeSync(fd);
    }
  }

  /** Temp file in the same folder, fsync, rename. */
  private writeFile(file: string, content: string): void {
    const tmp = path.join(path.dirname(file), `${STAGING}${crypto.randomUUID()}`);
    try {
      const fd = fs.openSync(tmp, "wx");
      try {
        fs.writeFileSync(fd, content);
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      fs.renameSync(tmp, file);
    } catch (err) {
      fs.rmSync(tmp, { force: true });
      throw err;
    }
  }

  /** Writes every file to a staging folder first; only then does the folder take the real name. */
  private replaceFolder(parent: string, name: string, files: readonly PackFile[]): void {
    const base = path.join(this.root, parent);
    const staging = path.join(base, `${STAGING}${crypto.randomUUID()}`);
    const target = path.join(base, name);
    const previous = path.join(base, `.${name}${PREVIOUS}`);
    try {
      fs.mkdirSync(staging);
      for (const f of files) this.writeFile(path.join(staging, f.name), f.content);
      fs.rmSync(previous, { recursive: true, force: true });
      if (fs.existsSync(target)) fs.renameSync(target, previous);
      fs.renameSync(staging, target);
      fs.rmSync(previous, { recursive: true, force: true });
    } catch (err) {
      fs.rmSync(staging, { recursive: true, force: true });
      if (!fs.existsSync(target) && fs.existsSync(previous)) fs.renameSync(previous, target);
      throw err;
    }
  }

  /** After a crash: put a pack back if it was caught between the two renames, and drop staging leftovers. */
  private recover(parent: string): void {
    const base = path.join(this.root, parent);
    for (const name of fs.readdirSync(base)) {
      const full = path.join(base, name);
      if (name.startsWith(STAGING)) fs.rmSync(full, { recursive: true, force: true });
      else if (name.startsWith(".") && name.endsWith(PREVIOUS)) {
        const target = path.join(base, name.slice(1, -PREVIOUS.length));
        const lost = !fs.existsSync(target) || fs.readdirSync(target).length === 0;
        if (lost) {
          fs.rmSync(target, { recursive: true, force: true });
          fs.renameSync(full, target);
        } else fs.rmSync(full, { recursive: true, force: true });
      }
    }
  }

  private prune(): void {
    const base = path.join(this.root, "outbox/archive");
    const packs = fs.readdirSync(base).filter((n) => ARCHIVE.test(n)).sort().reverse();
    for (const old of packs.slice(MAX_ARCHIVES)) fs.rmSync(path.join(base, old), { recursive: true, force: true });
  }
}
