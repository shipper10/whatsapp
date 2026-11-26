import { normalizeText } from "../core/normalize/text.js";
import type { RawEntity } from "../telegram/types.js";

/**
 * Metadata-only classification. Inputs are Telegram message metadata and Drive file metadata.
 * Nothing here reads file contents. Pure and deterministic: the same input yields the same plan,
 * which is what makes re-running the sync idempotent.
 */

export interface TgRow {
  /** telegram_messages.id */
  dbId: number;
  chatId: bigint;
  messageId: number;
  messageDate: Date;
  text: string;
  entities: RawEntity[];
  hashtags: string[];
  mediaType: string | null;
  fileName: string | null;
  fileSizeBytes: number | null;
  permalink: string | null;
  isIndex: boolean;
  returnIndexId: number | null;
  /** Album id shared by the messages of one Telegram album. */
  groupedId?: string | null;
  /** On a merged album: the files of every member, so each can be matched with its Drive copy. */
  albumFiles?: { fileName: string | null; fileSizeBytes: number | null }[];
}

export interface DriveRow {
  /** drive_files.id */
  dbId: number;
  sourceId: number;
  driveFileId: string;
  name: string;
  sizeBytes: number | null;
  modifiedTime: Date | null;
  folderPath: string | null;
  webViewLink: string | null;
}

export type ClassificationStatus = "classified" | "needs_review" | "uncategorized";

export interface PlanNode {
  key: string;
  type: "root" | "semester" | "subject" | "topic";
  name: string;
  parentKey: string | null;
  sortOrder: number;
}

export interface PlanResourceSource {
  type: "telegram" | "google_drive";
  recordId: number;
  url: string | null;
  preferred: boolean;
}

export interface PlanResource {
  key: string;
  displayName: string;
  /** Normalized, space separated text used by search. */
  searchText: string;
  nodeKey: string | null;
  status: ClassificationStatus;
  tags: string[];
  sources: PlanResourceSource[];
  sourceDate: Date | null;
}

export interface LibraryPlan {
  nodes: PlanNode[];
  resources: PlanResource[];
}

// ---------- text helpers ----------

const KEYCAP = /[0-9#*]️?⃣/g;
const RETURN_LABEL = /^\s*(return|back)\b/i;
const SEPARATOR = /^[\s─━—–\-_=~·•]{5,}$/;

export function cleanLabel(s: string): string {
  return s
    .replace(KEYCAP, " ")
    .replace(/[‍️]/g, "")
    .replace(/^[^\p{L}\p{N}]+/u, "")
    .replace(/[^\p{L}\p{N})\]]+$/u, "")
    .replace(/\s+/g, " ")
    .replace(/\s+(main\s+)?index$/i, "")
    .trim();
}

function deriveTitle(text: string): string {
  const lines = text.split("\n");
  const head: string[] = [];
  for (const l of lines) {
    if (SEPARATOR.test(l)) break;
    if (l.trim()) head.push(cleanLabel(l.replace(/\s+(main\s+)?index\s*$/i, "")));
  }
  return head.filter(Boolean).join(" ").trim();
}

interface Line {
  text: string;
  links: { id: number; label: string }[];
}

function linesOf(row: TgRow, internalId: (url: string) => number | null): Line[] {
  const out: Line[] = [];
  let offset = 0;
  for (const text of row.text.split("\n")) {
    const start = offset;
    const end = offset + text.length;
    offset = end + 1;
    const links: Line["links"] = [];
    for (const e of row.entities) {
      if (e.type !== "text_link" && e.type !== "url") continue;
      if (e.offset < start || e.offset >= end) continue;
      const label = row.text.slice(e.offset, e.offset + e.length);
      const url = e.type === "text_link" ? e.url : label;
      const id = url ? internalId(url) : null;
      if (id !== null) links.push({ id, label });
    }
    out.push({ text, links });
  }
  return out;
}

/** Text of a line without its link labels and decoration: used to tell "category" lines from "topic" lines. */
function residual(line: Line): string {
  let t = line.text;
  for (const l of line.links) t = t.replace(l.label, "");
  return t.replace(/[^\p{L}\p{N}]+/gu, "");
}

