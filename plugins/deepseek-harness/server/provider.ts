import { AsyncLocalStorage } from "node:async_hooks";
import { runAcpProvider } from "@getpaseo/plugin/server/acp";
import type {
  ProviderConnection,
  ProviderEvent,
  ProviderInput,
  ProviderLaunch,
  ProviderNotice,
  ProviderRegistration,
} from "@getpaseo/plugin/server/provider";
import {
  checkDshStatus,
  createDshAcpStream,
  type ConnectorResource,
  type DshConnectorContext,
} from "./dsh-compatibility";
import type { ReplayFailureReason } from "./session-replay";

const PROVIDER_ID = "deepseek-harness";
const DEFAULT_COMMAND = ["dsh", "--profile", "acp"] as const;
const MISSING_LAUNCH =
  "DeepSeek Harness requires Paseo 0.11 or newer, which supplies the resolved dsh launch";
const CLOSE_TIMEOUT_MS = 5_000;
const COMMAND_CAPABILITY = "prompt.command";
/**
 * Ceiling for ACP initialization.
 *
 * Paseo's own default is 10s. A cold DSH launch that composes the profile,
 * probes versions and loads provider bundles was measured at 4.7-9.9s on
 * Windows — close enough that the 10s default intermittently reports "did not
 * initialize" and fails the provider snapshot. DSH still reports its own
 * progress through the plugin log, so a longer ceiling turns an intermittent
 * failure into a slow but successful start rather than hiding a real hang.
 */
const DEFAULT_STARTUP_TIMEOUT_MS = 30_000;

export interface DeepSeekHarnessProviderOptions {
  startupTimeoutMs?: number;
}

export interface ManagedDeepSeekHarnessProvider extends ProviderRegistration {
  dispose(): Promise<void>;
}

interface InputContext {
  cwd: string;
  env: Readonly<Record<string, string>>;
  /** Paseo's system prompt for a session.open; DSH receives it as its persona suffix. */
  systemPrompt?: string;
  catalogProbe?: boolean;
}

interface ConnectionScope extends InputContext {
  launch: ProviderLaunch;
  resources: Set<ConnectorResource>;
  closed: boolean;
  closeConnection?: () => Promise<void>;
  closePromise?: Promise<void>;
  resourceClosePromise?: Promise<void>;
  onReplayFailure?: (reason: ReplayFailureReason) => void;
}

