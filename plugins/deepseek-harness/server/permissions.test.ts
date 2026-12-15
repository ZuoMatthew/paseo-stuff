import { describe, expect, it } from "vitest";
import type { AcpStreamMessage } from "@getpaseo/plugin/server/acp";
import {
  ALWAYS_ALLOW_OPTION_ID,
  ALWAYS_ALLOW_TOOL_OPTION_ID,
  createPermissionPolicy,
} from "./permissions";

function frame(value: unknown): AcpStreamMessage {
  return value as AcpStreamMessage;
}

const dshOptions = [
  { optionId: "allow-once", name: "Allow once", kind: "allow_once" },
  { optionId: "reject-once", name: "Reject", kind: "reject_once" },
];

function request(
  id: string | number,
  toolCall: Record<string, unknown>,
  options: unknown[] = dshOptions,
): AcpStreamMessage {
  return frame({
    jsonrpc: "2.0",
    id,
    method: "session/request_permission",
    params: { sessionId: "s", toolCall: { toolCallId: "call-1", ...toolCall }, options },
  });
}

function reply(id: string | number, optionId: string): AcpStreamMessage {
  return frame({
    jsonrpc: "2.0",
    id,
    result: { outcome: { outcome: "selected", optionId } },
  });
}

function options(message: AcpStreamMessage): Record<string, unknown>[] {
  return (message as unknown as { params: { options: Record<string, unknown>[] } }).params.options;
}

const shellCall = { title: "npm test", kind: "execute", rawInput: { command: "npm test" } };

