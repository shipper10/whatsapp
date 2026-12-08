import { open, stat } from "node:fs/promises";
import type { Readable } from "node:stream";
import type {
  AnyMessageContent,
  AuthenticationState,
  Contact,
  GroupMetadata,
  MiscMessageGenerationOptions,
  WAMessage,
} from "@whiskeysockets/baileys";
import makeWASocket, {
  Browsers,
  DisconnectReason,
  fetchLatestBaileysVersion,
  makeCacheableSignalKeyStore,
  normalizeMessageContent,
} from "@whiskeysockets/baileys";
import type { Db } from "../../../db/client.js";
import type {
  CachedSend,
  IncomingMessage,
  OutgoingDocument,
  OutgoingText,
  SendResult,
  WhatsAppProvider,
} from "../types.js";
import { useDbAuthState } from "./authState.js";
import { extractIncoming } from "./extract.js";
import { planMedia } from "./media.js";
import { UploadMeter } from "./uploadMeter.js";

async function readHead(path: string, n: number): Promise<Buffer | undefined> {
  try {
    const fh = await open(path, "r");
    try {
      const buf = Buffer.alloc(n);
      const { bytesRead } = await fh.read(buf, 0, n, 0);
      return buf.subarray(0, bytesRead);
    } finally {
      await fh.close();
    }
  } catch {
    return undefined;
  }
}

/** The slice of the Baileys socket this provider uses (lets tests inject a fake). */
export interface SocketLike {
  ev: { on(event: string, listener: (arg: never) => void): void };
  sendMessage(
    jid: string,
    content: AnyMessageContent,
    options?: MiscMessageGenerationOptions,
  ): Promise<WAMessage | undefined>;
  requestPairingCode(phoneNumber: string): Promise<string>;
  end(error: Error | undefined): void;
  /** Used by the bridge only. */
  groupFetchAllParticipating?(): Promise<Record<string, GroupMetadata>>;
  signalRepository?: { lidMapping?: { getPNForLID(lid: string): Promise<string | null> } };
  updateMediaMessage?: (msg: WAMessage) => Promise<WAMessage>;
}

export type LinkState =
  | "starting"
  | "qr"
  | "open"
  | "reconnecting"
  | "logged_out"
  | "replaced"
  | "stopped";
export interface LinkStatus {
  state: LinkState;
  /** Raw QR payload while waiting for a scan. */
  qr?: string;
  /** Own WhatsApp id once linked. */
  me?: string;
}

interface Logger {
  info: (o: object, m?: string) => void;
  warn: (o: object, m?: string) => void;
  error: (o: object, m?: string) => void;
}

export interface BaileysDeps {
  db: Db;
  logger: Logger;
  /** Pino-compatible logger handed to Baileys itself (keep it quiet: it is very chatty). */
  baileysLogger: unknown;
  onMessage: (id: string, msg: IncomingMessage) => Promise<void>;
  minSendGapMs: () => Promise<number>;
  /** Where uploaded files are remembered across restarts (optional: the cache then lives in memory only). */
  uploadCache?: {
    load(key: string): Promise<CachedUpload | undefined>;
    save(key: string, v: CachedUpload): Promise<void>;
    remove(key: string): Promise<void>;
    /** Keys that start with this prefix. */
    keysWith(prefix: string): Promise<string[]>;
  };
  /** Bridge tap: every message event (including the account's own), before the bot's own filtering. */
  onRawMessage?: (m: WAMessage) => void;
  /** Bridge tap: message updates (edits and revocations arrive here). */
  onRawUpdate?: (updates: { key: WAMessage["key"]; update: Partial<WAMessage> }[]) => void;
  /** Bridge tap: someone reacted to (or un-reacted from) a message. */
  onRawReaction?: (
    list: { key: WAMessage["key"]; reaction: { text?: string | null; key?: WAMessage["key"] } }[],
  ) => void;
  namespace?: string;
  socketFactory?: (auth: AuthenticationState) => Promise<SocketLike>;
  /** Test hooks. */
  sleep?: (ms: number) => Promise<void>;
  backoffMs?: (attempt: number) => number;
}

