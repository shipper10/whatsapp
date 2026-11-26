import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { mergeAlbums } from "../src/library/albums.js";
import { type DriveRow, planLibrary, type TgRow } from "../src/library/classify.js";
import { fromExport } from "../src/telegram/exportAdapter.js";
import { parseMessage } from "../src/telegram/parse.js";

const fixture = JSON.parse(readFileSync("test/fixtures/channel-full.json", "utf8"));
const ctx = { chatId: 3448452098n, username: "BahriMed" };

function rows(): TgRow[] {
  const out: TgRow[] = [];
  for (const m of fixture.messages) {
    const raw = fromExport(m);
    if (!raw) continue;
    const r = parseMessage(raw, ctx);
    out.push({
      dbId: r.messageId,
      chatId: r.chatId,
      messageId: r.messageId,
      messageDate: r.messageDate,
      text: r.textOrCaption,
      entities: r.entities,
      hashtags: r.hashtags,
      mediaType: r.mediaType,
      fileName: r.fileName,
      fileSizeBytes: r.fileSizeBytes,
      permalink: r.permalink,
      isIndex: r.isIndex,
      returnIndexId: r.returnIndexId,
    });
  }
  return out;
}

describe("planLibrary on the real channel", () => {
  const plan = planLibrary({ username: "BahriMed", telegram: rows(), drive: [] });
  const node = (name: string) => plan.nodes.find((n) => n.name === name);

  it("builds root > semester > subject from the index messages", () => {
    const root = plan.nodes.find((n) => n.type === "root");
    expect(root?.name).toMatch(/Batch 13/);
    const sem1 = plan.nodes.find((n) => n.type === "semester" && /1st Semester/.test(n.name));
    expect(sem1?.name).toMatch(/First Year/);
    expect(sem1?.parentKey).toBe(root?.key);
    const chem = node("Chemistry");
    expect(chem?.type).toBe("subject");
    expect(chem?.parentKey).toBe(sem1?.key);
    expect(node("Biomolecules")?.parentKey).toMatch(/^tg:/);
  });

  it("keeps node keys unique and parents resolvable", () => {
    const keys = plan.nodes.map((n) => n.key);
    expect(new Set(keys).size).toBe(keys.length);
    for (const n of plan.nodes) if (n.parentKey) expect(keys).toContain(n.parentKey);
  });

  it("classifies the large majority of files via index links", () => {
    const files = plan.resources;
    const classified = files.filter((r) => r.status === "classified").length;
    expect(files.length).toBeGreaterThan(300);
    expect(classified / files.length).toBeGreaterThan(0.9);
  });

  it("attaches a chemistry sheet to the Chemistry subject with category tags", () => {
    const r = plan.resources.find((x) => x.displayName.includes("Chemical Composition"));
    expect(r?.status).toBe("classified");
    expect(r?.nodeKey).toBe(node("Chemistry")?.key);
    expect(r?.searchText).toContain("chemistry");
    expect(r?.sources[0]).toMatchObject({ type: "telegram", preferred: true });
  });

  it("is deterministic", () => {
    expect(planLibrary({ username: "BahriMed", telegram: rows(), drive: [] })).toEqual(plan);
  });

  it("never assigns a random subject: unresolved items are uncategorized or needs_review", () => {
    for (const r of plan.resources) {
      if (r.status === "classified") expect(r.nodeKey).not.toBeNull();
      if (r.status === "uncategorized") expect(r.nodeKey).toBeNull();
    }
  });
});

describe("Drive matching", () => {
  const tg = rows();
  const sheet = tg.find((r) => r.fileName?.includes("Chemical Composition"));
  if (!sheet?.fileName) throw new Error("fixture changed");
  const d = (over: Partial<DriveRow>): DriveRow => ({
    dbId: 1,
    sourceId: 1,
    driveFileId: "d1",
    name: sheet.fileName ?? "",
    sizeBytes: sheet.fileSizeBytes,
    modifiedTime: null,
    folderPath: "Chemistry",
    webViewLink: "https://drive.google.com/file/d/d1/view",
    ...over,
  });

  it("merges a Drive file into the Telegram resource on a unique name+size match", () => {
    const plan = planLibrary({ username: "BahriMed", telegram: tg, drive: [d({})] });
    const r = plan.resources.find((x) => x.key === `tg:3448452098:${sheet.messageId}`);
    expect(r?.sources.map((s) => s.type)).toEqual(["telegram", "google_drive"]);
    expect(plan.resources.some((x) => x.key.startsWith("drive:"))).toBe(false);
  });

  it("merges on the same name even when the size differs (a re-saved copy)", () => {
    const plan = planLibrary({ username: "BahriMed", telegram: tg, drive: [d({ sizeBytes: 1 })] });
    const r = plan.resources.find((x) => x.key === `tg:3448452098:${sheet.messageId}`);
    expect(r?.sources.map((s) => s.type)).toEqual(["telegram", "google_drive"]);
  });

  it("keeps same-named Drive files in different folders as separate resources", () => {
    const plan = planLibrary({
      username: "BahriMed",
      telegram: tg,
      drive: [d({}), d({ dbId: 2, driveFileId: "d2", folderPath: "Other" })],
    });
    expect(plan.resources.filter((x) => x.key.startsWith("drive:"))).toHaveLength(2);
  });

  it("uncategorized when nothing matches", () => {
    const plan = planLibrary({
      username: "BahriMed",
      telegram: [],
      drive: [d({ name: "zzz.pdf", folderPath: "Unknown" })],
    });
    expect(plan.resources[0]).toMatchObject({ status: "uncategorized", nodeKey: null });
  });
});