interface Ref {
  indexId: number;
  topic: string | null;
  category: string | null;
}

/** Reads one index message: which resource messages it points to, under which topic/category. */
function readIndexRefs(row: TgRow, internalId: (url: string) => number | null): Map<number, Ref> {
  const refs = new Map<number, Ref>();
  let section: string | null = null;
  let topic: string | null = null;
  for (const line of linesOf(row, internalId)) {
    const usable = line.links.filter((l) => !RETURN_LABEL.test(l.label));
    if (usable.length === 0) {
      if (SEPARATOR.test(line.text) || !line.text.trim()) continue;
      const numbered = /^\s*[\p{N}]+\s*[-–.)]\s*(.+)$/u.exec(line.text);
      if (numbered?.[1]) {
        topic = cleanLabel(numbered[1]);
      } else if (/:\s*$/.test(line.text) || /^\s*\*/.test(line.text)) {
        section = cleanLabel(line.text.replace(/[:*]/g, ""));
        topic = null;
      }
      continue;
    }
    if (residual(line) === "" && topic) {
      for (const l of usable) {
        if (!refs.has(l.id))
          refs.set(l.id, {
            indexId: row.messageId,
            topic,
            category: cleanLabel(l.label) || section,
          });
      }
    } else {
      for (const l of usable) {
        if (!refs.has(l.id))
          refs.set(l.id, { indexId: row.messageId, topic: null, category: section });
      }
    }
  }
  return refs;
}

/** A name reduced to what makes it "the same file": no extension, copy marks or Arabic spelling variants. */
export function looseKey(name: string): string {
  let s = name
    .replace(/\.[A-Za-z0-9]{1,5}$/, "")
    .replace(/\s*\(\d{1,2}\)\s*$/, "")
    .replace(/^\s*(copy of|نسخة من)\s+/i, "")
    .replace(/[\s_-]*(copy|نسخة)\s*\d*\s*$/i, "");
  s = normalizeText(s)
    .replace(/[\u064B-\u0652\u0640]/g, "")
    .replace(/[أإآٱ]/g, "ا")
    .replace(/ى/g, "ي")
    .replace(/ة/g, "ه")
    .replace(/ؤ/g, "و")
    .replace(/ئ/g, "ي");
  return s.replace(/\s+/g, " ").trim();
}

const baseName = (fileName: string) => fileName.replace(/\.[A-Za-z0-9]{1,5}$/, "");

function firstCaptionLine(text: string): string {
  for (const l of text.split("\n")) {
    const c = cleanLabel(l);
    if (c && !RETURN_LABEL.test(c) && !c.startsWith("#")) return c;
  }
  return "";
}

// ---------- planner ----------

export interface PlanInput {
  /** Public username of the channel (e.g. "BahriMed"): needed to recognise internal links. */
  username: string;
  telegram: TgRow[];
  drive: DriveRow[];
  /** Admin decisions: drive_files.id -> telegram_messages.id of the same document. */
  matches?: Map<number, number>;
}