export function createDeepSeekHarnessProvider(
  options: DeepSeekHarnessProviderOptions = {},
): ManagedDeepSeekHarnessProvider {
  validateOptions(options);

  const storage = new AsyncLocalStorage<ConnectionScope>();
  const scopes = new Set<ConnectionScope>();
  const pendingConnects = new Set<Promise<ProviderConnection>>();
  let disposed = false;
  let disposePromise: Promise<void> | undefined;
  // The ACP peer only reports the selected model's effort options. Older SDKs
  // ignore perModelThinkingOptions and keep their existing catalog behavior.
  const acpOptions = {
    perModelThinkingOptions: true,
    startupTimeoutMs: options.startupTimeoutMs ?? DEFAULT_STARTUP_TIMEOUT_MS,
  };
  const delegate = runAcpProvider({
    id: PROVIDER_ID,
    label: "DeepSeek Harness",
    description: "DeepSeek Harness through its official ACP profile.",
    icon: "icon.svg",
    acpOptions,
    connector: () => {
      const scope = storage.getStore();
      if (!scope) {
        throw new Error(
          "DeepSeek Harness connector was requested without an input context",
        );
      }
      const context: DshConnectorContext = {
        launch: scope.launch,
        cwd: scope.cwd,
        env: scope.env,
        resources: scope.resources,
        isClosed: () => scope.closed,
        onReplayFailure: scope.onReplayFailure,
        systemPrompt: scope.systemPrompt,
        catalogProbe: scope.catalogProbe,
      };
      return createDshAcpStream(context);
    },
  });

  const closeScopeResources = (scope: ConnectionScope): Promise<void> => {
    if (!scope.resourceClosePromise) {
      scope.resourceClosePromise = closeResources(scope.resources);
    }
    return scope.resourceClosePromise;
  };

  const closeScope = (
    scope: ConnectionScope,
    connection: ProviderConnection,
  ): Promise<void> => {
    if (scope.closePromise) {
      return scope.closePromise;
    }
    scope.closed = true;

    let delegateClose: Promise<void>;
    try {
      delegateClose = connection.close();
    } catch (error) {
      delegateClose = Promise.reject(error);
    }
    void delegateClose.catch(() => undefined);

    const resourceClose = closeScopeResources(scope);
    scope.closePromise = (async () => {
      const results = await Promise.allSettled([
        resourceClose,
        withTimeout(
          delegateClose,
          CLOSE_TIMEOUT_MS,
          "DeepSeek Harness provider close timed out",
        ),
      ]);
      const errors = results
        .filter(
          (result): result is PromiseRejectedResult =>
            result.status === "rejected",
        )
        .map((result) => result.reason);
      if (errors.length === 1) {
        throw errors[0];
      }
      if (errors.length > 1) {
        throw new AggregateError(
          errors,
          "DeepSeek Harness provider cleanup failed",
        );
      }
    })();
    void scope.closePromise.then(
      () => scopes.delete(scope),
      () => scopes.delete(scope),
    );
    return scope.closePromise;
  };

  const connectScope = async (
    scope: ConnectionScope,
    request: Parameters<ProviderRegistration["connect"]>[0],
  ): Promise<ProviderConnection> => {
    let connection: ProviderConnection;
    try {
      connection = await storage.run(scope, () => delegate.connect(request));
    } catch (error) {
      let resourceError: unknown;
      try {
        await closeScopeResources(scope);
      } catch (cleanupError) {
        resourceError = cleanupError;
      }
      scopes.delete(scope);
      if (resourceError !== undefined) {
        throw new AggregateError(
          [error, resourceError],
          "DeepSeek Harness provider connect cleanup failed",
        );
      }
      throw error;
    }

    scope.closeConnection = () => closeScope(scope, connection);
    if (disposed || scope.closed) {
      scope.closed = true;
      try {
        await scope.closeConnection();
      } catch (error) {
        throw new AggregateError(
          [
            new Error(
              "DeepSeek Harness provider was closed while connecting",
            ),
            error,
          ],
          "DeepSeek Harness provider connect cleanup failed",
        );
      }
      throw new Error("DeepSeek Harness provider was closed while connecting");
    }

    const capabilities = withoutUnsupportedCapabilities(
      connection.capabilities,
    );
    const listeners = new Set<(event: ProviderEvent) => void>();
    const replayFailures = new Map<string, { sessionId: string; reason: ReplayFailureReason }>();
    const emit = (event: ProviderEvent): void => {
      if (scope.closed) return;
      for (const listener of listeners) {
        if (scope.closed) break;
        listener(event);
      }
    };
    // Subscribe once so consuming the pending reason does not depend on how
    // many callers listen. The connector's input scope supplies the host key,
    // not the native DSH session ID, and survives deferred ACP operations.
    const unsubscribe = connection.onEvent((event) => {
      if (scope.closed) return;
      let failure: ReplayFailureReason | undefined;
      if (event.type === "session.opened" && event.requestId !== undefined) {
        const pending = replayFailures.get(event.requestId);
        replayFailures.delete(event.requestId);
        if (pending?.sessionId === event.sessionId) failure = pending.reason;
      } else if (event.type === "request.failed") {
        replayFailures.delete(event.requestId);
      }
      emit(filterProviderEvent(event));
      if (event.type === "session.opened" && failure) {
        emit({ type: "session.notice", sessionId: event.sessionId, notice: replayNotice(failure) });
      }
    });
    scope.closeConnection = () => {
      replayFailures.clear();
      listeners.clear();
      unsubscribe();
      return closeScope(scope, connection);
    };
    return {
      version: connection.version,
      capabilities,
      async send(input) {
        if (scope.closed) {
          throw new Error("DeepSeek Harness provider connection is closed");
        }
        if (isCommandPrompt(input)) {
          throw new Error(
            "DeepSeek Harness ACP does not support provider commands",
          );
        }
        const inputContext = contextForInput(input);
        const inputScope: ConnectionScope = {
          ...inputContext,
          launch: scope.launch,
          resources: scope.resources,
          get closed() {
            return scope.closed;
          },
          onReplayFailure: input.type === "session.open" && input.history === "replay"
            ? (reason) => {
              if (!scope.closed) replayFailures.set(input.requestId, { sessionId: input.sessionId, reason });
            }
            : undefined,
        };
        try {
          return await storage.run(inputScope, () => connection.send(input));
        } catch (error) {
          if (input.type === "session.open") replayFailures.delete(input.requestId);
          throw error;
        }
      },
      onEvent(listener) {
        if (!scope.closed) listeners.add(listener);
        return () => { listeners.delete(listener); };
      },
      close: scope.closeConnection,
    };
  };

  const registration: ManagedDeepSeekHarnessProvider = {
    ...delegate,
    command: DEFAULT_COMMAND,
    async status(request) {
      if (!request.launch) {
        return { available: false, diagnostic: MISSING_LAUNCH };
      }
      return checkDshStatus(request.launch);
    },
    async connect(request) {
      if (disposed) {
        throw new Error("DeepSeek Harness provider has been disposed");
      }
      if (!request.launch) {
        throw new Error(MISSING_LAUNCH);
      }

      const resources = new Set<ConnectorResource>();
      const scope: ConnectionScope = {
        launch: request.launch,
        cwd: process.cwd(),
        env: {},
        resources,
        closed: false,
        // Newer SDKs may reuse the initial capability probe for discovery.
        catalogProbe: true,
      };
      scopes.add(scope);
      const pending = connectScope(scope, request);
      pendingConnects.add(pending);
      try {
        return await pending;
      } finally {
        pendingConnects.delete(pending);
      }
    },
    dispose() {
      if (disposePromise) {
        return disposePromise;
      }
      disposed = true;
      const scopesAtDispose = [...scopes];
      const pendingAtDispose = [...pendingConnects];
      for (const scope of scopesAtDispose) {
        scope.closed = true;
      }
      disposePromise = (async () => {
        const errors: unknown[] = [];
        const tracked = new Set<Promise<unknown>>();

        const waitForCleanup = async (
          operations: readonly Promise<unknown>[],
        ): Promise<void> => {
          const fresh = operations.filter((operation) => {
            if (tracked.has(operation)) {
              return false;
            }
            tracked.add(operation);
            return true;
          });
          const results = await Promise.allSettled(fresh);
          for (const result of results) {
            if (result.status === "rejected") {
              errors.push(result.reason);
            }
          }
        };

        await waitForCleanup(
          scopesAtDispose.map((scope) =>
            scope.closeConnection
              ? scope.closeConnection()
              : closeScopeResources(scope),
          ),
        );
        await Promise.allSettled(pendingAtDispose);

        while (true) {
          const lateClosing = [...scopes]
            .map((scope) => scope.closePromise ?? scope.resourceClosePromise)
            .filter((operation): operation is Promise<void> =>
              operation !== undefined,
            );
          const freshClosing = lateClosing.filter(
            (operation) => !tracked.has(operation),
          );
          if (freshClosing.length === 0) {
            break;
          }
          await waitForCleanup(freshClosing);
        }

        scopes.clear();
        for (const pending of pendingAtDispose) {
          pendingConnects.delete(pending);
        }
        if (errors.length === 1) {
          throw errors[0];
        }
        if (errors.length > 1) {
          throw new AggregateError(
            errors,
            "DeepSeek Harness provider dispose failed",
          );
        }
      })();
      return disposePromise;
    },
  };
  return registration;
}