const RECENT_MAX = 300;
const CACHE_MAX = 200;

export interface CachedUpload {
  msg: WAMessage;
  followUpText?: string;
  at: number;
}
const defaultSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const defaultBackoff = (attempt: number) => Math.min(60_000, 2_000 * 2 ** Math.min(attempt, 5));

export class BaileysProvider implements WhatsAppProvider {
  readonly name = "baileys";
  private sock: SocketLike | null = null;
  private status_: LinkStatus = { state: "starting" };
  private stopped = false;
  private attempt = 0;
  private timer: NodeJS.Timeout | null = null;
  /** Recent inbound messages, kept only so replies can quote the asker. */
  private recent = new Map<string, WAMessage>();
  /** Messages this account sent (the bridge's copies), kept apart so they never push out the asker messages above. */
  private sentRecent = new Map<string, WAMessage>();
  private sendChain: Promise<unknown> = Promise.resolve();
  private readonly uploads = new UploadMeter();
  private readonly uploaded = new Map<string, CachedUpload>();
  private lastSendAt = 0;
  private readonly contacts = new Map<string, { name?: string; notify?: string }>();
  /** Names people chose for themselves (from the push name on their messages), by every id we know them by. */
  private readonly pushNames = new Map<string, string>();
  /** LID -> phone number, filled on demand. */
  private readonly lidPhones = new Map<string, string>();
  private authClear: (() => Promise<void>) | null = null;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly backoff: (n: number) => number;

  constructor(private readonly deps: BaileysDeps) {
    this.sleep = deps.sleep ?? defaultSleep;
    this.backoff = deps.backoffMs ?? defaultBackoff;
  }

  status(): LinkStatus {
    return { ...this.status_ };
  }

  async start(): Promise<void> {
    this.stopped = false;
    await this.connect();
  }

  /** Manual retry after "replaced" (another client held the login) or a stuck reconnect loop. */
  async reconnect(): Promise<void> {
    if (this.stopped || this.status_.state === "open") return;
    if (this.timer) clearTimeout(this.timer);
    this.sock?.end(undefined);
    this.sock = null;
    this.attempt = 0;
    await this.connect();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.status_ = { state: "stopped" };
    this.sock?.end(undefined);
    this.sock = null;
  }

  /** Alternative to QR for linking from a phone you do not hold: WhatsApp > Linked devices > link with phone number. */
  async requestPairingCode(phoneDigits: string): Promise<string> {
    const digits = phoneDigits.replace(/\D/g, "");
    if (digits.length < 7) throw new Error("Enter the phone number with its country code.");
    // The socket needs a moment after (re)start before WhatsApp accepts a pairing request.
    for (let i = 0; i < 40; i++) {
      if (this.status_.state === "open") throw new Error("already linked");
      if (this.sock && this.status_.state === "qr") break;
      await this.sleep(500);
    }
    if (!this.sock || this.status_.state !== "qr")
      throw new Error("WhatsApp is not ready yet — wait a few seconds and try again.");
    return this.sock.requestPairingCode(digits);
  }

