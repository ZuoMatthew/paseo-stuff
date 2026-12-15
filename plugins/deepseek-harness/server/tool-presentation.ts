import type { AcpStreamMessage } from "@getpaseo/plugin/server/acp";

/**
 * DSH's ACP bridge reports every call as `title: <tool name>` with
 * `kind: "other"`, and asks for permission with `toolCall: { toolCallId }` only.
 * Paseo renders tool cards and the permission prompt from those fields, so a
 * call reads "pwsh" and the prompt falls back to "Tool" plus raw JSON.
 *
 * This projection names the call from its own arguments (`execute` for a shell
 * command, `edit` for a file change, `read`/`search`/`fetch` otherwise) and
 * remembers it so `session/request_permission` can name what it asks about.
 * Nothing else changes: permission options, decisions and every other frame
 * stay exactly as DSH sent them.
 */

type RecordValue = { [key: string]: unknown };

/** ACP clients render the title in one row; keep the whole command's shape in `rawInput`. */
const MAX_TITLE_LENGTH = 160;
/** Tool calls are bounded per stream: a permission request only follows its own call. */
const MAX_TRACKED_CALLS = 256;

const EXECUTE_TOOLS = new Set(["bash", "pwsh"]);
const EDIT_TOOLS = new Set(["apply_patch", "edit", "write"]);
const READ_TOOLS = new Set(["read", "read_image"]);
const SEARCH_TOOLS = new Set(["glob", "grep"]);
const FETCH_TOOLS = new Set(["web_fetch", "web_search"]);

interface Snapshot {
  title: unknown;
  kind: unknown;
  rawInput: unknown;
  name?: string;
}

interface CallDescription {
  kind: "edit" | "execute" | "fetch" | "read" | "search";
  title: string;
  paths: string[];
}

export interface ToolPresentation {
  /** Presents a `tool_call` update and remembers it; every other frame passes through. */
  project(message: AcpStreamMessage): AcpStreamMessage;
  /** The tool that made a remembered call, e.g. `pwsh`; used to scope a tool-wide grant. */
  toolName(toolCallId: string): string | undefined;
  /** Drops the remembered calls when the stream is gone. */
  reset(): void;
}

export function createToolPresentation(): ToolPresentation {
  const snapshots = new Map<string, Snapshot>();

  /** Oldest first: a call whose permission request never arrives cannot grow the map. */
  const remember = (toolCallId: string, snapshot: Snapshot): void => {
    snapshots.delete(toolCallId);
    snapshots.set(toolCallId, snapshot);
    while (snapshots.size > MAX_TRACKED_CALLS) {
      const oldest = snapshots.keys().next().value;
      if (oldest === undefined) break;
      snapshots.delete(oldest);
    }
  };

  const presentCall = (message: AcpStreamMessage): AcpStreamMessage => {
    const update = toolCallUpdate(message);
    if (update === undefined || typeof update.toolCallId !== "string") return message;
    const name = toolName(update);
    const description = name === undefined ? undefined : describeCall(name, update.rawInput);
    remember(update.toolCallId, {
      title: description?.title ?? update.title,
      kind: description?.kind ?? update.kind,
      rawInput: update.rawInput,
      ...(name === undefined ? {} : { name }),
    });
    if (description === undefined) return message;

    const params = (message as unknown as RecordValue).params as RecordValue;
    return {
      ...message,
      params: {
        ...params,
        update: {
          ...update,
          title: description.title,
          kind: description.kind,
          // Paseo lists `locations` as the files a card touched; keep a peer's own list.
          ...(update.locations === undefined && description.paths.length > 0
            ? { locations: description.paths.map((path) => ({ path })) }
            : {}),
        },
      },
    } as AcpStreamMessage;
  };

  const presentPermission = (message: AcpStreamMessage): AcpStreamMessage => {
    if (!isRequestFrame(message) || message.method !== "session/request_permission") return message;
    const params = (message as unknown as RecordValue).params;
    if (!isRecord(params) || !isRecord(params.toolCall)) return message;
    const { toolCall } = params;
    if (typeof toolCall.toolCallId !== "string") return message;
    const snapshot = snapshots.get(toolCall.toolCallId);
    if (snapshot === undefined) return message;

    // Fill only what DSH left out; a peer that starts sending these keeps its own values.
    const presented: RecordValue = { ...toolCall };
    if (presented.title === undefined && typeof snapshot.title === "string") {
      presented.title = snapshot.title;
    }
    if (presented.kind === undefined && typeof snapshot.kind === "string") {
      presented.kind = snapshot.kind;
    }
    if (presented.rawInput === undefined && snapshot.rawInput !== undefined) {
      presented.rawInput = snapshot.rawInput;
    }
    if (
      presented.title === toolCall.title &&
      presented.kind === toolCall.kind &&
      presented.rawInput === toolCall.rawInput
    ) {
      return message;
    }
    return { ...message, params: { ...params, toolCall: presented } } as AcpStreamMessage;
  };

  return {
    project(message) {
      return presentPermission(presentCall(message));
    },
    toolName(toolCallId) {
      return snapshots.get(toolCallId)?.name;
    },
    reset() {
      snapshots.clear();
    },
  };
}