describe("permission policy", () => {
  it("offers always-allow between the allow and reject choices", () => {
    const policy = createPermissionPolicy();
    const decision = policy.intercept(request(1, shellCall));

    expect("forward" in decision).toBe(true);
    if (!("forward" in decision)) return;
    expect(options(decision.forward)).toEqual([
      { optionId: "allow-once", name: "Allow once", kind: "allow_once" },
      { optionId: ALWAYS_ALLOW_OPTION_ID, name: "Always allow", kind: "allow_always" },
      { optionId: "reject-once", name: "Reject", kind: "reject_once" },
    ]);
  });

  it("offers a tool-wide grant named after the tool", () => {
    const policy = createPermissionPolicy({ toolName: () => "pwsh" });
    const decision = policy.intercept(request(1, shellCall));

    expect("forward" in decision).toBe(true);
    if (!("forward" in decision)) return;
    expect(options(decision.forward)).toEqual([
      { optionId: "allow-once", name: "Allow once", kind: "allow_once" },
      { optionId: ALWAYS_ALLOW_OPTION_ID, name: "Always allow", kind: "allow_always" },
      {
        optionId: ALWAYS_ALLOW_TOOL_OPTION_ID,
        name: "Always allow pwsh for this session",
        kind: "allow_always",
      },
      { optionId: "reject-once", name: "Reject", kind: "reject_once" },
    ]);
  });

  it("answers a different command once the client grants the tool", () => {
    const policy = createPermissionPolicy({ toolName: () => "pwsh" });
    policy.intercept(request(1, shellCall));
    policy.resolve(reply(1, ALWAYS_ALLOW_TOOL_OPTION_ID));

    expect(
      policy.intercept(
        request(2, { ...shellCall, rawInput: { command: "npm run build" } }),
      ),
    ).toMatchObject({
      answer: { id: 2, result: { outcome: { outcome: "selected", optionId: "allow-once" } } },
    });
  });

  it("keeps a tool-wide grant to that tool", () => {
    const names: Record<string, string> = { "call-1": "pwsh", "call-2": "apply_patch" };
    const policy = createPermissionPolicy({ toolName: (id) => names[id] });
    policy.intercept(request(1, shellCall));
    policy.resolve(reply(1, ALWAYS_ALLOW_TOOL_OPTION_ID));

    expect(
      "forward" in
        policy.intercept(
          request(2, {
            toolCallId: "call-2",
            title: "a.ts",
            kind: "edit",
            rawInput: { file_path: "a.ts" },
          }),
        ),
    ).toBe(true);
  });

  it("answers the same operation without asking again", () => {
    const policy = createPermissionPolicy();
    const first = policy.intercept(request(1, shellCall));
    expect("forward" in first).toBe(true);

    const chosen = policy.resolve(reply(1, ALWAYS_ALLOW_OPTION_ID));
    expect(chosen).toMatchObject({
      id: 1,
      result: { outcome: { outcome: "selected", optionId: "allow-once" } },
    });

    const repeated = policy.intercept(request(2, shellCall));
    expect(repeated).toMatchObject({
      answer: { id: 2, result: { outcome: { outcome: "selected", optionId: "allow-once" } } },
    });
  });

  it("asks again for a different command, path or URL", () => {
    const policy = createPermissionPolicy();
    policy.intercept(request(1, shellCall));
    policy.resolve(reply(1, ALWAYS_ALLOW_OPTION_ID));

    expect("forward" in policy.intercept(request(2, { ...shellCall, rawInput: { command: "npm run build" } })))
      .toBe(true);
    expect("forward" in policy.intercept(request(3, { title: "a.ts", kind: "edit", rawInput: { file_path: "a.ts" } })))
      .toBe(true);
    expect("forward" in policy.intercept(request(4, { title: "a.ts", kind: "edit", rawInput: { file_path: "b.ts" } })))
      .toBe(true);
  });

  it("keeps a one-off allow a one-off", () => {
    const policy = createPermissionPolicy();
    policy.intercept(request(1, shellCall));
    expect(policy.resolve(reply(1, "allow-once"))).toMatchObject({
      result: { outcome: { outcome: "selected", optionId: "allow-once" } },
    });
    expect("forward" in policy.intercept(request(2, shellCall))).toBe(true);
  });

  it("does not remember a rejection or a cancelled prompt", () => {
    const policy = createPermissionPolicy();
    policy.intercept(request(1, shellCall));
    expect(policy.resolve(reply(1, "reject-once"))).toMatchObject({
      result: { outcome: { outcome: "selected", optionId: "reject-once" } },
    });
    policy.intercept(request(2, shellCall));
    expect(policy.resolve(frame({ jsonrpc: "2.0", id: 2, result: { outcome: { outcome: "cancelled" } } })))
      .toMatchObject({ result: { outcome: { outcome: "cancelled" } } });
    expect("forward" in policy.intercept(request(3, shellCall))).toBe(true);
  });

  it("leaves a call it cannot scope, a peer's own always option and a disabled policy alone", () => {
    const policy = createPermissionPolicy();
    const unscoped = request(1, { title: "todo_write", kind: "other", rawInput: { todos: [] } });
    expect(policy.intercept(unscoped)).toEqual({ forward: unscoped });

    const ownOption = request(2, shellCall, [
      ...dshOptions,
      { optionId: "peer-always", name: "Always", kind: "allow_always" },
    ]);
    expect(policy.intercept(ownOption)).toEqual({ forward: ownOption });

    const disabled = createPermissionPolicy({ enabled: false });
    expect(disabled.intercept(request(3, shellCall))).toEqual({ forward: request(3, shellCall) });
  });

  it("passes unrelated frames through untouched", () => {
    const policy = createPermissionPolicy();
    const chunk = frame({
      jsonrpc: "2.0",
      method: "session/update",
      params: { sessionId: "s", update: { sessionUpdate: "agent_message_chunk" } },
    });
    expect(policy.intercept(chunk)).toEqual({ forward: chunk });
    expect(policy.resolve(chunk)).toBe(chunk);

    const response = frame({ jsonrpc: "2.0", id: 99, result: { ok: true } });
    expect(policy.resolve(response)).toBe(response);
  });

  it("starts a new session with no grants", () => {
    const first = createPermissionPolicy();
    first.intercept(request(1, shellCall));
    first.resolve(reply(1, ALWAYS_ALLOW_OPTION_ID));

    const second = createPermissionPolicy();
    expect("forward" in second.intercept(request(2, shellCall))).toBe(true);
  });
});
