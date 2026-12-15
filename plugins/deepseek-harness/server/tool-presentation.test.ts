import { describe, expect, it } from "vitest";
import type { AcpStreamMessage } from "@getpaseo/plugin/server/acp";
import { createToolPresentation } from "./tool-presentation";

function frame(value: unknown): AcpStreamMessage {
  return value as AcpStreamMessage;
}

function toolCall(toolCallId: string, name: string, rawInput: unknown): AcpStreamMessage {
  return frame({
    jsonrpc: "2.0",
    method: "session/update",
    params: {
      sessionId: "session-1",
      update: {
        sessionUpdate: "tool_call",
        toolCallId,
        title: name,
        kind: "other",
        status: "in_progress",
        rawInput,
      },
    },
  });
}

function permission(toolCallId: string, extra: Record<string, unknown> = {}): AcpStreamMessage {
  return frame({
    jsonrpc: "2.0",
    id: 9,
    method: "session/request_permission",
    params: {
      sessionId: "session-1",
      toolCall: { toolCallId, ...extra },
      options: [
        { optionId: "allow-once", name: "Allow once", kind: "allow_once" },
        { optionId: "reject-once", name: "Reject", kind: "reject_once" },
      ],
    },
  });
}

function update(message: AcpStreamMessage): Record<string, unknown> {
  return (message as unknown as { params: { update: Record<string, unknown> } }).params.update;
}