/** The tool's own name: DSH sends it as `name`, or as `title` before 0.2.2-rc.2. */
function toolName(update: RecordValue): string | undefined {
  if (typeof update.name === "string" && update.name.trim().length > 0) return update.name;
  if (typeof update.title === "string" && update.title.trim().length > 0) return update.title;
  return undefined;
}

function describeCall(name: string, input: unknown): CallDescription | undefined {
  if (!isRecord(input)) return undefined;
  if (EXECUTE_TOOLS.has(name)) return described("execute", firstLine(input.command));
  if (EDIT_TOOLS.has(name)) {
    const path = name === "apply_patch" ? patchPath(input.input) : text(input.file_path);
    return described("edit", path, path);
  }
  if (READ_TOOLS.has(name)) {
    const path = text(input.file_path);
    return described("read", path, path);
  }
  if (SEARCH_TOOLS.has(name)) {
    return described("search", text(input.pattern), text(input.path));
  }
  if (FETCH_TOOLS.has(name)) {
    return described("fetch", name === "web_search" ? firstQuery(input.queries) : text(input.url));
  }
  return undefined;
}

function described(
  kind: CallDescription["kind"],
  title: string | undefined,
  ...paths: (string | undefined)[]
): CallDescription | undefined {
  const value = presentText(title);
  if (value === undefined) return undefined;
  return { kind, title: value, paths: paths.flatMap((path) => path === undefined ? [] : [path]) };
}


/** One line, collapsed whitespace, capped: titles are single-row previews. */
function presentText(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const collapsed = value.replace(/\s+/g, " ").trim();
  if (collapsed.length === 0) return undefined;
  return collapsed.length > MAX_TITLE_LENGTH
    ? collapsed.slice(0, MAX_TITLE_LENGTH - 1) + "…"
    : collapsed;
}

function firstLine(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  return value.split(/\r?\n/).map((line) => line.trim()).find((line) => line.length > 0);
}

function firstQuery(value: unknown): string | undefined {
  if (typeof value === "string") return value;
  if (!Array.isArray(value)) return undefined;
  return value.flatMap((entry) => typeof entry === "string" ? [entry] : [])[0];
}

/** The first file named by a `*** Update File:` / `*** Add File:` envelope. */
function patchPath(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  return /^\*\*\* (?:Add|Delete|Update) File: (.+?)\s*$/m.exec(value)?.[1];
}

function text(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value : undefined;
}

function toolCallUpdate(message: AcpStreamMessage): RecordValue | undefined {
  if (!isNotificationFrame(message) || message.method !== "session/update") return undefined;
  const params = (message as unknown as RecordValue).params;
  if (!isRecord(params) || !isRecord(params.update)) return undefined;
  return params.update.sessionUpdate === "tool_call" ? params.update : undefined;
}

function isRequestFrame(
  value: AcpStreamMessage,
): value is AcpStreamMessage & { method: string; id: string | number | null } {
  const record = value as unknown as RecordValue;
  return (
    isRecord(record) &&
    hasOwn(record, "method") &&
    hasOwn(record, "id") &&
    typeof record.method === "string"
  );
}

function isNotificationFrame(
  value: AcpStreamMessage,
): value is AcpStreamMessage & { method: string; params?: unknown } {
  const record = value as unknown as RecordValue;
  return (
    isRecord(record) &&
    hasOwn(record, "method") &&
    !hasOwn(record, "id") &&
    typeof record.method === "string"
  );
}

function isRecord(value: unknown): value is RecordValue {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasOwn(value: RecordValue, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(value, key);
}
