import { createHash } from "node:crypto";
import { appendFile, mkdir, mkdtemp, open, opendir, readFile, readdir, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { zstdCompressSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fc from "fast-check";
import { appendCompactionFixture, writeReplayFixture } from "../tests/replay-fixture";
import { resolveDshHome } from "./dsh-home";
import { materializeDshImage } from "./image-attachments";
import { buildSessionReplay } from "./session-replay";

vi.mock("./image-attachments", { spy: true });
vi.mock("node:fs/promises", { spy: true });

let home: string;
const target = { sessionId: "synthetic-session", cwd: "/synthetic/workspace" };
beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "dsh-replay-"));
  vi.stubEnv(process.platform === "win32" ? "USERPROFILE" : "HOME", home);
});
afterEach(async () => {
  vi.restoreAllMocks();
  vi.mocked(materializeDshImage).mockRestore();
  vi.mocked(open).mockClear();
  vi.mocked(opendir).mockRestore();
  vi.unstubAllEnvs();
  await rm(home, { recursive: true, force: true });
});

const result = () => buildSessionReplay(target, { DSH_HOME: home });
const replay = async () => (await result()).frames;

const imageBytes = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jX1cAAAAASUVORK5CYII=", "base64",
);
const imageHash = createHash("sha256").update(imageBytes).digest("hex");
const imageBlock = (hash = imageHash) => ({
  type: "image",
  attachment: { attachmentId: `sha256:${hash}`, mediaType: "image/png", width: 640, height: 480 },
});

async function writeImageAttachment(bytes = imageBytes): Promise<string> {
  const hash = createHash("sha256").update(bytes).digest("hex");
  const directory = join(home, "attachments", "v1", "objects", hash.slice(0, 2));
  await mkdir(directory, { recursive: true });
  const path = join(directory, hash);
  await writeFile(path, bytes);
  return path;
}

async function addUserImages(...images: ReturnType<typeof imageBlock>[]): Promise<void> {
  await writeReplayFixture(home, undefined, undefined, (rows) => {
    rows[2].data.content.push(...images);
  });
}

function imagePaths(updates: Record<string, any>[]): string[] {
  return updates.flatMap((update) => {
    if (update.sessionUpdate !== "agent_message_chunk") return [];
    const match = /!\[Image\]\((file:\/\/\/[^)]+)\)/.exec(update.content.text);
    return match ? [fileURLToPath(match[1])] : [];
  });
}

// Independent published event catalog, not derived from the reader's allowlist.
// Provenance and the upstream MIT license live beside this fixture.
const catalog: { eventTypes: string[] } = JSON.parse(readFileSync(
  new URL("../tests/fixtures/dsh-v4-event-types.json", import.meta.url), "utf8",
));
const transcriptTypes = ["assistant/message", "tool/call", "tool/result", "user/message"];
const nonTranscriptTypes = catalog.eventTypes.filter((type) => !transcriptTypes.includes(type));