  private async connect(): Promise<void> {
    if (this.stopped) return;
    const { state, saveCreds, clear } = await useDbAuthState(this.deps.db, this.deps.namespace);
    this.authClear = clear;
    const sock = await (this.deps.socketFactory ?? this.defaultFactory)(state);
    this.sock = sock;
    this.status_ = { state: "starting" };

    sock.ev.on("creds.update", (() => {
      void saveCreds().catch((e) =>
        this.deps.logger.error({ err: String(e) }, "saving WhatsApp credentials failed"),
      );
    }) as never);

    sock.ev.on("connection.update", ((u: {
      connection?: string;
      qr?: string;
      lastDisconnect?: { error?: unknown };
    }) => {
      if (sock !== this.sock) return; // stale socket
      if (u.qr) this.status_ = { state: "qr", qr: u.qr };
      if (u.connection === "open") {
        this.attempt = 0;
        this.status_ = { state: "open", me: (state.creds.me as { id?: string } | undefined)?.id };
        this.deps.logger.info({ me: this.status_.me }, "WhatsApp connected");
      } else if (u.connection === "close") {
        void this.onClose(u.lastDisconnect?.error);
      }
    }) as never);

    if (this.deps.onRawUpdate) {
      const tap = this.deps.onRawUpdate;
      sock.ev.on("messages.update", ((
        list: { key: WAMessage["key"]; update: Partial<WAMessage> }[],
      ) => {
        try {
          tap(list);
        } catch (err) {
          this.deps.logger.error({ err: String(err) }, "bridge update tap failed");
        }
      }) as never);
    }
    if (this.deps.onRawReaction) {
      const tap = this.deps.onRawReaction;
      sock.ev.on("messages.reaction", ((list: Parameters<typeof tap>[0]) => {
        try {
          tap(list);
        } catch (err) {
          this.deps.logger.error({ err: String(err) }, "bridge reaction tap failed");
        }
      }) as never);
    }
    sock.ev.on("contacts.upsert", ((list: Contact[]) => this.noteContacts(list)) as never);
    sock.ev.on("contacts.update", ((list: Partial<Contact>[]) => this.noteContacts(list)) as never);

    sock.ev.on("messages.upsert", ((e: { messages: WAMessage[]; type: string }) => {
      if (this.deps.onRawMessage) {
        for (const m of e.messages) {
          // Messages the account itself wrote on its phone often arrive as "append"; old history also does, so only fresh ones.
          const ts = Number(m.messageTimestamp ?? 0);
          const fresh = Math.floor(Date.now() / 1000) - ts < 120;
          if (e.type !== "notify" && !(m.key.fromMe && fresh)) continue;
          this.remember(m);
          this.notePushName(m);
          try {
            this.deps.onRawMessage(m);
          } catch (err) {
            this.deps.logger.error({ err: String(err) }, "bridge tap failed");
          }
        }
      }
      if (e.type !== "notify") return; // history / appended messages are not requests
      for (const m of e.messages) {
        const incoming = extractIncoming(m);
        if (!incoming) continue;
        this.remember(m);
        void this.deps
          .onMessage(incoming.messageId, incoming)
          .catch((err) => this.deps.logger.error({ err: String(err) }, "message handler failed"));
      }
    }) as never);
  }

  private noteContacts(list: Partial<Contact>[]): void {
    for (const c of list) {
      const ids = [c.id, c.lid, c.phoneNumber].filter((x): x is string => !!x);
      for (const id of ids) {
        const cur = this.contacts.get(id) ?? {};
        this.contacts.set(id, { name: c.name ?? cur.name, notify: c.notify ?? cur.notify });
      }
    }
  }

  private notePushName(m: WAMessage): void {
    const name = m.pushName;
    if (!name || m.key.fromMe) return;
    const ids = [
      m.key.participant,
      (m.key as { participantAlt?: string }).participantAlt,
      m.key.remoteJid?.endsWith("@g.us") ? undefined : m.key.remoteJid,
      (m.key as { remoteJidAlt?: string }).remoteJidAlt,
    ];
    for (const id of ids) if (id) this.pushNames.set(id, name);
  }

  /** Best name for a person: saved in the contacts, else the name they chose for themselves. */
  displayNameOf(...jids: (string | null | undefined)[]): string | undefined {
    return (
      this.savedNameOf(...jids) ??
      jids
        .map((j) => (j ? (this.contacts.get(j)?.notify ?? this.pushNames.get(j)) : undefined))
        .find(Boolean)
    );
  }

