import { open, opendir, readdir, realpath } from "node:fs/promises";
import { join, parse, sep } from "node:path";
import { setImmediate as yieldLoop } from "node:timers/promises";
import { zstdDecompress } from "node:zlib";
import type { AcpStreamMessage } from "@getpaseo/plugin/server/acp";
import { resolveDshHome } from "./dsh-home";
import {
  dshImageMarkdown, materializeDshImage, readDshImageAttachment,
  type DshImageAttachment, type ImageReplayDirectories,
} from "./image-attachments";

const SESSION_FILE = "session.v4.jsonl.zstd";
const MAX_FILE_BYTES = 16 * 1024 * 1024;
const MAX_TEXT_BYTES = 64 * 1024 * 1024;
const MAX_RECORDS = 50_000;
const MAX_PROJECTS = 1_024;
const MAX_REPLAY_MS = 1_000;

// Non-transcript events from the published DSH 0.2.2-rc.2 v4 catalog. Like
// DSH's ACP projection, this reader displays conversation and tool updates,
// not the native UI's command, plan, file-delivery or other auxiliary cards.
// Unknown required events still fail the entire replay.
const BOOKKEEPING = new Set([
  "agent-preset/selected", "agent/inbox/spliced",
  "approval/asked", "approval/decided", "approval/policy", "assistant/attempt",
  "command/done", "command/run",
  "compaction/end", "compaction/prune", "compaction/start", "compaction/summary",
  "deliverables/presented", "developer/message",
  "feedback/message-delete", "feedback/message-put", "feedback/record",
  "goal/change", "hook/invoked", "hook/result", "image/offload",
  "job/registered", "job/settled", "llm/retry", "llm/retry-started",
  "model/selection", "permission/preset", "plan/mode",
  "request/context", "request/header", "sandbox/mode", "schedule/change",
  "session-log-deepseek/delivery-accepted", "session/end-seed", "session/title",
  "session/title-llm-request", "step/end", "step/start",
  "subagent/catalog", "subagent/descriptor", "subagent/model-selection-policy",
  "system/message", "team/member", "team/message/delivered",
  "team/message/queued", "team/mode", "team/task", "todo/write",
  "tool-workflow/agent-end", "tool-workflow/agent-start",
  "tool-workflow/run-end", "tool-workflow/run-start",
  "tool/ptc-dispatch", "tool/ptc-dispatch-start", "turn/end", "turn/start",
  "web/deepseek-search-llm-request", "working-directory/change", "workspace/changes",
]);
const TRANSCRIPT_EVENTS = new Set([
  "user/message", "assistant/message", "tool/call", "tool/result",
]);

export interface ReplayTarget {
  sessionId: string;
  cwd: string;
}

export type ReplayFailureReason = "missing" | "corrupt" | "unsupported" | "limit" | "unavailable";

export interface SessionReplay {
  frames: AcpStreamMessage[];
  failure?: ReplayFailureReason;
}

class ReplayError extends Error {
  constructor(readonly reason: ReplayFailureReason) {
    super("Session replay unavailable");
  }
}

type RecordValue = Record<string, unknown>;
type ReplayImage = { attachment: DshImageAttachment; update: RecordValue };

/** Validate v4 text history and give optional previews their own bounded I/O budget. */
export async function buildSessionReplay(
  target: ReplayTarget,
  env: Readonly<Record<string, string | undefined>>,
): Promise<SessionReplay> {
  const signal = AbortSignal.timeout(MAX_REPLAY_MS);
  try {
    const home = resolveDshHome(env.DSH_HOME, target.cwd, process.platform === "win32" ? env.USERPROFILE : env.HOME);
    const images: ReplayImage[] = [];
    const frames = await untilDeadline(signal, readReplay(target, home, signal, images));
    if (!frames || signal.aborted) return { frames: [], failure: "limit" };
    if (images.length > 0) {
      const previewSignal = AbortSignal.timeout(MAX_REPLAY_MS);
      await untilDeadline(previewSignal, restoreImages(images, home, previewSignal));
    }
    return { frames };
  } catch (error) {
    // Only classified reasons cross the bridge. Never expose paths, transcript
    // contents or raw errors, and never turn a successful resume into a failure.
    return { frames: [], failure: signal.aborted ? "limit" : replayFailure(error) };
  }
}

