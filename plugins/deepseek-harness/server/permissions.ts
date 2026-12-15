import type { AcpStreamMessage } from "@getpaseo/plugin/server/acp";

/**
 * DSH's ACP bridge offers `allow_once` and `reject_once` only, so a repeated
 * command or file edit asks again every time. This policy adds two
 * `allow_always` choices to the request Paseo shows and answers later requests
 * itself, which needs no DSH change:
 *
 * - "Always allow" covers the same command line, file, pattern or URL;
 * - "Always allow <tool> for this session" covers every call that tool makes.
 *
 * A different operation still asks again. Grants live with one ACP stream (one
 * session) and are never written to DSH's approval policy, so a new session
 * starts by asking again.
 *
 * Enabled by default. Set `DSH_DISABLE_ALLOW_ALWAYS=1` in the daemon or session
 * environment to offer DSH's two options unchanged.
 */

export const ALWAYS_ALLOW_OPTION_ID = "paseo-allow-always";
export const ALWAYS_ALLOW_TOOL_OPTION_ID = "paseo-allow-tool";
const ALLOW_ONCE_OPTION_ID = "allow-once";
const MAX_PENDING = 64;

const ALWAYS_ALLOW_OPTION = {
  optionId: ALWAYS_ALLOW_OPTION_ID,
  name: "Always allow",
  kind: "allow_always",
};

function alwaysAllowToolOption(toolName: string) {
  return {
    optionId: ALWAYS_ALLOW_TOOL_OPTION_ID,
    name: `Always allow ${toolName} for this session`,
    kind: "allow_always",
  };
}

type RecordValue = { [key: string]: unknown };

interface PendingScope {
  operation: string;
  tool?: string;
}

export type PermissionDecision =
  | { forward: AcpStreamMessage }
  | { answer: AcpStreamMessage };

export interface PermissionPolicy {
  /** Adds the always-allow choices, or answers a request this session already granted. */
  intercept(request: AcpStreamMessage): PermissionDecision;
  /** Translates the choice back to a DSH option and remembers an always-allow. */
  resolve(response: AcpStreamMessage): AcpStreamMessage;
  reset(): void;
}

export interface PermissionPolicyOptions {
  enabled?: boolean;
  /** The tool behind a call, so the prompt can offer that tool's own grant. */
  toolName?: (toolCallId: string) => string | undefined;
}

export function createPermissionPolicy(config: PermissionPolicyOptions = {}): PermissionPolicy {
  const enabled = config.enabled ?? true;
  const toolNameOf = config.toolName;
  const grantedOperations = new Set<string>();
  const grantedTools = new Set<string>();
  const pending = new Map<string | number | null, PendingScope>();

  const reset = (): void => {
    grantedOperations.clear();
    grantedTools.clear();
    pending.clear();
  };

  return {
    intercept(request) {
      if (!enabled) return { forward: request };
      const params = permissionParams(request);
      if (params === undefined) return { forward: request };
      const operation = scopeKey(params.toolCall);
      // An operation we cannot name cannot be remembered safely; ask as before.
      if (operation === undefined) return { forward: request };
      const options = params.options;
      if (options.some((option) => isRecord(option) && option.kind === "allow_always")) {
        return { forward: request };
      }

      const toolCallId = params.toolCall.toolCallId;
      const tool = typeof toolCallId === "string" ? toolNameOf?.(toolCallId) : undefined;
      const scope: PendingScope = {
        operation,
        ...(tool === undefined ? {} : { tool }),
      };
      const id = (request as unknown as RecordValue).id as string | number | null;
      if (
        grantedOperations.has(operation) ||
        (tool !== undefined && grantedTools.has(tool))
      ) {
        return { answer: decisionFrame(id, ALLOW_ONCE_OPTION_ID) };
      }

      pending.delete(id);
      pending.set(id, scope);
      while (pending.size > MAX_PENDING) {
        const oldest = pending.keys().next().value;
        if (oldest === undefined) break;
        pending.delete(oldest);
      }

      const insertAt = options.reduce<number>(
        (index, option, position) =>
          isRecord(option) && typeof option.kind === "string" && option.kind.startsWith("allow")
            ? position + 1
            : index,
        0,
      );
      const additions =
        tool === undefined
          ? [ALWAYS_ALLOW_OPTION]
          : [ALWAYS_ALLOW_OPTION, alwaysAllowToolOption(tool)];
      return {
        forward: {
          ...request,
          params: {
            ...params,
            options: [...options.slice(0, insertAt), ...additions, ...options.slice(insertAt)],
          },
        } as AcpStreamMessage,
      };
    },

    resolve(response) {
      if (!enabled) return response;
      const record = response as unknown as RecordValue;
      if (hasOwn(record, "method") || !hasOwn(record, "id")) return response;
      const id = record.id as string | number | null;
      const scope = pending.get(id);
      if (scope === undefined) return response;
      pending.delete(id);

      const outcome = outcomeOf(record);
      if (outcome?.outcome !== "selected" || typeof outcome.optionId !== "string") {
        return response;
      }
      if (outcome.optionId === ALWAYS_ALLOW_OPTION_ID) {
        grantedOperations.add(scope.operation);
      } else if (outcome.optionId === ALWAYS_ALLOW_TOOL_OPTION_ID && scope.tool !== undefined) {
        grantedTools.add(scope.tool);
      } else {
        return response;
      }
      // DSH only knows its own ids, so the remembered choice reaches it as one approval.
      return {
        ...response,
        result: {
          ...(isRecord(record.result) ? record.result : {}),
          outcome: { outcome: "selected", optionId: ALLOW_ONCE_OPTION_ID },
        },
      } as AcpStreamMessage;
    },

    reset,
  };
}

function decisionFrame(id: string | number | null, optionId: string): AcpStreamMessage {
  return {
    jsonrpc: "2.0",
    id,
    result: { outcome: { outcome: "selected", optionId } },
  } as AcpStreamMessage;
}

function permissionParams(
  request: AcpStreamMessage,
): (RecordValue & { toolCall: RecordValue; options: unknown[] }) | undefined {
  const record = request as unknown as RecordValue;
  if (!hasOwn(record, "method") || !hasOwn(record, "id")) return undefined;
  if (record.method !== "session/request_permission") return undefined;
  const params = record.params;
  if (!isRecord(params)) return undefined;
  const { toolCall, options } = params;
  if (!isRecord(toolCall) || !Array.isArray(options)) return undefined;
  return params as RecordValue & { toolCall: RecordValue; options: unknown[] };
}

/**
 * What "always" covers: the operation, named from the enriched tool call.
 * Calls without a command, path, pattern or URL stay unremembered.
 */
function scopeKey(toolCall: RecordValue): string | undefined {
  const kind = typeof toolCall.kind === "string" ? toolCall.kind : undefined;
  const input = toolCall.rawInput;
  if (kind === undefined || !isRecord(input)) return undefined;
  for (const field of ["command", "file_path", "pattern", "url"]) {
    const value = input[field];
    if (typeof value === "string" && value.trim().length > 0) {
      return kind + ":" + value.replace(/\s+/g, " ").trim();
    }
  }
  return undefined;
}

function outcomeOf(record: RecordValue): { outcome: unknown; optionId?: unknown } | undefined {
  const result = record.result;
  if (!isRecord(result) || !isRecord(result.outcome)) return undefined;
  return result.outcome as { outcome: unknown; optionId?: unknown };
}

function isRecord(value: unknown): value is RecordValue {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasOwn(value: RecordValue, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(value, key);
}