describe("tool call presentation", () => {
  it("names an execute call by its first command line and keeps the input whole", () => {
    const presentation = createToolPresentation();
    const command = "npm test\n  -- watch mode";
    const presented = presentation.project(toolCall("c1", "pwsh", { command, workdir: "E:/repo" }));

    expect(update(presented)).toMatchObject({
      title: "npm test",
      kind: "execute",
      rawInput: { command, workdir: "E:/repo" },
    });
    expect(update(presented).locations).toBeUndefined();
  });

  it("remembers which tool made a call and forgets it on reset", () => {
    const presentation = createToolPresentation();
    presentation.project(toolCall("c1", "pwsh", { command: "npm test" }));

    expect(presentation.toolName("c1")).toBe("pwsh");
    expect(presentation.toolName("missing")).toBeUndefined();

    presentation.reset();
    expect(presentation.toolName("c1")).toBeUndefined();
  });

  it("names an edit call by its file and reports that file as a location", () => {
    const presentation = createToolPresentation();
    const presented = presentation.project(
      toolCall("c1", "edit", { file_path: "E:/repo/README.md", old_string: "a", new_string: "b" }),
    );

    expect(update(presented)).toMatchObject({
      title: "E:/repo/README.md",
      kind: "edit",
      locations: [{ path: "E:/repo/README.md" }],
    });
  });

  it("reads the first file out of an apply_patch envelope", () => {
    const presentation = createToolPresentation();
    const input = [
      "*** Begin Patch",
      "*** Update File: C:\\Users\\ThinkPad\\.dsh\\profiles\\acp\\cordis.patch.yml",
      "@@",
      " # comment",
      "*** End Patch",
    ].join("\n");
    const presented = presentation.project(toolCall("c1", "apply_patch", { input }));

    expect(update(presented)).toMatchObject({
      title: "C:\\Users\\ThinkPad\\.dsh\\profiles\\acp\\cordis.patch.yml",
      kind: "edit",
    });
  });

  it.each([
    { name: "read", input: { file_path: "E:/repo/a.ts" }, kind: "read", title: "E:/repo/a.ts" },
    { name: "read_image", input: { file_path: "E:/repo/a.png" }, kind: "read", title: "E:/repo/a.png" },
    { name: "grep", input: { pattern: "(?i)workbuddy", path: "E:/repo" }, kind: "search", title: "(?i)workbuddy" },
    { name: "glob", input: { pattern: "**/*.ts" }, kind: "search", title: "**/*.ts" },
    { name: "web_fetch", input: { url: "https://example.com/a" }, kind: "fetch", title: "https://example.com/a" },
    { name: "web_search", input: { queries: ["first query", "second"] }, kind: "fetch", title: "first query" },
  ])("presents $name as a $kind call", ({ name, input, kind, title }) => {
    const presentation = createToolPresentation();
    const presented = presentation.project(toolCall("c1", name, input));

    expect(update(presented)).toMatchObject({ kind, title });
  });

  it("leaves an unknown tool, a missing command and unparsed arguments alone", () => {
    const presentation = createToolPresentation();
    const unknown = toolCall("c1", "todo_write", { todos: [] });
    const missing = toolCall("c2", "pwsh", { workdir: "E:/repo" });
    const unparsed = toolCall("c3", "pwsh", "{not json");

    expect(presentation.project(unknown)).toBe(unknown);
    expect(presentation.project(missing)).toBe(missing);
    expect(presentation.project(unparsed)).toBe(unparsed);
  });

  it("keeps a long command inside one title row", () => {
    const presentation = createToolPresentation();
    const presented = presentation.project(toolCall("c1", "bash", { command: "x".repeat(400) }));

    const title = update(presented).title as string;
    expect(title).toHaveLength(160);
    expect(title.endsWith("…")).toBe(true);
  });

  it("names the permission prompt after the call it asks about", () => {
    const presentation = createToolPresentation();
    presentation.project(toolCall("c1", "pwsh", { command: "npm test", workdir: "E:/repo" }));
    const request = presentation.project(permission("c1"));

    expect((request as unknown as { params: Record<string, unknown> }).params).toMatchObject({
      toolCall: {
        toolCallId: "c1",
        title: "npm test",
        kind: "execute",
        rawInput: { command: "npm test", workdir: "E:/repo" },
      },
      options: [
        { optionId: "allow-once", name: "Allow once", kind: "allow_once" },
        { optionId: "reject-once", name: "Reject", kind: "reject_once" },
      ],
    });
  });

  it("names the prompt for a tool it cannot classify, without inventing a kind", () => {
    const presentation = createToolPresentation();
    presentation.project(toolCall("c1", "todo_write", { todos: [] }));
    const request = presentation.project(permission("c1"));

    expect((request as unknown as { params: { toolCall: Record<string, unknown> } }).params.toolCall)
      .toMatchObject({ title: "todo_write", kind: "other" });
  });

  it("leaves an untracked prompt untouched and keeps a peer's own name", () => {
    const presentation = createToolPresentation();
    const untracked = permission("never-seen");
    expect(presentation.project(untracked)).toBe(untracked);

    presentation.project(toolCall("c1", "pwsh", { command: "npm test" }));
    const named = presentation.project(permission("c1", { title: "Peer title", kind: "read" }));
    expect((named as unknown as { params: { toolCall: Record<string, unknown> } }).params.toolCall)
      .toMatchObject({
        title: "Peer title",
        kind: "read",
        rawInput: { command: "npm test" },
      });
  });

  it("forgets the oldest call once the snapshot bound is reached", () => {
    const presentation = createToolPresentation();
    for (let index = 0; index < 300; index++) {
      presentation.project(toolCall(`c${index}`, "pwsh", { command: `step ${index}` }));
    }

    const evicted = presentation.project(permission("c0")) as unknown as {
      params: { toolCall: Record<string, unknown> };
    };
    const kept = presentation.project(permission("c299")) as unknown as {
      params: { toolCall: Record<string, unknown> };
    };
    expect(evicted.params.toolCall.title).toBeUndefined();
    expect(kept.params.toolCall).toMatchObject({ title: "step 299", kind: "execute" });
  });

  it("passes non-tool frames through untouched", () => {
    const presentation = createToolPresentation();
    const chunk = frame({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "session-1",
        update: { sessionUpdate: "agent_message_chunk", messageId: "m1", content: { type: "text", text: "hi" } },
      },
    });

    expect(presentation.project(chunk)).toBe(chunk);
  });
});