export const createProvider = createDeepSeekHarnessProvider;

function replayNotice(reason: ReplayFailureReason): ProviderNotice {
  const descriptions: Record<ReplayFailureReason, string> = {
    missing: "Context restored, but chat history could not be displayed because its recovery log is missing.",
    corrupt: "Context restored, but chat history could not be displayed because its recovery log is damaged or incomplete.",
    unsupported: "Context restored, but chat history could not be displayed because it contains a format or content that cannot be restored yet.",
    limit: "Context restored, but chat history could not be displayed because it exceeds the recovery limit.",
    unavailable: "Context restored, but chat history could not be displayed because its recovery log could not be read.",
  };
  return {
    id: "deepseek-harness:history-unavailable",
    severity: "warning",
    title: "Chat history unavailable",
    description: descriptions[reason],
  };
}

function contextForInput(input: ProviderInput): InputContext {
  if (input.type === "session.open") {
    return {
      cwd: input.config.cwd,
      env: { ...input.config.env },
      ...(input.config.systemPrompt ? { systemPrompt: input.config.systemPrompt } : {}),
    };
  }
  if (input.type === "catalog" || input.type === "sessions") {
    return {
      cwd: input.cwd ?? process.cwd(),
      env: {},
      catalogProbe: input.type === "catalog",
    };
  }
  return {
    cwd: process.cwd(),
    env: {},
  };
}

function isCommandPrompt(input: ProviderInput): boolean {
  return (
    input.type === "session.prompt" && input.prompt.input.type === "command"
  );
}

function withoutUnsupportedCapabilities(
  capabilities: readonly string[],
): readonly string[] {
  return capabilities.filter(
    (capability) => capability !== COMMAND_CAPABILITY,
  );
}

function filterProviderEvent(event: ProviderEvent): ProviderEvent {
  if (event.type !== "session.opened") {
    return event;
  }
  return {
    ...event,
    capabilities: withoutUnsupportedCapabilities(event.capabilities),
  };
}

async function closeResources(
  resources: Set<ConnectorResource>,
): Promise<void> {
  const results = await Promise.allSettled(
    [...resources].map(async (resource) => {
      await resource.close(
        new Error("Paseo closed the DeepSeek Harness provider"),
      );
    }),
  );
  const errors = results
    .filter(
      (result): result is PromiseRejectedResult => result.status === "rejected",
    )
    .map((result) => result.reason);
  resources.clear();
  if (errors.length > 0) {
    throw new AggregateError(
      errors,
      "DeepSeek Harness child process cleanup failed",
    );
  }
}

async function withTimeout(
  promise: Promise<void>,
  timeoutMs: number,
  message: string,
): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), timeoutMs);
  });
  try {
    await Promise.race([promise, timeout]);
  } finally {
    if (timer) {
      clearTimeout(timer);
    }
  }
}

function validateOptions(options: DeepSeekHarnessProviderOptions): void {
  if (
    options.startupTimeoutMs !== undefined &&
    (!Number.isFinite(options.startupTimeoutMs) ||
      options.startupTimeoutMs <= 0)
  ) {
    throw new Error("DeepSeek Harness startupTimeoutMs must be positive");
  }
}