function replayFailure(error: unknown): ReplayFailureReason {
  const code = (error as NodeJS.ErrnoException)?.code;
  return error instanceof ReplayError ? error.reason
    : code === "ERR_BUFFER_TOO_LARGE" ? "limit"
    : code === "ENOENT" ? "missing"
    : error instanceof SyntaxError || code?.startsWith("ZSTD_") ? "corrupt"
    : "unavailable";
}

async function untilDeadline<T>(signal: AbortSignal, work: Promise<T>): Promise<T | undefined> {
  let abort!: () => void;
  const deadline = new Promise<undefined>((resolve) => { abort = () => resolve(undefined); });
  signal.addEventListener("abort", abort, { once: true });
  if (signal.aborted) abort();
  try { return await Promise.race([work, deadline]); }
  finally { signal.removeEventListener("abort", abort); }
}

async function readReplay(
  target: ReplayTarget,
  home: string,
  signal: AbortSignal,
  images: ReplayImage[],
): Promise<AcpStreamMessage[]> {
  // DSH currently issues UUIDs. Refuse other path syntax rather than allowing
  // a session/load parameter to escape the sessions directory.
  if (!/^[A-Za-z0-9_-]+$/.test(target.sessionId)) throw new ReplayError("unsupported");
  signal.throwIfAborted();
  const root = join(home, "sessions");
  const projects = await opendir(root);
  let count = 0;
  const unverifiedFailures = new Set<ReplayFailureReason>();
  for await (const project of projects) {
    signal.throwIfAborted();
    if (++count > MAX_PROJECTS) throw new ReplayError("limit");
    if (!project.isDirectory()) continue;
    const directory = join(root, project.name, target.sessionId);
    let candidate: Awaited<ReturnType<typeof readReplayCandidate>>;
    try {
      candidate = await readReplayCandidate(directory, signal);
    } catch (error) {
      signal.throwIfAborted();
      // A same-ID log with an unreadable header may belong to another project.
      unverifiedFailures.add(replayFailure(error));
      continue;
    }
    if (!candidate) continue;
    const { header, lines, newerGeneration } = candidate;
    if (header.id !== target.sessionId || !await sameWorkingDirectory(header.cwd, target.cwd)) continue;
    // A migrated session can retain older generations. Never replay stale v4
    // data when a newer generation exists beside it.
    if (newerGeneration || header.version !== 4) throw new ReplayError("unsupported");
    if (lines.pop() !== "") throw new ReplayError("corrupt");
    if (lines.length > MAX_RECORDS) throw new ReplayError("limit");
    const frames: AcpStreamMessage[] = [];
    let previousSemanticEvent: RecordValue | undefined;
    for (let index = 1; index < lines.length; index++) {
      if (index % 256 === 0) await yieldLoop();
      signal.throwIfAborted();
      const event = record(JSON.parse(lines[index]));
      const { type } = event;
      if (event.seq !== index - 1 || typeof event.time !== "number"
        || typeof type !== "string" || !("data" in event)) {
        throw new ReplayError("corrupt");
      }
      if (BOOKKEEPING.has(type)) {
        record(event.data);
        if (type === "compaction/prune" || type === "compaction/summary") previousSemanticEvent = event;
        continue;
      }
      if (!TRANSCRIPT_EVENTS.has(type)) {
        // Unknown records may carry arbitrary JSON data, but only an explicit
        // opt-in without model-visible metadata makes them safe to skip.
        if (event.ignorable === true && event.surfaceOp === undefined && event.sourceEventSeqs === undefined) continue;
        throw new ReplayError("unsupported");
      }
      for (const update of replayEvent(event, previousSemanticEvent, images)) {
        frames.push({
          jsonrpc: "2.0",
          method: "session/update",
          params: { sessionId: target.sessionId, update },
        });
        if (frames.length > MAX_RECORDS) throw new ReplayError("limit");
      }
      previousSemanticEvent = event;
    }
    return frames;
  }
  const failure = (["limit", "corrupt", "unsupported", "unavailable"] as const)
    .find((reason) => unverifiedFailures.has(reason));
  throw new ReplayError(failure ?? "missing");
}