  /** Phone digits for a PN or LID id (LIDs are looked up once, then cached). */
  phoneOf(jid: string | null | undefined): string | undefined {
    if (!jid) return undefined;
    if (jid.endsWith("@s.whatsapp.net")) return jid.split("@")[0]?.split(":")[0];
    const pn = this.lidPhones.get(jid.split(":")[0] ?? jid);
    return pn?.split("@")[0]?.split(":")[0];
  }

  /** Looks up the phone numbers behind LIDs so they can be shown (call before mapping a message). */
  async warmPhones(jids: (string | null | undefined)[]): Promise<void> {
    const map = this.sock?.signalRepository?.lidMapping;
    if (!map) return;
    for (const j of jids) {
      if (!j?.endsWith("@lid")) continue;
      const key = j.split(":")[0] ?? j;
      if (this.lidPhones.has(key)) continue;
      try {
        const pn = await map.getPNForLID(key);
        if (pn) this.lidPhones.set(key, pn);
      } catch {
        /* no mapping known */
      }
    }
  }

  /** Name saved for this person in the linked account's contacts, if WhatsApp told us (best effort, in memory). */
  savedNameOf(...jids: (string | null | undefined)[]): string | undefined {
    for (const j of jids) {
      const n = j ? this.contacts.get(j)?.name : undefined;
      if (n) return n;
    }
    return undefined;
  }

  private async onClose(error: unknown): Promise<void> {
    if (this.stopped) return;
    const code = (error as { output?: { statusCode?: number } } | undefined)?.output?.statusCode;
    this.sock = null;
    if (code === DisconnectReason.loggedOut) {
      this.deps.logger.warn(
        {},
        "WhatsApp logged out: clearing credentials, a new QR will be shown",
      );
      await this.authClear?.().catch(() => undefined);
      this.status_ = { state: "logged_out" };
      this.attempt = 0;
      await this.schedule(1_000);
      return;
    }
    if (code === DisconnectReason.connectionReplaced) {
      // Another client took over this login; fighting it would just flap. Stay down until restart.
      this.deps.logger.error({}, "WhatsApp session replaced by another client; not reconnecting");
      this.status_ = { state: "replaced" };
      return;
    }
    // restartRequired (right after pairing) and ordinary drops: reconnect with backoff.
    this.status_ = { state: "reconnecting" };
    const wait = code === DisconnectReason.restartRequired ? 0 : this.backoff(this.attempt++);
    this.deps.logger.warn({ code, retryInMs: wait }, "WhatsApp disconnected");
    await this.schedule(wait);
  }