describe("DSH v4 transcript replay", () => {
  it("distinguishes a legitimately empty transcript from a missing log", async () => {
    expect(await result()).toEqual({ frames: [], failure: "missing" });
    await writeReplayFixture(home, undefined, undefined, (rows) => { rows.splice(1); });
    expect(await result()).toEqual({ frames: [] });
  });

  it("matches cwd despite a trailing slash on a saved workspace that no longer exists", async () => {
    await writeReplayFixture(home);
    const original = await result();
    expect(original.frames).toHaveLength(6);
    await writeReplayFixture(home, target.sessionId, target.cwd + "/");
    expect(await result()).toEqual(original);
  });

  it("matches cwd aliases through realpath and still rejects another workspace", async () => {
    const cwd = join(home, "workspace");
    const alias = join(home, "workspace-alias");
    await mkdir(cwd);
    await symlink(cwd, alias, "junction");
    await writeReplayFixture(home, target.sessionId, cwd);
    const actual = await buildSessionReplay({ ...target, cwd }, { DSH_HOME: home });
    expect(actual.frames).toHaveLength(6);
    expect(await buildSessionReplay({ ...target, cwd: alias }, { DSH_HOME: home })).toEqual(actual);
    expect(await buildSessionReplay({ ...target, cwd: home }, { DSH_HOME: home }))
      .toEqual({ frames: [], failure: "missing" });
  });

  it.each(["newer generation", "corrupt log"])(
    "matches the project in either traversal order despite a same-ID %s",
    async (scenario) => {
      const path = await writeReplayFixture(home);
      const expected = await result();
      expect(expected.frames).toHaveLength(6);
      const root = join(home, "sessions");
      await rename(join(root, "synthetic-project"), join(root, "matching-project"));
      await writeReplayFixture(home, target.sessionId, "/other/workspace");
      if (scenario === "newer generation") {
        await writeFile(join(dirname(path), "session.v5.jsonl.zstd"), "new format");
      } else {
        await writeFile(path, "unreadable same-ID log");
      }
      const entries = await readdir(root, { withFileTypes: true });
      for (const names of [["synthetic-project", "matching-project"], ["matching-project", "synthetic-project"]]) {
        vi.mocked(opendir).mockImplementationOnce(async () => ({
          async *[Symbol.asyncIterator]() {
            for (const name of names) yield entries.find((entry) => entry.name === name)!;
          },
        }) as Awaited<ReturnType<typeof opendir>>);
        expect(await result()).toEqual(expected);
      }
    },
  );

  it.each(["missing", "corrupt", "unsupported", "limit", "unavailable"] as const)(
    "returns only frames and a safe classified reason for %s",
    async (reason) => {
      if (reason !== "missing") {
        const path = await writeReplayFixture(home, undefined, undefined, (rows) => {
          if (reason === "unsupported") rows[7].type = "private-future-event";
        });
        if (reason === "corrupt") await writeFile(path, "private transcript /private/path api_key=private-key");
        if (reason === "limit") {
          const handle = await open(path, "r+");
          try { await handle.truncate(16 * 1024 * 1024 + 1); }
          finally { await handle.close(); }
        }
        if (reason === "unavailable") {
          await rm(path);
          await import("node:fs/promises").then(({ mkdir }) => mkdir(path));
        }
      }
      expect(await result()).toEqual({ frames: [], failure: reason });
    },
  );

  it("replays all flush frames in order with separate thought and answer identities", async () => {
    await writeReplayFixture(home);
    const frames = await replay();
    const updates = frames.map((frame) => (frame as any).params.update);
    expect(updates.map((update) => update.sessionUpdate)).toEqual([
      "user_message_chunk", "agent_thought_chunk", "agent_message_chunk",
      "tool_call", "tool_call_update", "agent_message_chunk",
    ]);
    expect(updates[0].content.text).toBe("Read the synthetic note.");
    expect(updates[1].messageId).not.toBe(updates[2].messageId);
    expect(updates[3]).toMatchObject({ toolCallId: "tool-1", rawInput: { path: "note.txt" } });
    expect(updates[4]).toMatchObject({ toolCallId: "tool-1", status: "completed", rawOutput: { content: [{ content: { text: "Synthetic note: violet-4817." } }] } });
    expect(updates[5].content.text).toBe("The note says violet-4817.");
    expect(await result()).toEqual({ frames });
  });

  it("keeps transcript replay when ACP records model and reasoning selections", async () => {
    await writeReplayFixture(home);
    const expected = await result();
    await writeReplayFixture(home, undefined, undefined, (rows) => {
      const selection = (reasoningEffort?: string) => ({
        type: "model/selection", time: 0,
        data: { provider: "deepseek-official", model: "deepseek-flash",
          ...(reasoningEffort === undefined ? {} : { reasoningEffort }) },
      });
      rows.splice(1, 0, selection(), selection("off"));
      rows.push(selection("high"));
      rows.slice(1).forEach((row, index) => { row.seq = index; });
    });
    expect(await result()).toEqual(expected);
    expect(expected.frames).toHaveLength(6);
    expect(expected.failure).toBeUndefined();
  });

  it("covers the published DSH 0.2.2-rc.2 catalog of 63 distinct v4 events", () => {
    expect(new Set(catalog.eventTypes).size).toBe(63);
    expect(catalog.eventTypes.filter((type) => transcriptTypes.includes(type)).sort()).toEqual(transcriptTypes);
    expect(nonTranscriptTypes).toHaveLength(59);
  });

  it.each(nonTranscriptTypes)("preserves complete text/tool history around %s metadata", async (type) => {
    await writeReplayFixture(home);
    const expected = await result();
    const path = await writeReplayFixture(home, undefined, undefined, (rows) => {
      rows.splice(3, 0, { type, time: 0, data: {} });
      rows.slice(1).forEach((row, seq) => { row.seq = seq; });
    });
    const before = await readFile(path);
    expect(expected.frames).toHaveLength(6);
    expect(await result()).toEqual(expected);
    expect(await readFile(path)).toEqual(before);
  });

  it.each([
    { shape: "object", data: { note: "Synthetic extension state." } },
    { shape: "array", data: [1, "synthetic"] },
    { shape: "null", data: null },
    { shape: "string", data: "Synthetic extension state." },
    { shape: "number", data: 42 },
    { shape: "boolean", data: false },
  ])("honours ignorable extension records with $shape data", async ({ data }) => {
    await writeReplayFixture(home);
    const expected = await result();
    await writeReplayFixture(home, undefined, undefined, (rows) => {
      rows.splice(3, 0, { type: "plugin:synthetic/metadata", time: 0, data, ignorable: true });
      rows.slice(1).forEach((row, seq) => { row.seq = seq; });
    });
    expect(await result()).toEqual(expected);
  });

  it.each([undefined, false, "true", 1])("refuses unknown required events with ignorable=%s", async (ignorable) => {
    await writeReplayFixture(home, undefined, undefined, (rows) => {
      rows[7] = { ...rows[7], type: "future/required", ignorable };
    });
    expect(await result()).toEqual({ frames: [], failure: "unsupported" });
  });

  it.each([
    { surfaceOp: "append" },
    { surfaceOp: { op: "replace", startSeq: 0, endSeq: 1 } },
    { sourceEventSeqs: [0] },
  ])("refuses surface metadata on ignorable unknown records: %j", async (surface) => {
    await writeReplayFixture(home, undefined, undefined, (rows) => {
      rows[7] = { ...rows[7], type: "plugin:synthetic/metadata", ignorable: true, ...surface };
    });
    expect(await result()).toEqual({ frames: [], failure: "unsupported" });
  });

  it("keeps known transcript events even when marked ignorable", async () => {
    await writeReplayFixture(home);
    const expected = await result();
    await writeReplayFixture(home, undefined, undefined, (rows) => {
      rows.slice(1).forEach((row) => { row.ignorable = true; });
    });
    expect(await result()).toEqual(expected);
  });

  it.each(["missing-data", "sequence-gap", "invalid-time"])("validates ignorable record envelopes: %s", async (mode) => {
    await writeReplayFixture(home, undefined, undefined, (rows) => {
      rows[7] = { type: "plugin:synthetic/metadata", seq: rows[7].seq, time: 0, data: null, ignorable: true };
      if (mode === "missing-data") delete rows[7].data;
      if (mode === "sequence-gap") rows[7].seq = 100;
      if (mode === "invalid-time") rows[7].time = "invalid";
    });
    expect(await result()).toEqual({ frames: [], failure: "corrupt" });
  });

  it("continues to reject malformed known metadata", async () => {
    await writeReplayFixture(home, undefined, undefined, (rows) => {
      rows[7] = { ...rows[7], type: "todo/write", data: null };
    });
    expect(await result()).toEqual({ frames: [], failure: "corrupt" });
  });

  it("keeps tool failures and complete output, including its tail", async () => {
    await writeReplayFixture(home, undefined, undefined, (rows) => {
      rows[5].data.message.isError = true;
      rows[5].data.message.content[0].text = "x".repeat(20_000) + "tail-marker";
    });
    const frames = await replay();
    expect((frames[4] as any).params.update).toMatchObject({
      status: "failed", rawOutput: { content: [{ content: { text: "x".repeat(20_000) + "tail-marker" } }] },
    });
  });

  it("preserves original history through pruning and repeated compaction without modifying the log", async () => {
    await writeReplayFixture(home);
    const original = await replay();
    const path = await writeReplayFixture(home, undefined, undefined, (rows) => {
      appendCompactionFixture(rows);
      const seq = rows.length - 1;
      rows.push({ type: "user/message", seq, time: 0, surfaceOp: "append", data: {
        id: "after-compact", source: { kind: "user" }, content: [{ type: "text", text: "Continue after compaction." }],
      } });
      rows.push({ type: "assistant/message", seq: seq + 1, time: 0, surfaceOp: "append", data: { message: {
        id: "answer-after-compact", content: [{ type: "text", text: "Resumed answer." }],
      } } });
      const add = (type: string, data: unknown, surfaceOp?: unknown) => rows.push({
        type, seq: rows.length - 1, time: 0, data, ...(surfaceOp ? { surfaceOp } : {}),
      });
      // The second compaction replaces the previous checkpoint and the new turn.
      const range = { start: 11, end: seq + 1 };
      add("compaction/start", { compactionId: "compact-2", turn: 2 });
      add("compaction/summary", { compactionId: "compact-2", shadowedRange: range, shadowedSeqs: [11, seq, seq + 1] });
      add("user/message", { id: "checkpoint-2", source: { kind: "compact-checkpoint", compactionId: "compact-2" },
        content: [{ type: "text", text: "INTERNAL-SECOND-CHECKPOINT" }],
      }, { op: "replace", startSeq: range.start, endSeq: range.end });
      add("compaction/end", { compactionId: "compact-2", turn: 2 });
    });
    const before = await readFile(path);
    const frames = await replay();
    expect(frames.slice(0, original.length)).toEqual(original);
    expect(frames.slice(original.length).map((frame) => (frame as any).params.update.content.text))
      .toEqual(["Continue after compaction.", "Resumed answer."]);
    expect(await result()).toEqual({ frames });
    expect(await readFile(path)).toEqual(before);
  });

  it.each(["compaction/prune", "compaction/summary"])(
    "preserves history when ignorable events follow %s", async (type) => {
      await writeReplayFixture(home);
      const original = await result();
      expect(original.frames).toHaveLength(6);
      await writeReplayFixture(home, undefined, undefined, (rows) => {
        appendCompactionFixture(rows);
        const marker = rows.findIndex((row) => row.type === type);
        rows.splice(marker + 1, 0,
          { type: "session/title", data: { title: "Renamed during compaction" } },
          { type: "llm/retry", data: {} },
          { type: "plugin:synthetic/metadata", ignorable: true, data: null },
          { type: "hook/invoked", data: {} },
        );
        rows.slice(1).forEach((row, seq) => { row.seq = seq; row.time = 0; });
      });
      expect(await result()).toEqual(original);
    },
  );

  it("replays the original transcript through randomized gaps in both compaction rewrites", async () => {
    await writeReplayFixture(home);
    const original = await result();
    expect(original.frames).toHaveLength(6);
    const auxiliaryTypes = nonTranscriptTypes.filter(type =>
      type !== "compaction/prune" && type !== "compaction/summary");
    const noise = fc.oneof(
      fc.constantFrom(...auxiliaryTypes).map(type => ({ type, data: {} })),
      fc.tuple(fc.nat(), fc.jsonValue()).map(([id, data]) =>
        ({ type: "property:extension/" + id, ignorable: true, data })),
    );
    const gap = fc.array(noise, { maxLength: 32 });
    await fc.assert(fc.asyncProperty(gap, gap, async (pruneGap, summaryGap) => {
      await writeReplayFixture(home, undefined, undefined, rows => {
        appendCompactionFixture(rows);
        for (const [type, events] of [["compaction/prune", pruneGap], ["compaction/summary", summaryGap]] as const) {
          const marker = rows.findIndex(row => row.type === type);
          rows.splice(marker + 1, 0, ...events.map(event => ({ ...event, time: 0 })));
        }
        const sequences = new Map<number, number>();
        for (const [seq, row] of rows.slice(1).entries()) {
          if (typeof row.seq === "number") sequences.set(row.seq, seq);
          row.seq = seq;
        }
        const summary = rows.find(row => row.type === "compaction/summary")!;
        summary.data.shadowedSeqs = summary.data.shadowedSeqs.map((seq: number) => sequences.get(seq));
      });
      expect(await result()).toEqual(original);
    }), { numRuns: 200 });
  });

  it("preserves history when repeated prefix compaction has decreasing endpoint sequences", async () => {
    const appendSecondTurn = (rows: Record<string, any>[]) => {
      const add = (type: string, data: unknown, surfaceOp?: unknown) => rows.push({
        type, seq: rows.length - 1, time: 0, data, ...(surfaceOp ? { surfaceOp } : {}),
      });
      add("turn/start", { turn: 1 });
      add("user/message", { id: "retained-user", source: { kind: "user" },
        content: [{ type: "text", text: "Keep the second turn." }],
      }, "append");
      add("assistant/message", { turn: 1, step: 0, message: {
        id: "retained-answer", content: [{ type: "text", text: "Retained second answer." }],
      } }, "append");
      add("turn/end", { turn: 1, reason: "completed" });
    };
    await writeReplayFixture(home, undefined, undefined, appendSecondTurn);
    const original = await result();
    expect(original.failure).toBeUndefined();
    expect(original.frames).toHaveLength(8);
    const path = await writeReplayFixture(home, undefined, undefined, (rows) => {
      appendSecondTurn(rows);
      const retainedEnd = rows.find((row) => row.data?.message?.id === "retained-answer")!.seq;
      appendCompactionFixture(rows);
      const checkpoint = rows.find((row) => row.data?.source?.kind === "compact-checkpoint")!;
      // The newer checkpoint sits before the older, retained second turn.
      const range = { start: checkpoint.seq, end: retainedEnd };
      expect(range.start).toBeGreaterThan(range.end);
      const add = (type: string, data: unknown, surfaceOp?: unknown) => rows.push({
        type, seq: rows.length - 1, time: 0, data, ...(surfaceOp ? { surfaceOp } : {}),
      });
      add("compaction/start", { compactionId: "prefix-2", turn: 1 });
      add("compaction/summary", { compactionId: "prefix-2", shadowedRange: range });
      add("user/message", { id: "prefix-checkpoint-2",
        source: { kind: "compact-checkpoint", compactionId: "prefix-2" },
        content: [{ type: "text", text: "INTERNAL-PREFIX-CHECKPOINT" }],
      }, { op: "replace", startSeq: range.start, endSeq: range.end });
      add("compaction/end", { compactionId: "prefix-2", turn: 1 });
    });
    const before = await readFile(path);
    expect(await result()).toEqual(original);
    expect(await readFile(path)).toEqual(before);
  });

  it.each(["start", "summary", "end"])("keeps original history when a compaction stops after %s", async (phase) => {
    await writeReplayFixture(home);
    const original = await replay();
    await writeReplayFixture(home, undefined, undefined, (rows) => {
      appendCompactionFixture(rows);
      const end = rows.findIndex((row) => row.type === "compaction/" + phase);
      rows.splice(end + 1);
    });
    expect(await result()).toEqual({ frames: original });
  });

  it.each(["range", "id", "source", "kind", "operation", "forward-range", "negative-range", "forward-start", "negative-end", "prune-range", "prune-target", "intervening-event"])(
    "rejects an unrecognised compaction rewrite: %s", async (mode) => {
      await writeReplayFixture(home, undefined, undefined, (rows) => {
        appendCompactionFixture(rows);
        const checkpoint = rows.find((row) => row.data?.source?.kind === "compact-checkpoint")!;
        const prune = rows.find((row) => row.type === "compaction/prune")!;
        if (mode === "range") checkpoint.surfaceOp.endSeq = 4;
        if (mode === "id") checkpoint.data.source.compactionId = "other";
        if (mode === "source") checkpoint.data.source.kind = "user";
        if (mode === "kind") checkpoint.type = "assistant/message";
        if (mode === "operation") checkpoint.surfaceOp.op = "delete";
        if (mode === "forward-range") checkpoint.surfaceOp.endSeq = checkpoint.seq;
        if (mode === "negative-range") checkpoint.surfaceOp.startSeq = -1;
        const summary = rows.find((row) => row.type === "compaction/summary")!;
        if (mode === "forward-start") summary.data.shadowedRange.start = checkpoint.surfaceOp.startSeq = checkpoint.seq;
        if (mode === "negative-end") summary.data.shadowedRange.end = checkpoint.surfaceOp.endSeq = -1;
        if (mode === "prune-range") prune.data.shadowedRange.start = 3;
        if (mode === "prune-target") prune.data.shadowedSeqs = [3];
        if (mode === "intervening-event") {
          rows.splice(rows.indexOf(checkpoint), 0, {
            type: "assistant/message", surfaceOp: "append", data: { message: {
              id: "intervening-answer", content: [{ type: "text", text: "A new semantic event." }],
            } },
          });
          rows.slice(1).forEach((row, seq) => { row.seq = seq; row.time = 0; });
        }
      });
      expect((await result()).failure).toBe("unsupported");
    },
  );

  it.each([3, 5])("skips an unsupported header version %s", async (version) => {
    await writeReplayFixture(home, undefined, undefined, (rows) => { rows[0].version = version; });
    expect(await replay()).toEqual([]);
  });

  it("does not fall back to a stale v4 file after migration", async () => {
    const path = await writeReplayFixture(home);
    await writeFile(join(dirname(path), "session.v5.jsonl.zstd"), "new format");
    expect(await replay()).toEqual([]);
  });

  it("skips missing files, other filenames and mismatched session headers", async () => {
    expect(await replay()).toEqual([]);
    const path = await writeReplayFixture(home, undefined, "/other/workspace");
    expect(await replay()).toEqual([]);
    await rename(path, join(dirname(path), "session.v3.jsonl.zstd"));
    expect(await replay()).toEqual([]);
  });

  it.each(["unknown-event", "malformed-shape", "replacement", "sequence-gap", "unknown-block"])("discards the whole replay for %s", async (mode) => {
    await writeReplayFixture(home, undefined, undefined, (rows) => {
      if (mode === "unknown-event") rows[7].type = "future/event";
      if (mode === "malformed-shape") rows[6].data.message.content = null;
      if (mode === "replacement") rows[6].surfaceOp = { op: "replace", startSeq: 0, endSeq: 1 };
      if (mode === "sequence-gap") rows[7].seq = 100;
      if (mode === "unknown-block") rows[6].data.message.content[0].type = "future-block";
    });
    expect(await replay()).toEqual([]);
  });

  it.each(["truncated", "garbage", "invalid-json"])("does not replay a valid prefix followed by %s", async (mode) => {
    const path = await writeReplayFixture(home);
    if (mode === "truncated") {
      const bytes = await readFile(path);
      await writeFile(path, bytes.subarray(0, bytes.length - 1));
    } else {
      await appendFile(path, mode === "garbage" ? Buffer.from("garbage") : zstdCompressSync(Buffer.from("not json\n")));
    }
    expect(await replay()).toEqual([]);
  });

  it("rejects large files before reading and bounds decompressed output", async () => {
    const path = await writeReplayFixture(home);
    const handle = await open(path, "r+");
    await handle.truncate(16 * 1024 * 1024 + 1);
    await handle.close();
    expect(await result()).toEqual({ frames: [], failure: "limit" });
    await writeFile(path, zstdCompressSync(Buffer.alloc(64 * 1024 * 1024 + 1, 65)));
    expect(await result()).toEqual({ frames: [], failure: "limit" });
  });

  it("fails closed when its replay deadline has expired", async () => {
    await writeReplayFixture(home);
    vi.spyOn(AbortSignal, "timeout").mockReturnValue(AbortSignal.abort());
    expect(await result()).toEqual({ frames: [], failure: "limit" });
  });

  it("bounds transcript event counts", async () => {
    const path = await writeReplayFixture(home);
    const rows = [JSON.stringify({ type: "session", version: 4, id: target.sessionId, cwd: target.cwd })];
    while (rows.length < 50_001) rows.push(JSON.stringify({ type: "turn/end", seq: rows.length - 1, time: 0, data: {} }));
    await writeFile(path, zstdCompressSync(Buffer.from(rows.join("\n") + "\n")));
    expect(await result()).toEqual({ frames: [], failure: "limit" });
  });

  it("does not use a session id as an arbitrary filesystem path", async () => {
    await writeReplayFixture(home);
    expect(await buildSessionReplay({ ...target, sessionId: "../synthetic-session" }, { DSH_HOME: home })).toEqual({ frames: [], failure: "unsupported" });
  });

  it("replays user and tool image attachments as standalone markdown images", async () => {
    await writeImageAttachment();
    await writeReplayFixture(home, undefined, undefined, (rows) => {
      rows[2].data.content.push(imageBlock());
      rows[5].data.message.content.push(imageBlock());
    });
    const updates = (await replay()).map((frame) => (frame as any).params.update);
    expect(updates[0]).toMatchObject({
      sessionUpdate: "user_message_chunk",
      content: { type: "text", text: "Read the synthetic note." },
    });
    const toolUpdate = updates.find((update) => update.sessionUpdate === "tool_call_update");
    expect(toolUpdate.rawOutput.content).toEqual([
      { type: "content", content: { type: "text", text: "Synthetic note: violet-4817." } },
      { type: "content", content: { type: "text", text: "[image]" } },
    ]);
    const paths = imagePaths(updates);
    expect(paths).toHaveLength(2);
    for (const path of paths) expect(await readFile(path)).toEqual(imageBytes);
  });

  it.each(["no images", "same image", "different images", "preview removed", "warm cache"] as const)(
    "reuses only verified same-replay previews with identical frames: %s",
    async (scenario) => {
      const secondBytes = Buffer.concat([imageBytes, Buffer.from([1])]);
      const sources = new Set([
        await realpath(await writeImageAttachment()),
        await realpath(await writeImageAttachment(secondBytes)),
      ]);
      const secondHash = createHash("sha256").update(secondBytes).digest("hex");
      const cache = join(home, ".paseo-dsh-image-cache");
      const materialize = vi.mocked(materializeDshImage);
      const actual = (await vi.importActual<typeof import("./image-attachments")>("./image-attachments")).materializeDshImage;
      await addUserImages(...(scenario === "no images" ? []
        : [imageBlock(), imageBlock(scenario === "different images" ? secondHash : imageHash)]));

      const run = async (reuse: boolean) => {
        await rm(cache, { recursive: true, force: true });
        if (scenario === "warm cache") await actual({ hash: imageHash, mediaType: "image/png" }, home);
        vi.mocked(open).mockClear();
        let previews = 0;
        materialize.mockImplementation(async (attachment, root, signal, pinned, directories) => {
          if (!reuse && directories) directories.previews = undefined;
          const path = await actual(attachment, root, signal, pinned, directories);
          if (++previews === 1 && path && scenario === "preview removed") await rm(path);
          return path;
        });
        const outcome = await result();
        expect(outcome.failure).toBeUndefined();
        const sourceReads = vi.mocked(open).mock.calls.filter(([path]) =>
          typeof path === "string" && sources.has(path)).length;
        const paths = imagePaths(outcome.frames.map((frame) => (frame as any).params.update));
        return { frames: outcome.frames, sourceReads, previews: await Promise.all(paths.map((path) => readFile(path))) };
      };
      const baseline = await run(false);
      const reused = await run(true);
      const expectedImages = scenario === "no images" ? [] : [imageBytes, scenario === "different images" ? secondBytes : imageBytes];
      expect(baseline.previews).toEqual(expectedImages);
      expect(reused.frames).toEqual(baseline.frames);
      expect(reused.previews).toEqual(baseline.previews);
      expect(baseline.sourceReads).toBe(expectedImages.length);
      expect(reused.sourceReads).toBe(scenario === "same image" || scenario === "warm cache" ? 1 : expectedImages.length);
    },
  );

  it("keeps an image-only user message as a markdown image", async () => {
    await writeImageAttachment();
    await writeReplayFixture(home, undefined, undefined, (rows) => {
      rows[2].data.content = [imageBlock()];
    });
    const updates = (await replay()).map((frame) => (frame as any).params.update);
    expect(updates.some((update) => update.sessionUpdate === "user_message_chunk")).toBe(false);
    expect(imagePaths(updates)).toHaveLength(1);
  });

  it("falls back to a text placeholder when the image bytes were pruned", async () => {
    await writeReplayFixture(home, undefined, undefined, (rows) => {
      rows[2].data.content.push(imageBlock("f".repeat(64)));
    });
    const outcome = await result();
    expect(outcome.failure).toBeUndefined();
    const updates = outcome.frames.map((frame) => (frame as any).params.update);
    expect(updates).toContainEqual(expect.objectContaining({
      sessionUpdate: "user_message_chunk",
      content: { type: "text", text: "[image attachment: image/png, 640×480]" },
    }));
  });

  it("keeps the text history when a previously previewed source is removed", async () => {
    const source = await writeImageAttachment();
    await writeReplayFixture(home);
    const textFrames = await replay();
    await addUserImages(imageBlock());
    const before = (await replay()).map((frame) => (frame as any).params.update);
    expect(imagePaths(before)).toHaveLength(1);
    await rm(source);
    const after = await result();
    expect(after.failure).toBeUndefined();
    const updates = after.frames.map((frame) => (frame as any).params.update);
    expect(imagePaths(updates)).toHaveLength(0);
    expect(updates[1].content.text).toBe("[image attachment: image/png, 640×480]");
    expect(after.frames.filter((_frame, index) => index !== 1)).toEqual(textFrames);
  });

  it("preserves all text and tool frames when the cache directory cannot be created", async () => {
    await writeImageAttachment();
    await writeReplayFixture(home);
    const textFrames = await replay();
    await writeFile(join(home, ".paseo-dsh-image-cache"), "Synthetic unavailable cache");
    await addUserImages(imageBlock());
    const outcome = await result();
    expect(outcome.failure).toBeUndefined();
    expect((outcome.frames[1] as any).params.update.content.text).toBe("[image attachment: image/png, 640×480]");
    expect(outcome.frames.filter((_frame, index) => index !== 1)).toEqual(textFrames);
  });

  it("stops starting image I/O at the replay deadline and retains the completed transcript", async () => {
    await writeReplayFixture(home);
    const textFrames = await replay();
    await addUserImages(imageBlock(), imageBlock());
    const deadline = new AbortController();
    vi.spyOn(AbortSignal, "timeout").mockReturnValueOnce(new AbortController().signal)
      .mockReturnValueOnce(deadline.signal);
    const materialize = vi.mocked(materializeDshImage);
    materialize.mockImplementationOnce(async (_attachment, _home, signal) => {
      expect(signal).toBe(deadline.signal);
      deadline.abort();
      return null;
    });
    const outcome = await result();
    expect(materialize).toHaveBeenCalledTimes(1);
    expect(outcome.failure).toBeUndefined();
    expect(outcome.frames.slice(1, 3).map((frame) => (frame as any).params.update.content.text)).toEqual([
      "[image attachment: image/png, 640×480]", "[image attachment: image/png, 640×480]",
    ]);
    expect(outcome.frames.filter((_frame, index) => index !== 1 && index !== 2)).toEqual(textFrames);
  });

  it("restores distinct previews even when the transcript search budget expires", async () => {
    const images = await Promise.all(Array.from({ length: 12 }, async (_, index) => {
      const bytes = Buffer.concat([imageBytes, Buffer.from([index])]);
      await writeImageAttachment(bytes);
      return imageBlock(createHash("sha256").update(bytes).digest("hex"));
    }));
    await addUserImages(...images);
    const textDeadline = new AbortController();
    vi.spyOn(AbortSignal, "timeout").mockReturnValueOnce(textDeadline.signal);
    const materialize = await vi.importActual<typeof import("./image-attachments")>("./image-attachments");
    vi.mocked(materializeDshImage).mockImplementationOnce((...args) => {
      textDeadline.abort();
      return materialize.materializeDshImage(...args);
    });
    const outcome = await result();
    expect(outcome.failure).toBeUndefined();
    const paths = imagePaths(outcome.frames.map((frame) => (frame as any).params.update));
    expect(paths).toHaveLength(images.length);
    expect(new Set(paths).size).toBe(images.length);
  });

  it("uses fixed placeholders for unsupported or invalid metadata in assistant and tool output", async () => {
    await writeReplayFixture(home, undefined, undefined, (rows) => {
      for (const mediaType of ["image/bmp", "image/tiff", "image/avif", "constructor", "invalid [mime]"]) {
        const image = imageBlock();
        image.attachment.mediaType = mediaType;
        rows[6].data.message.content.push(image);
        rows[5].data.message.content.push(image);
      }
    });
    const outcome = await result();
    expect(outcome.failure).toBeUndefined();
    const updates = outcome.frames.map((frame) => (frame as any).params.update);
    expect(imagePaths(updates)).toHaveLength(0);
    const text = updates.filter((update) => update.sessionUpdate === "agent_message_chunk")
      .map((update) => update.content.text);
    expect(text.filter((value) => value === "[image output unavailable]")).toHaveLength(5);
    expect(text.filter((value) => value === "[image unavailable]")).toHaveLength(5);
    expect(text.join(" ")).not.toContain("invalid [mime]");
  });

  it("resolves DSH_HOME exactly like the usage source", () => {
    expect(resolveDshHome(undefined)).toBe(join(homedir(), ".dsh"));
    expect(resolveDshHome("  ")).toBe(join(homedir(), ".dsh"));
    expect(resolveDshHome(" ~ ")).toBe(homedir());
    expect(resolveDshHome(" ~/custom ")).toBe(join(homedir(), "custom"));
    expect(resolveDshHome(" ./custom ")).toBe(resolve("./custom"));
  });
});