async function readReplayCandidate(directory: string, signal: AbortSignal) {
  const names = await readdir(directory);
  const versions = names.flatMap((name) => {
    const match = /^session\.v([1-9]\d*)\.jsonl(?:\.zstd)?$/.exec(name);
    return match ? [Number(match[1])] : [];
  });
  if (!names.includes(SESSION_FILE)) {
    if (versions.length > 0) throw new ReplayError("unsupported");
    return undefined;
  }
  const compressed = await readBounded(join(directory, SESSION_FILE), signal);
  const lines = (await decodeFrames(compressed, signal)).split("\n");
  const header = record(JSON.parse(lines[0]));
  if (header.type !== "session") throw new ReplayError("corrupt");
  return { header, lines, newerGeneration: versions.some((version) => version > 4) };
}

async function sameWorkingDirectory(saved: unknown, current: string): Promise<boolean> {
  if (saved === current) return true;
  if (typeof saved !== "string" || !saved || !current) return false;
  const suffix = sep === "\\" ? /[\\/]+$/ : /\/+$/;
  const trim = (path: string) => {
    const { root } = parse(path);
    return root + path.slice(root.length).replace(suffix, "");
  };
  if (trim(saved) === trim(current)) return true;
  const [savedPath, currentPath] = await Promise.all([
    realpath(saved).catch(() => undefined),
    realpath(current).catch(() => undefined),
  ]);
  return savedPath !== undefined && savedPath === currentPath;
}

async function readBounded(path: string, signal: AbortSignal): Promise<Buffer> {
  const handle = await open(path, "r");
  try {
    const before = await handle.stat();
    if (!before.isFile()) throw new ReplayError("unavailable");
    if (before.size > MAX_FILE_BYTES) throw new ReplayError("limit");
    // A fixed buffer also bounds memory if the file grows after stat().
    const bytes = Buffer.alloc(before.size);
    let offset = 0;
    while (offset < bytes.length) {
      signal.throwIfAborted();
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
      if (bytesRead === 0) throw new ReplayError("corrupt");
      offset += bytesRead;
    }
    const after = await handle.stat();
    if (after.size !== before.size || after.mtimeMs !== before.mtimeMs) {
      throw new ReplayError("corrupt");
    }
    return bytes;
  } finally {
    await handle.close();
  }
}

async function decodeFrames(input: Buffer, signal: AbortSignal): Promise<string> {
  const parts: Buffer[] = [];
  let offset = 0;
  let bytes = 0;
  while (offset < input.length) {
    signal.throwIfAborted();
    if (parts.length >= MAX_RECORDS || bytes >= MAX_TEXT_BYTES) throw new ReplayError("limit");
    const remaining = input.subarray(offset);
    if (remaining.length < 4 || remaining.readUInt32LE(0) !== 0xfd2fb528) {
      throw new ReplayError("corrupt");
    }
    const length = frameLength(remaining);
    // DSH appends independent frames. Walk their headers instead of searching
    // payloads for magic bytes, which can also occur inside a valid frame.
    const decoded = await new Promise<Buffer>((resolve, reject) => {
      zstdDecompress(remaining.subarray(0, length), { maxOutputLength: MAX_TEXT_BYTES - bytes }, (error, result) => {
        if (error) reject(new ReplayError((error as NodeJS.ErrnoException).code === "ERR_BUFFER_TOO_LARGE" ? "limit" : "corrupt"));
        else resolve(result);
      });
    });
    signal.throwIfAborted();
    parts.push(decoded);
    bytes += decoded.length;
    offset += length;
  }
  return Buffer.concat(parts, bytes).toString("utf8");
}

/** RFC 8878 framing: require every block and optional checksum before decoding.
 * Node can return decoded bytes for a truncated last frame without an error. */