  private async schedule(ms: number): Promise<void> {
    if (this.stopped) return;
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      void this.connect().catch((e) => {
        this.deps.logger.error({ err: String(e) }, "WhatsApp reconnect failed");
        void this.onClose(undefined);
      });
    }, ms);
    this.timer.unref?.();
  }

  private readonly defaultFactory = async (auth: AuthenticationState): Promise<SocketLike> => {
    let version: [number, number, number] | undefined;
    try {
      version = (await fetchLatestBaileysVersion()).version;
    } catch {
      /* fall back to the version bundled with the library */
    }
    return makeWASocket({
      auth: {
        creds: auth.creds,
        keys: makeCacheableSignalKeyStore(auth.keys, this.deps.baileysLogger as never),
      },
      version,
      logger: this.deps.baileysLogger as never,
      browser: Browsers.ubuntu("Chrome"),
      printQRInTerminal: false,
      markOnlineOnConnect: false,
      fetchAgent: this.uploads,
      syncFullHistory: false,
      generateHighQualityLinkPreview: false,
      shouldIgnoreJid: (jid: string) =>
        jid === "status@broadcast" || jid.endsWith("@newsletter") || jid.endsWith("@broadcast"),
      getMessage: async () => undefined,
    }) as unknown as SocketLike;
  };

  private remember(m: WAMessage): void {
    const id = m.key.id;
    if (!id) return;
    this.recent.set(id, m);
    if (this.recent.size > RECENT_MAX) {
      const oldest = this.recent.keys().next().value;
      if (oldest !== undefined) this.recent.delete(oldest);
    }
  }

  /**
   * Spaces the START of sends by the minimum gap, but lets them run side by side: a multi-minute upload
   * must not hold up every other reply.
   */
  private async enqueue<T>(job: () => Promise<T>): Promise<T> {
    const slot = this.sendChain.then(async () => {
      const gap = await this.deps.minSendGapMs().catch(() => 0);
      const wait = this.lastSendAt + gap - Date.now();
      if (wait > 0) await this.sleep(wait);
      this.lastSendAt = Date.now();
    });
    this.sendChain = slot.catch(() => undefined);
    await slot;
    return job();
  }

  /** Edits one of our own text messages (progress/status). Bypasses pacing; a few edits per ten seconds are normal. */
  async editText(conversationId: string, messageId: string, text: string): Promise<boolean> {
    const sock = this.sock;
    if (!sock || this.status_.state !== "open") return false;
    try {
      await sock.sendMessage(conversationId, {
        text,
        edit: { remoteJid: conversationId, fromMe: true, id: messageId },
      } as AnyMessageContent);
      return true;
    } catch (e) {
      this.deps.logger.warn({ err: String(e) }, "editing a status message failed");
      return false;
    }
  }

  private async deliver(
    jid: string,
    content: AnyMessageContent,
    quoteId?: string,
  ): Promise<SendResult & { raw?: WAMessage }> {
    const sock = this.sock;
    if (!sock || this.status_.state !== "open")
      return { confirmed: false, error: "whatsapp not connected" };
    try {
      const quoted = quoteId
        ? (this.recent.get(quoteId) ?? this.sentRecent.get(quoteId))
        : undefined;
      const sent = await sock.sendMessage(jid, content, quoted ? { quoted } : undefined);
      const id = sent?.key?.id;
      if (sent?.key?.id) {
        this.sentRecent.set(sent.key.id, sent);
        if (this.sentRecent.size > RECENT_MAX * 2) {
          const oldest = this.sentRecent.keys().next().value;
          if (oldest !== undefined) this.sentRecent.delete(oldest);
        }
      }
      return id
        ? { confirmed: true, providerMessageId: id, raw: sent }
        : { confirmed: false, error: "no message id returned" };
    } catch (e) {
      return { confirmed: false, error: e instanceof Error ? e.message : String(e) };
    }
  }

  sendText(msg: OutgoingText): Promise<SendResult> {
    return this.enqueue(async () => {
      const { raw: _raw, ...res } = await this.deliver(
        msg.conversationId,
        { text: msg.text },
        msg.quoteMessageId,
      );
      return res;
    });
  }

  /** Sends a file as the WhatsApp message kind that fits it (audio, video, image or document). */
  sendDocument(msg: OutgoingDocument): Promise<SendResult> {
    return this.enqueue(async () => {
      const size = await stat(msg.filePath)
        .then((s) => s.size)
        .catch(() => undefined);
      const head = await readHead(msg.filePath, 256);
      const plan = planMedia({
        filePath: msg.filePath,
        fileName: msg.fileName,
        mimeType: msg.mimeType,
        caption: msg.caption,
        sizeBytes: size,
        head,
        audioAsDocument: msg.audioAsDocument,
        opusAsMp3: msg.opusAsMp3,
      });
      this.deps.logger.info({ kind: plan.kind, size, name: msg.fileName }, "sending file");
      const res = await this.uploads.measure(size ?? 0, msg.onUploadProgress, () =>
        this.deliver(msg.conversationId, plan.content, msg.quoteMessageId),
      );
      if (res.confirmed && plan.followUpText) {
        await this.deliver(msg.conversationId, { text: plan.followUpText }, msg.quoteMessageId);
      }
      if (res.confirmed && res.raw && msg.cache) {
        this.remember_(msg.cache.key, {
          msg: res.raw,
          followUpText: plan.followUpText,
          at: Date.now(),
        });
      }
      return {
        confirmed: res.confirmed,
        providerMessageId: res.providerMessageId,
        error: res.error,
      };
    });
  }

  private remember_(key: string, v: CachedUpload): void {
    this.uploaded.delete(key);
    this.uploaded.set(key, v);
    void this.deps.uploadCache
      ?.save(key, v)
      .catch((err) =>
        this.deps.logger.warn({ err: String(err) }, "could not store the upload cache entry"),
      );
    if (this.uploaded.size > CACHE_MAX) {
      const oldest = this.uploaded.keys().next().value;
      if (oldest !== undefined) this.uploaded.delete(oldest);
    }
  }

  cacheSize(): number {
    return this.uploaded.size;
  }

  /**
   * Re-forwards a file we already uploaded: WhatsApp reuses the stored media, so nothing is downloaded
   * from Telegram/Drive and nothing is uploaded again. Any failure returns null and the caller sends normally.
   */
  /** A fresh remembered upload: from memory, else from the database (it survives restarts). */
  private async cachedUpload(key: string, ttlMs: number): Promise<CachedUpload | undefined> {
    let hit = this.uploaded.get(key);
    if (!hit && this.deps.uploadCache) {
      hit = await this.deps.uploadCache.load(key).catch(() => undefined);
      if (hit) this.uploaded.set(key, hit);
    }
    if (hit && Date.now() - hit.at > ttlMs) {
      this.uploaded.delete(key);
      void this.deps.uploadCache?.remove(key).catch(() => undefined);
      return undefined;
    }
    return hit;
  }

  async partCount(key: string): Promise<number> {
    const prefix = `${key}#1/`;
    const keys = new Set([...this.uploaded.keys()].filter((k) => k.startsWith(prefix)));
    for (const k of (await this.deps.uploadCache?.keysWith(prefix).catch(() => [])) ?? [])
      keys.add(k);
    const first = [...keys][0];
    return first ? Number(first.slice(prefix.length)) || 0 : 0;
  }

  async hasCached(keys: string[], ttlMs: number): Promise<boolean> {
    for (const k of keys) if (!(await this.cachedUpload(k, ttlMs))) return false;
    return keys.length > 0;
  }

  async sendCached(msg: CachedSend): Promise<SendResult | null> {
    const hit = await this.cachedUpload(msg.cache.key, msg.cache.ttlMs);
    if (!hit) return null;
    return this.enqueue(async () => {
      // Documents with a caption arrive wrapped; unwrap so the caption can be replaced.
      const m = normalizeMessageContent(hit.msg.message) as
        | Record<string, Record<string, unknown> | undefined>
        | undefined;
      const kind = m && ["documentMessage", "videoMessage", "imageMessage"].find((k) => m[k]);
      // Same file, the caption of THIS request.
      const forward =
        kind && m
          ? ({
              ...hit.msg,
              message: { [kind]: { ...m[kind], caption: msg.caption ?? "" } },
            } as WAMessage)
          : hit.msg;
      const res = await this.deliver(
        msg.conversationId,
        { forward } as AnyMessageContent,
        msg.quoteMessageId,
      );
      if (!res.confirmed) {
        this.uploaded.delete(msg.cache.key);
        void this.deps.uploadCache?.remove(msg.cache.key).catch(() => undefined);
        this.deps.logger.warn(
          { error: res.error },
          "re-forwarding a cached file failed; sending normally",
        );
        return null;
      }
      if (!kind && (hit.followUpText ?? msg.caption)) {
        await this.deliver(
          msg.conversationId,
          { text: msg.caption ?? hit.followUpText ?? "" },
          msg.quoteMessageId,
        );
      }
      this.deps.logger.info({ key: msg.cache.key }, "re-sent a cached upload");
      return { confirmed: true, providerMessageId: res.providerMessageId };
    });
  }

  /** Bridge: sends any content, paced like every other send. Optionally quotes a message seen recently. */
  sendBridge(jid: string, content: AnyMessageContent, quoteId?: string): Promise<SendResult> {
    return this.enqueue(async () => {
      const { raw: _raw, ...res } = await this.deliver(jid, content, quoteId);
      return res;
    });
  }

  /** A message seen recently (kept for quoting); the bridge uses it to learn who edited a message. */
  recentMessage(id: string): WAMessage | undefined {
    return this.recent.get(id) ?? this.sentRecent.get(id);
  }

  /** Bridge: reacts to a message ("" removes the reaction). Needs the message's key, so it must be a recent one or our own. */
  async sendReaction(jid: string, messageId: string, emoji: string): Promise<boolean> {
    const sock = this.sock;
    if (!sock || this.status_.state !== "open") return false;
    const known = (this.recent.get(messageId) ?? this.sentRecent.get(messageId))?.key;
    if (!known && jid.endsWith("@g.us"))
      throw new Error("that message is too old to react to (not in memory)");
    const key = known ?? { remoteJid: jid, id: messageId, fromMe: true };
    await sock.sendMessage(jid, { react: { text: emoji, key } } as AnyMessageContent);
    return true;
  }

  /** Bridge: deletes ("for everyone") a message this account sent. */
  async deleteMessage(jid: string, id: string): Promise<boolean> {
    const sock = this.sock;
    if (!sock || this.status_.state !== "open") return false;
    await sock.sendMessage(jid, {
      delete: { remoteJid: jid, fromMe: true, id },
    } as AnyMessageContent);
    return true;
  }

  /** Bridge: sends pictures/videos as one WhatsApp album (a parent album message, then the children linked to it). */
  sendAlbum(
    jid: string,
    items: { type: "image" | "video"; path: string; caption: string }[],
    quoteId?: string,
  ): Promise<string[]> {
    return this.enqueue(async () => {
      const parent = await this.deliver(
        jid,
        {
          album: {
            expectedImageCount: items.filter((i) => i.type === "image").length,
            expectedVideoCount: items.filter((i) => i.type === "video").length,
          },
        } as unknown as AnyMessageContent,
        quoteId,
      );
      if (!parent.confirmed || !parent.raw?.key) throw new Error(parent.error ?? "album not sent");
      const ids: string[] = [];
      for (const it of items) {
        const content = (it.type === "image"
          ? { image: { url: it.path }, caption: it.caption || undefined }
          : {
              video: { url: it.path },
              caption: it.caption || undefined,
            }) as unknown as AnyMessageContent;
        const res = await this.deliver(jid, {
          ...content,
          albumParentKey: parent.raw.key,
        } as unknown as AnyMessageContent);
        if (!res.confirmed || !res.providerMessageId)
          throw new Error(res.error ?? "album item not sent");
        ids.push(res.providerMessageId);
      }
      return ids;
    });
  }

  /** Bridge: all groups/communities the account is in. */
  async groups(): Promise<GroupMetadata[]> {
    if (!this.sock?.groupFetchAllParticipating || this.status_.state !== "open") return [];
    return Object.values(await this.sock.groupFetchAllParticipating());
  }

  /** Bridge: downloads a received media message as a stream, so big files never sit in memory. */
  async downloadStream(m: WAMessage): Promise<Readable> {
    const { downloadMediaMessage } = await import("@whiskeysockets/baileys");
    const sock = this.sock;
    return downloadMediaMessage(
      m,
      "stream",
      {},
      {
        logger: this.deps.baileysLogger as never,
        reuploadRequest: (x: WAMessage) =>
          sock?.updateMediaMessage?.(x) ?? Promise.reject(new Error("whatsapp not connected")),
      },
    ) as Promise<Readable>;
  }

  /** For operators: wipe the stored login so the next start shows a fresh QR. */
  async resetLogin(): Promise<void> {
    await this.authClear?.();
    this.sock?.end(undefined);
  }
}