describe("Drive matching: looser evidence", () => {
  const row = (id: number, o: Partial<TgRow> = {}): TgRow => ({
    dbId: id,
    chatId: 1n,
    messageId: id,
    messageDate: new Date(2026, 0, id),
    text: "",
    entities: [],
    hashtags: [],
    mediaType: "document",
    fileName: null,
    fileSizeBytes: null,
    permalink: null,
    isIndex: false,
    returnIndexId: null,
    ...o,
  });
  const dr = (id: number, name: string, size: number | null = null): DriveRow => ({
    dbId: id,
    sourceId: 1,
    driveFileId: `d${id}`,
    name,
    sizeBytes: size,
    modifiedTime: null,
    folderPath: null,
    webViewLink: `https://drive.google.com/file/d/d${id}/view`,
  });
  const plan = (telegram: TgRow[], drive: DriveRow[]) =>
    planLibrary({ username: "X", telegram, drive });
  const drives = (p: ReturnType<typeof plan>, key: string) =>
    p.resources.find((r) => r.key === key)?.sources.filter((s) => s.type === "google_drive") ?? [];

  it("ignores extension, copy marks and Arabic spelling variants", () => {
    const p = plan(
      [
        row(1, { fileName: "Lecture_1.pdf" }),
        row(2, { fileName: "محاضرة الغدة الدرقية.pdf" }),
        row(3, { fileName: "Cardio.pdf" }),
      ],
      [dr(1, "Lecture 1 (1).PDF"), dr(2, "محاضره الغده الدرقيه"), dr(3, "Cardio - Copy.pdf")],
    );
    for (const id of [1, 2, 3]) expect(drives(p, `tg:1:${id}`)).toHaveLength(1);
    expect(p.resources.some((r) => r.key.startsWith("drive:"))).toBe(false);
  });

  it("matches every file of an album, not only the first", () => {
    const first = row(10, {
      fileName: "a.pdf",
      groupedId: "g",
      text: "Anatomy notes",
    });
    const second = row(11, { fileName: "b.pdf", groupedId: "g" });
    const merged = mergeAlbums([first, second]);
    const p = plan(merged, [dr(1, "a.pdf"), dr(2, "b.pdf")]);
    expect(drives(p, "tg:1:10")).toHaveLength(2);
    expect(p.resources.some((r) => r.key.startsWith("drive:"))).toBe(false);
  });

  it("uses the caption title when the Telegram file has no useful name", () => {
    const p = plan(
      [row(5, { fileName: "audio_2026.mp3", text: "Renal Physiology Lecture 3\n#renal" })],
      [dr(1, "Renal Physiology Lecture 3.mp3")],
    );
    expect(drives(p, "tg:1:5")).toHaveLength(1);
  });

  it("never guesses between two equally good candidates", () => {
    const p = plan(
      [row(1, { fileName: "x.pdf" }), row(2, { fileName: "x.pdf" })],
      [dr(1, "x.pdf")],
    );
    expect(drives(p, "tg:1:1")).toHaveLength(0);
    expect(drives(p, "tg:1:2")).toHaveLength(0);
    expect(p.resources.find((r) => r.key.startsWith("drive:"))?.tags).toContain(
      "possible-duplicate",
    );
  });

  it("uses the size to choose between duplicates", () => {
    const p = plan(
      [
        row(1, { fileName: "x.pdf", fileSizeBytes: 100 }),
        row(2, { fileName: "x.pdf", fileSizeBytes: 200 }),
      ],
      [dr(1, "x.pdf", 200)],
    );
    expect(drives(p, "tg:1:2")).toHaveLength(1);
    expect(drives(p, "tg:1:1")).toHaveLength(0);
  });
});