function frameLength(input: Buffer): number {
  if (input.length < 5) throw new ReplayError("corrupt");
  const flags = input[4];
  if (flags & 0x18) throw new ReplayError("corrupt");
  const singleSegment = (flags & 0x20) !== 0;
  const contentSizeFlag = flags >>> 6;
  const dictionaryBytes = [0, 1, 2, 4][flags & 3];
  const contentSizeBytes = contentSizeFlag === 0 ? (singleSegment ? 1 : 0) : 2 ** contentSizeFlag;
  let end = 5 + (singleSegment ? 0 : 1) + dictionaryBytes + contentSizeBytes;
  for (;;) {
    if (end + 3 > input.length) throw new ReplayError("corrupt");
    const block = input.readUIntLE(end, 3);
    const kind = (block >>> 1) & 3;
    const size = block >>> 3;
    if (kind === 3 || size > 128 * 1024) throw new ReplayError("corrupt");
    end += 3 + (kind === 1 ? 1 : size);
    if (end > input.length) throw new ReplayError("corrupt");
    if (block & 1) break;
  }
  if (flags & 4) end += 4;
  if (end > input.length) throw new ReplayError("corrupt");
  return end;
}

function replayEvent(
  event: RecordValue,
  previous: RecordValue | undefined,
  previews: ReplayImage[],
): RecordValue[] {
  const data = record(event.data);
  // Display the append-only conversation, not the model's compacted surface.
  // DSH retains originals and emits a marker before each prune or checkpoint
  // replacement. Bookkeeping can appear between the marker and replacement.
  if (event.surfaceOp !== undefined && event.surfaceOp !== "append") {
    if (isCompactionReplacement(event, previous)) return [];
    throw new ReplayError("unsupported");
  }
  switch (event.type) {
    case "user/message": {
      const source = record(data.source);
      if (typeof source.kind !== "string") throw new ReplayError("corrupt");
      if (source.kind !== "user") return [];
      return [
        ...textUpdates(data, "user_message_chunk"),
        ...imageUpdates(data.content, "user_message_chunk", string(data.id), "image attachment", previews),
      ];
    }
    case "assistant/message": {
      const message = record(data.message);
      return [
        ...textUpdates(message, "agent_message_chunk"),
        ...imageUpdates(message.content, "agent_message_chunk", string(message.id), "image", previews),
      ];
    }
    case "tool/call": {
      const args = string(data.arguments);
      let rawInput: unknown = args;
      try { rawInput = JSON.parse(args); } catch { /* Preserve invalid tool JSON as text. */ }
      return [{
        sessionUpdate: "tool_call", toolCallId: string(data.callId),
        title: string(data.name), kind: "other", status: "in_progress", rawInput,
      }];
    }
    case "tool/result": {
      const message = record(data.message);
      const content: RecordValue[] = [];
      const images: RecordValue[] = [];
      for (const block of blocks(message.content)) {
        if (block.type === "text") {
          content.push({ type: "content", content: { type: "text", text: string(block.text) } });
          continue;
        }
        if (block.type !== "image") throw new ReplayError("unsupported");
        content.push({ type: "content", content: { type: "text", text: "[image]" } });
        images.push(imageUpdate(
          block, "agent_message_chunk", `replay:tool-image:${string(message.toolCallId)}:${images.length}`,
          "image output", previews,
        ));
      }
      if (message.isError !== undefined && typeof message.isError !== "boolean") {
        throw new ReplayError("corrupt");
      }
      return [{
        sessionUpdate: "tool_call_update", toolCallId: string(message.toolCallId),
        status: message.isError ? "failed" : "completed", content, rawOutput: { content },
      }, ...images];
    }
    default:
      throw new ReplayError("unsupported");
  }
}