export function planLibrary(input: PlanInput): LibraryPlan {
  const linkRe = new RegExp(`^https?://t\\.me/${input.username}/(\\d+)(?:\\?.*)?$`, "i");
  const internalId = (url: string) => {
    const m = linkRe.exec(url);
    return m?.[1] ? Number(m[1]) : null;
  };

  const tg = new Map(input.telegram.map((r) => [r.messageId, r]));
  const indexRows = input.telegram.filter((r) => r.isIndex);
  const indexIds = new Set(indexRows.map((r) => r.messageId));
  const nodeKeyOf = (messageId: number) => `tg:${indexRows[0]?.chatId ?? 0}:${messageId}`;

  // 1. index tree
  const refsByIndex = new Map<number, Map<number, Ref>>();
  const childEdges = new Map<number, { id: number; label: string }[]>();
  const referenced = new Set<number>();
  for (const idx of indexRows) {
    refsByIndex.set(idx.messageId, readIndexRefs(idx, internalId));
    const kids: { id: number; label: string }[] = [];
    for (const line of linesOf(idx, internalId)) {
      for (const l of line.links) {
        if (RETURN_LABEL.test(l.label) || !indexIds.has(l.id) || l.id === idx.messageId) continue;
        kids.push({ id: l.id, label: cleanLabel(l.label) });
        referenced.add(l.id);
      }
    }
    childEdges.set(idx.messageId, kids);
  }

  const nodes: PlanNode[] = [];
  const nodeByMsg = new Map<number, PlanNode>();
  const visit = (
    msgId: number,
    parent: PlanNode | null,
    label: string | null,
    depth: number,
    order: number,
  ) => {
    if (nodeByMsg.has(msgId)) return;
    const row = tg.get(msgId);
    if (!row) return;
    const title = deriveTitle(row.text);
    const type: PlanNode["type"] =
      depth === 0 ? "root" : depth === 1 ? "semester" : depth === 2 ? "subject" : "topic";
    const node: PlanNode = {
      key: nodeKeyOf(msgId),
      type,
      name: (depth === 1 ? title : label || title) || `Index ${msgId}`,
      parentKey: parent?.key ?? null,
      sortOrder: order,
    };
    nodes.push(node);
    nodeByMsg.set(msgId, node);
    (childEdges.get(msgId) ?? []).forEach((k, i) => visit(k.id, node, k.label, depth + 1, i));
  };
  indexRows
    .filter((r) => !referenced.has(r.messageId))
    .forEach((r, i) => visit(r.messageId, null, null, 0, i));
  // indexes unreachable from a root (cycles / orphans) become roots so nothing is silently dropped
  indexRows.forEach((r, i) => visit(r.messageId, null, null, 0, 1000 + i));

  // 2. who points at which resource message
  const refOf = new Map<number, Ref>();
  for (const idx of indexRows)
    for (const [id, ref] of refsByIndex.get(idx.messageId) ?? [])
      if (!refOf.has(id)) refOf.set(id, ref);

  const nodesByName = new Map<string, PlanNode[]>();
  for (const n of nodes) {
    const k = normalizeText(n.name);
    nodesByName.set(k, [...(nodesByName.get(k) ?? []), n]);
  }
  const topicNodes = new Map<string, PlanNode>();
  const lookup = (key: string) => nodes.find((x) => x.key === key) ?? topicNodes.get(key);
  const ancestors = (n: PlanNode | undefined): PlanNode[] => {
    const out: PlanNode[] = [];
    for (let cur = n; cur; cur = cur.parentKey ? lookup(cur.parentKey) : undefined)
      out.unshift(cur);
    return out;
  };

  const topicNodeFor = (subject: PlanNode, topic: string): PlanNode => {
    const key = `${subject.key}:topic:${normalizeText(topic)}`;
    let t = topicNodes.get(key);
    if (!t) {
      t = {
        key,
        type: "topic",
        name: topic,
        parentKey: subject.key,
        sortOrder: 500 + topicNodes.size,
      };
      topicNodes.set(key, t);
    }
    return t;
  };

  // 3. Telegram resources
  const resources: PlanResource[] = [];
  const tgResources: { res: PlanResource; row: TgRow }[] = [];
  for (const row of input.telegram) {
    if (row.isIndex || !row.mediaType || row.mediaType === "photo" || row.mediaType === "other")
      continue;
    const ref = refOf.get(row.messageId);
    let node: PlanNode | undefined;
    let status: ClassificationStatus = "uncategorized";
    const tags = [...row.hashtags];
    if (row.returnIndexId !== null && nodeByMsg.has(row.returnIndexId)) {
      node = nodeByMsg.get(row.returnIndexId);
      status = "classified";
    } else if (ref && nodeByMsg.has(ref.indexId)) {
      node = nodeByMsg.get(ref.indexId);
      status = "classified";
    } else {
      const matches = row.hashtags
        .flatMap((h) => nodesByName.get(h) ?? [])
        .filter((n) => n.type !== "root" && n.type !== "semester");
      const unique = [...new Map(matches.map((n) => [n.key, n])).values()];
      if (unique.length === 1) {
        node = unique[0];
        status = "needs_review"; // hashtag-only evidence: suggest, don't assert
      }
    }
    if (node && ref?.topic) node = topicNodeFor(node, ref.topic);
    if (ref?.category) tags.push(`category:${normalizeText(ref.category)}`);
    tags.push(`kind:${row.mediaType}`);

    const displayName =
      (row.fileName ? baseName(row.fileName) : firstCaptionLine(row.text)) ||
      `Telegram #${row.messageId}`;
    const chain = ancestors(node);
    const res: PlanResource = {
      key: `tg:${row.chatId}:${row.messageId}`,
      displayName,
      searchText: normalizeText(
        [
          displayName,
          row.fileName ?? "",
          row.text.slice(0, 400),
          ...row.hashtags,
          ...chain.map((n) => n.name),
          ref?.category ?? "",
        ].join(" "),
      ),
      nodeKey: node?.key ?? null,
      status,
      tags: [...new Set(tags)],
      sources: [{ type: "telegram", recordId: row.dbId, url: row.permalink, preferred: true }],
      sourceDate: row.messageDate,
    };
    resources.push(res);
    tgResources.push({ res, row });
  }

  // 4. Drive files -> Telegram resources. Passes run from the surest evidence to the loosest, and a pair
  // is made only when it is 1:1 on both sides within a pass, so a wrong link is never preferred to none.
  interface TgFile {
    res: PlanResource;
    row: TgRow;
    name: string;
    size: number | null;
    /** Caption title, used when the file has no name worth matching. */
    title: boolean;
  }
  const tgFiles: TgFile[] = [];
  for (const t of tgResources) {
    const album = t.row.albumFiles;
    if (album && album.length > 1) {
      for (const f of album)
        if (f.fileName)
          tgFiles.push({ ...t, name: f.fileName, size: f.fileSizeBytes, title: false });
    } else if (t.row.fileName) {
      tgFiles.push({ ...t, name: t.row.fileName, size: t.row.fileSizeBytes, title: false });
    }
    const title = firstCaptionLine(t.row.text);
    if (title && !(album && album.length > 1))
      tgFiles.push({ ...t, name: title, size: t.row.fileSizeBytes, title: true });
  }

  const attach = (f: TgFile, d: DriveRow) => {
    f.res.sources.push({
      type: "google_drive",
      recordId: d.dbId,
      url: d.webViewLink,
      preferred: false,
    });
    f.res.searchText = normalizeText(`${f.res.searchText} ${d.name} ${d.folderPath ?? ""}`);
  };
  const doneTg = new Set<TgFile>();
  const doneDrive = new Set<number>();
  const tgBusy = (f: TgFile) =>
    doneTg.has(f) || (f.title && tgFiles.some((o) => o.res === f.res && !o.title && doneTg.has(o)));

  // 4.0 admin decisions always win
  const tgByDbId = new Map(tgResources.map((t) => [t.row.dbId, t]));
  for (const d of input.drive) {
    const chosen = tgByDbId.get(input.matches?.get(d.dbId) ?? -1);
    if (!chosen) continue;
    attach({ ...chosen, name: d.name, size: null, title: false }, d);
    doneDrive.add(d.dbId);
  }

  const pass = (
    tgKey: (f: TgFile) => string | null,
    driveKey: (d: DriveRow) => string | null,
    useTitles = false,
  ) => {
    const left = input.drive.filter((d) => !doneDrive.has(d.dbId));
    const tgGroups = new Map<string, TgFile[]>();
    for (const f of tgFiles) {
      if (f.title !== useTitles || tgBusy(f)) continue;
      const k = tgKey(f);
      if (k) tgGroups.set(k, [...(tgGroups.get(k) ?? []), f]);
    }
    const driveGroups = new Map<string, DriveRow[]>();
    for (const d of left) {
      const k = driveKey(d);
      if (k) driveGroups.set(k, [...(driveGroups.get(k) ?? []), d]);
    }
    for (const [k, ds] of driveGroups) {
      const ts = tgGroups.get(k);
      const d = ds[0];
      const f = ts?.[0];
      if (ds.length !== 1 || ts?.length !== 1 || !d || !f) continue;
      attach(f, d);
      doneTg.add(f);
      doneDrive.add(d.dbId);
    }
  };
  const sized = (n: string, size: number | null) =>
    size && size > 0 ? `${normalizeText(n)}|${size}` : null;
  pass(
    (f) => sized(f.name, f.size),
    (d) => sized(d.name, d.sizeBytes),
  ); // same name and same size
  pass(
    (f) => normalizeText(f.name),
    (d) => normalizeText(d.name),
  ); // same name
  pass(
    (f) => (f.size ? `${looseKey(f.name)}|${f.size}` : null),
    (d) => (d.sizeBytes ? `${looseKey(d.name)}|${d.sizeBytes}` : null),
  ); // same name apart from extension, copy marks, Arabic spelling variants; same size
  pass(
    (f) => looseKey(f.name),
    (d) => looseKey(d.name),
  );
  const ext = (n: string) => /\.([a-z0-9]{1,6})$/i.exec(n)?.[1]?.toLowerCase() ?? "";
  const sizeKey = (size: number | null, name: string) =>
    size && size > 0 ? `${size}:${ext(name)}` : null;
  pass(
    (f) => sizeKey(f.size, f.name),
    (d) => sizeKey(d.sizeBytes, d.name),
  ); // same bytes under another name
  pass(
    (f) => looseKey(f.name),
    (d) => looseKey(d.name),
    true,
  ); // the caption title is the file's name on Drive

  // Drive files with no 1:1 match but a very similar Telegram name are sent to review, not silently ignored.
  const words = (n: string) =>
    new Set(
      looseKey(n)
        .split(" ")
        .filter((w) => w.length >= 2),
    );
  const byWord = new Map<string, TgFile[]>();
  for (const f of tgFiles)
    if (!f.title) for (const w of words(f.name)) byWord.set(w, [...(byWord.get(w) ?? []), f]);
  const hasNear = (name: string) => {
    const mine = words(name);
    if (mine.size < 2) return false;
    const hits = new Map<TgFile, number>();
    for (const w of mine) for (const f of byWord.get(w) ?? []) hits.set(f, (hits.get(f) ?? 0) + 1);
    for (const [f, n] of hits) {
      const union = mine.size + words(f.name).size - n;
      if (union > 0 && n / union >= 0.6) return true;
    }
    return false;
  };

  const leftovers = input.drive
    .filter((d) => !doneDrive.has(d.dbId))
    .map((d) => {
      const k = looseKey(d.name);
      return {
        d,
        driveSource: {
          type: "google_drive",
          recordId: d.dbId,
          url: d.webViewLink,
          preferred: false,
        } as PlanResourceSource,
        candidates: tgFiles.filter((f) => !f.title && looseKey(f.name) === k),
        sameDrive: input.drive.filter((o) => looseKey(o.name) === k),
      };
    });

  for (const { d, candidates, sameDrive, driveSource } of leftovers) {
    // standalone Drive resource
    const folderLeaf = d.folderPath?.split("/").pop() ?? "";
    const named = (nodesByName.get(normalizeText(folderLeaf)) ?? []).filter(
      (n) => n.type === "subject" || n.type === "topic",
    );
    const ambiguous = candidates.length > 0 || sameDrive.length > 1 || hasNear(d.name);
    const node = named.length === 1 ? named[0] : undefined;
    const displayName = baseName(d.name);
    resources.push({
      key: `drive:${d.sourceId}:${d.driveFileId}`,
      displayName,
      searchText: normalizeText(
        [
          displayName,
          d.name,
          d.folderPath ?? "",
          ...(node ? ancestors(node).map((n) => n.name) : []),
        ].join(" "),
      ),
      nodeKey: node?.key ?? null,
      status: node || ambiguous ? "needs_review" : "uncategorized",
      tags: ambiguous ? ["possible-duplicate"] : [],
      sources: [driveSource],
      sourceDate: d.modifiedTime,
    });
  }

  return { nodes: [...nodes, ...topicNodes.values()], resources };
}