/** Recognise only the correlated v4 rewrites emitted by DSH compaction. */
function isCompactionReplacement(event: RecordValue, previous?: RecordValue): boolean {
  if (!previous || typeof event.surfaceOp !== "object" || event.surfaceOp === null
    || Array.isArray(event.surfaceOp)) return false;
  const op = event.surfaceOp as RecordValue;
  if (op.op !== "replace" || !Number.isSafeInteger(op.startSeq) || !Number.isSafeInteger(op.endSeq)) return false;
  const start = op.startSeq as number;
  const end = op.endSeq as number;
  // Replacement endpoints follow surface position, not numeric log order.
  if (start < 0 || end < 0 || start >= (previous.seq as number) || end >= (previous.seq as number)) return false;
  const marker = record(previous.data);
  if (previous.type !== "compaction/prune" && previous.type !== "compaction/summary") return false;
  const range = record(marker.shadowedRange);
  if (range.start !== start || range.end !== end) return false;
  const data = record(event.data);
  if (previous.type === "compaction/prune") {
    return event.type === "tool/result" && start === end
      && Array.isArray(marker.shadowedSeqs) && marker.shadowedSeqs.length === 1
      && marker.shadowedSeqs[0] === start;
  }
  if (event.type !== "user/message") return false;
  const source = record(data.source);
  return source.kind === "compact-checkpoint" && typeof marker.compactionId === "string"
    && source.compactionId === marker.compactionId;
}

function textUpdates(message: RecordValue, kind: string): RecordValue[] {
  const id = string(message.id);
  return blocks(message.content).flatMap((block, index) => {
    // The separate tool/call record owns this card.
    if (block.type === "tool-call" && kind === "agent_message_chunk") return [];
    const thought = block.type === "reasoning" && kind === "agent_message_chunk";
    // Image blocks are replayed separately as standalone markdown images.
    if (block.type === "image") return [];
    if (block.type !== "text" && !thought) throw new ReplayError("unsupported");
    return [{
      sessionUpdate: thought ? "agent_thought_chunk" : kind,
      messageId: `replay:${id}:${index}`,
      content: { type: "text", text: string(block.text) },
    }];
  });
}

function imageUpdate(
  block: RecordValue, kind: string, messageId: string, label: string, previews: ReplayImage[],
): RecordValue {
  const attachment = readDshImageAttachment(block.attachment);
  const meta = attachment ? block.attachment as RecordValue : {};
  const dimensions = typeof meta.width === "number" && typeof meta.height === "number"
    ? `, ${meta.width}×${meta.height}` : "";
  const update = {
    sessionUpdate: kind,
    messageId,
    content: {
      type: "text",
      text: attachment ? `[${label}: ${attachment.mediaType}${dimensions}]` : `[${label} unavailable]`,
    },
  };
  if (attachment) previews.push({ attachment, update });
  return update;
}

/**
 * Image blocks become standalone markdown images, the surface Paseo's Claude and
 * Codex providers use for provider image output. They are emitted after the text
 * chunks so a user turn keeps its bubble before the preview.
 */
function imageUpdates(
  content: unknown,
  kind: string,
  messageId: string,
  label: string,
  previews: ReplayImage[],
): RecordValue[] {
  const updates: RecordValue[] = [];
  for (const [index, block] of blocks(content).entries()) {
    if (block.type !== "image") continue;
    updates.push(imageUpdate(block, kind, `replay:${messageId}:${index}`, label, previews));
  }
  return updates;
}

async function restoreImages(images: ReplayImage[], home: string, signal: AbortSignal): Promise<void> {
  const pinned = new Set<string>();
  const directories: ImageReplayDirectories = { previews: new Map() };
  for (const { attachment, update } of images) {
    if (signal.aborted) return;
    const path = await materializeDshImage(attachment, home, signal, pinned, directories);
    if (signal.aborted) return;
    if (!path) continue;
    try {
      const text = dshImageMarkdown(path);
      pinned.add(path);
      update.sessionUpdate = "agent_message_chunk";
      update.content = { type: "text", text };
    } catch {
      // A path the host cannot represent keeps its text placeholder.
    }
  }
}

function record(value: unknown): RecordValue {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new ReplayError("corrupt");
  }
  return value as RecordValue;
}

function string(value: unknown): string {
  if (typeof value !== "string") throw new ReplayError("corrupt");
  return value;
}

function blocks(value: unknown): RecordValue[] {
  if (!Array.isArray(value)) throw new ReplayError("corrupt");
  return value.map(record);
}
