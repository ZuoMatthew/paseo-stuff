import type { ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { realpath, stat } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { Readable, Writable } from "node:stream";
import { ndJsonStream, type AnyMessage } from "@agentclientprotocol/sdk";
import { spawnProcess, terminateProcess } from "@getpaseo/plugin/server";
import type {
  AcpStream,
  AcpStreamMessage,
} from "@getpaseo/plugin/server/acp";
import type {
  ProviderLaunch,
  ProviderStatus,
} from "@getpaseo/plugin/server/provider";
import { buildSessionReplay, type ReplayFailureReason, type ReplayTarget } from "./session-replay";
import { createStartupPatch, imageStartupRepair, type StartupPatch } from "./image-startup";
import {
  systemPromptBase,
  systemPromptPatch,
  type SystemPromptBase,
} from "./system-prompt";
import { resolveDshHome } from "./dsh-home";
import { createToolPresentation } from "./tool-presentation";
import { createPermissionPolicy } from "./permissions";
import { redactDiagnostic, redactErrorData } from "./diagnostics";

export { redactDiagnostic } from "./diagnostics";

// Minimum only, like the Paseo requirements range: newer DSH releases are
// accepted, and ACP behaviour is chosen from the capabilities DSH advertises.
// Add an exclusion only for a release known to be incompatible.
export const MINIMUM_DSH_VERSION = "0.1.5-rc.1";

const VERSION_PROBE_TIMEOUT_MS = 5_000;
const STARTUP_TIMEOUT_MS = 5_000;
const SHUTDOWN_SIGNAL_TIMEOUT_MS = 1_000;
const DIAGNOSTIC_LIMIT = 1_600;
const STDERR_CAPTURE_LIMIT = 8_192;
const CONFIG_DUMP_LIMIT = 256 * 1024;
const MAX_PROBE_CACHE_ENTRIES = 32;
const PROBE_CACHE_MS = 30_000;
const probeCache = new Map<string, {
  expires: number;
  version?: string;
  config?: InspectedConfig;
}>();

/** What one `--dump-config` run tells the launch: the image repair and the system-prompt row. */
interface InspectedConfig {
  repair: string | undefined;
  systemPrompt: SystemPromptBase;
}
const REASONING_EFFORT_ID = "reasoning_effort";
const PROVIDER_DEFAULT_ID = "__dsh_provider_default__";

/**
 * How long a `session/new` success response is held for the follow-up
 * `session/update`/`config_option_update` that some DSH providers emit
 * immediately afterwards, before it is handed to Paseo.
 *
 * Providers that register asynchronously (dsh-workbuddy-bridge reads the
 * desktop sign-in, then fetches a roster) are absent from the `session/new`
 * result but present in a `config_option_update` that arrives ~1-2ms later on
 * a warm machine, and later still on a cold one. Paseo builds its provider
 * catalog from the `session/new` result alone and does not reread that later
 * notification, so without this merge those models never reach the picker even
 * though DSH reports them.
 *
 * Wait for the entire bounded discovery window: neither unrelated frames nor
 * early incomplete snapshots establish that asynchronous providers are ready.
 *
 * Not applied by `createAcpCompatibilityStream` unless a caller opts in — see
 * {@link AcpCompatibilityOptions.configMergeLimitMs}.
 */
const DEFAULT_CONFIG_MERGE_LIMIT_MS = 1_000;

export interface AcpCompatibilityOptions {
  /**
   * Bounded catalog discovery window in milliseconds. `0` (the default)
   * disables merging, as required for real sessions.
   */
  configMergeLimitMs?: number;
  /**
   * Offer the session-scoped "always allow" choice. On by default; the daemon
   * disables it with `DSH_DISABLE_ALLOW_ALWAYS=1`.
   */
  allowAlways?: boolean;
}

export interface ConnectorResource {
  close(reason?: unknown): Promise<void>;
}

export interface DshConnectorContext {
  /** Executable, argument prefix and complete environment resolved by the daemon. */
  launch: ProviderLaunch;
  cwd: string;
  /** Session variables, applied over the launch environment. */
  env: Readonly<Record<string, string>>;
  resources: Set<ConnectorResource>;
  isClosed?: () => boolean;
  onReplayFailure?: (reason: ReplayFailureReason) => void;
  /** Paseo's system prompt for the session being opened, applied as DSH's persona suffix. */
  systemPrompt?: string;
  /** This stream is a catalog probe, or an initial probe that may be reused for one. */
  catalogProbe?: boolean;
}

export interface AcpStreamOwner {
  close(reason?: unknown): Promise<void>;
  onFailure(listener: (error: Error) => void): () => void;
}

export interface ManagedAcpStream extends AcpStream {
  close(reason?: unknown): Promise<void>;
  fail(error: unknown): void;
}

type ProtocolState =
  | "awaiting-initialize"
  | "awaiting-initialize-response"
  | "initialized"
  | "closed";

type PersistenceMode = "none" | "resume" | "native-load";

interface RecordValue {
  [key: string]: unknown;
}

export function assertSupportedNodeVersion(version = process.versions.node): void {
  const match = /^(\d+)\.(\d+)\.(\d+)/.exec(version);
  const major = Number(match?.[1]);
  const minor = Number(match?.[2]);
  if (!match || major < 22 || (major === 22 && minor < 19)) {
    throw new Error(
      "DeepSeek Harness requires Node.js 22.19.0 or newer; the daemon runtime reported " +
        version,
    );
  }
}

export function extractDshVersion(output: string): string | undefined {
  // Keep prerelease and build metadata so diagnostics show the exact version.
  return /(?:^|[^0-9A-Za-z.+_-])([0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?)(?=$|[^0-9A-Za-z.+_-])/.exec(
    output,
  )?.[1];
}

export function isSupportedDshVersion(version: string | undefined): boolean {
  if (version === undefined) return false;
  const parsed = parseSemver(version);
  const minimum = parseSemver(MINIMUM_DSH_VERSION);
  return parsed !== undefined && minimum !== undefined && compareSemver(parsed, minimum) >= 0;
}

interface Semver {
  core: [bigint, bigint, bigint];
  prerelease: string[];
}

export function parseSemver(version: string): Semver | undefined {
  const match = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/.exec(version);
  if (!match) return undefined;
  return {
    core: [BigInt(match[1]), BigInt(match[2]), BigInt(match[3])],
    prerelease: match[4]?.split(".") ?? [],
  };
}

/** Semantic Versioning 2.0 precedence; build metadata is ignored. */
export function compareSemver(a: Semver, b: Semver): number {
  for (let i = 0; i < 3; i++) {
    if (a.core[i] !== b.core[i]) return a.core[i] < b.core[i] ? -1 : 1;
  }
  if (a.prerelease.length === 0 || b.prerelease.length === 0) {
    return b.prerelease.length - a.prerelease.length;
  }
  for (let i = 0; i < Math.max(a.prerelease.length, b.prerelease.length); i++) {
    const x = a.prerelease[i];
    const y = b.prerelease[i];
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    if (x === y) continue;
    const xNumeric = /^\d+$/.test(x);
    const yNumeric = /^\d+$/.test(y);
    if (xNumeric && yNumeric) {
      const left = BigInt(x);
      const right = BigInt(y);
      return left < right ? -1 : left > right ? 1 : 0;
    }
    if (xNumeric !== yNumeric) return xNumeric ? -1 : 1;
    return x < y ? -1 : 1;
  }
  return 0;
}

async function fileStamp(path: string) {
  try {
    const info = await stat(path, { bigint: true });
    return [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].join(":");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

async function cachedProbes(launch: ProviderLaunch, cwd: string, env: Record<string, string>) {
  const { command, args } = launch;
  // Custom launchers and additional overlays may read arbitrary inputs.
  // Cache the stock ACP launch and the equivalent Node script invocation.
  if (!isAbsolute(command) || /\.(?:cmd|bat)$/i.test(command)) return;
  const script = command === process.execPath && args.length === 3 && isAbsolute(args[0]) ? args[0] : undefined;
  const flags = script ? args.slice(1) : args;
  if (flags.length !== 2 || flags[0] !== "--profile" || flags[1] !== "acp") return;

  const home = resolveDshHome(env.DSH_HOME, cwd, process.platform === "win32" ? env.USERPROFILE : env.HOME);
  const profile = join(home, "profiles", "acp");
  try {
    const paths = [
      join(home, "cordis.patch.yml"), join(home, "settings.yaml"), join(home, ".env"),
      join(profile, "package.json"), join(profile, "cordis.patch.yml"),
      join(profile, "pnpm-lock.yaml"), join(profile, "node_modules"), join(cwd, ".env"),
    ];
    const [executable, workingDirectory, ...config] = await Promise.all([
      realpath(command), realpath(cwd), ...paths.map(fileStamp),
    ]);
    const [binary, entry] = await Promise.all([fileStamp(executable), script && fileStamp(script)]);
    if (binary === null || entry === null) return;
    const key = createHash("sha256").update(JSON.stringify([
      command, executable, binary, args, entry, cwd, workingDirectory, home, config,
      Object.keys(env).sort().map((name) => [name, env[name]]),
    ])).digest("hex");
    const now = performance.now();
    const cached = probeCache.get(key);
    if (cached && cached.expires > now) {
      probeCache.delete(key);
      probeCache.set(key, cached);
      return cached;
    }
    const result = { expires: now + PROBE_CACHE_MS };
    probeCache.set(key, result);
    if (probeCache.size > MAX_PROBE_CACHE_ENTRIES) probeCache.delete(probeCache.keys().next().value!);
    return result;
  } catch {
    // Preserve the actual subprocess diagnostics if metadata is unavailable.
    return undefined;
  }
}

function dshLauncherArgs(args: readonly string[]): readonly string[] {
  const profile = args.findIndex((arg) => arg === "--profile" || arg.startsWith("--profile="));
  if (profile === -1) return args;
  const separator = args.indexOf("--", profile + (args[profile] === "--profile" ? 2 : 1));
  return separator === -1 ? args : args.slice(0, separator);
}

export async function createDshAcpStream(
  context: DshConnectorContext,
): Promise<ManagedAcpStream> {
  assertSupportedNodeVersion();
  assertConnectorOpen(context, "before starting");

  const cwd = context.cwd || process.cwd();
  const env = launchEnvironment({ ...context.launch.env, ...context.env }, cwd);
  const { command, args } = context.launch;

  const probes = await cachedProbes(context.launch, cwd, env);
  const version = await probeDshVersion(context.launch, cwd, env, context, probes);
  assertConnectorOpen(context, "after version probe");
  const launcherArgs = dshLauncherArgs(args);
  const startupArgs = [...launcherArgs];
  const startupPatches: StartupPatch[] = [];
  const closeStartupPatches = async () => {
    const results = await Promise.allSettled(startupPatches.map(async (patch) => {
      await patch.close();
      context.resources.delete(patch);
    }));
    const errors = results.flatMap((result) => result.status === "rejected" ? [result.reason] : []);
    if (errors.length) throw new AggregateError(errors, "DeepSeek Harness startup patch cleanup failed");
  };
  const instructions = context.systemPrompt?.trim() ? context.systemPrompt : undefined;
  const imageRepairs = compareSemver(parseSemver(version)!, parseSemver("0.2.1-rc.5")!) >= 0;
  // A prompt overlay copies the whole row, so use the current profile rather than cached config.
  const inspected = imageRepairs || instructions
    ? await inspectConfig(context, cwd, env, instructions ? undefined : probes)
    : undefined;
  const base = inspected?.systemPrompt ?? { error: "its configuration could not be read (dsh --dump-config failed)" };
  if (instructions && "error" in base) {
    throw new Error(
      "DeepSeek Harness cannot apply Paseo system instructions because " + base.error +
        "; the session was not started.",
    );
  }
  try {
    if (imageRepairs && inspected?.repair) {
      assertConnectorOpen(context, "after config inspection");
      const patch = await createStartupPatch(inspected.repair, "image");
      startupPatches.push(patch);
      await registerConnectorResource(context, patch, "image startup patch");
      startupArgs.push("--patch", patch.path);
    }
    if (instructions && "config" in base) {
      assertConnectorOpen(context, "after config inspection");
      const patch = await createStartupPatch(systemPromptPatch(base.config, instructions), "system-prompt");
      startupPatches.push(patch);
      await registerConnectorResource(context, patch, "system prompt patch");
      startupArgs.push("--patch", patch.path);
    }
    assertConnectorOpen(context, "before ACP startup");
  } catch (error) {
    await closeStartupPatches().catch(() => undefined);
    throw error;
  }

  let child: ChildProcess;
  try {
    child = spawnProcess(command, [...startupArgs, ...args.slice(launcherArgs.length)], { cwd, env, stdio: "pipe" });
  } catch (error) {
    await closeStartupPatches().catch(() => undefined);
    throw error;
  }
  const stderr = new BoundedCapture(STDERR_CAPTURE_LIMIT);
  const childOwner = new ChildProcessOwner(child, command, () => diagnosticSuffix(stderr.value, env));
  const owner: AcpStreamOwner = {
    onFailure: (listener) => childOwner.onFailure(listener),
    async close(reason) {
      try { await childOwner.close(reason); }
      finally { await closeStartupPatches(); }
    },
  };
  if (!child.stdin || !child.stdout || !child.stderr) {
    const startupError = new Error(
      "DeepSeek Harness ACP could not acquire piped stdio for executable " +
        command,
    );
    await owner.close(startupError).catch(() => undefined);
    throw startupError;
  }

  child.stderr.on("data", (chunk: unknown) => stderr.append(chunk));

  const raw = ndJsonStream(
    Writable.toWeb(child.stdin),
    Readable.toWeb(child.stdout),
  ) as unknown as AcpStream;
  let resource: ConnectorResource | undefined;
  const managed = createAcpCompatibilityStream(raw, owner, () => {
    if (resource) {
      context.resources.delete(resource);
    }
  }, env, context.onReplayFailure, {
    ...(context.catalogProbe ? { configMergeLimitMs: DEFAULT_CONFIG_MERGE_LIMIT_MS } : {}),
    allowAlways: env.DSH_DISABLE_ALLOW_ALWAYS !== "1",
  });
  resource = {
    close: (reason) => managed.close(reason),
  };

  try {
    await registerConnectorResource(context, resource, "ACP startup");
    await waitForChildSpawn(child);
    if (childOwner.hasExited) {
      throw new Error(
        "DeepSeek Harness ACP exited during startup." +
          diagnosticSuffix(stderr.value, env),
      );
    }
    return managed;
  } catch {
    const startupError = new Error(
      "DeepSeek Harness ACP failed to start " +
        command +
        "." +
        diagnosticSuffix(stderr.value, env),
      );
    await managed.close(startupError).catch(() => undefined);
    throw startupError;
  }
}

export function createAcpCompatibilityStream(
  source: AcpStream,
  owner: AcpStreamOwner,
  onClosed: () => void = () => undefined,
  replayEnv?: Readonly<Record<string, string | undefined>>,
  onReplayFailure?: (reason: ReplayFailureReason) => void,
  options: AcpCompatibilityOptions = {},
): ManagedAcpStream {
  const mergeLimitMs = options.configMergeLimitMs ?? 0;
  const reader = source.readable.getReader();
  const writer = source.writable.getWriter();
  const presentation = createToolPresentation();
  const permissions = createPermissionPolicy({
    enabled: options.allowAlways ?? true,
    toolName: (toolCallId) => presentation.toolName(toolCallId),
  });

  let state: ProtocolState = "awaiting-initialize";
  let persistenceMode: PersistenceMode = "none";
  let initializeId: string | number | null | undefined;
  let readableController:
    | ReadableStreamDefaultController<AcpStreamMessage>
    | undefined;
  let failed = false;
  let closePromise: Promise<void> | undefined;
  const pendingLoads = new Map<string | number | null, ReplayTarget>();
  const pendingConfigRequests = new Map<string | number | null, {
    method: string;
    sessionId?: string;
  }>();
  const providerDefaultIds = new Map<string, string>();
  /**
   * Frames the source has yielded and `pull` has not delivered yet.
   *
   * A single pump owns `reader.read()`; `pull` and the merge wait only consume
   * from here. That keeps the read result with exactly one holder, so a bounded
   * wait that gives up cannot strand a frame inside an abandoned promise.
   */
  const inbox: AcpStreamMessage[] = [];
  /** Frames already taken from `inbox` while a merge held one response back. */
  const mergeBuffer: AcpStreamMessage[] = [];
  /** Whether this connection's catalog-forming session has been merged already. */
  let mergedSessionOpen = false;
  let inboxEnded = false;
  let pump: Promise<void> | undefined;
  /**
   * Everyone waiting for the inbox to change.
   *
   * A set rather than a single slot: a pull and a bounded merge wait can both
   * be outstanding, and one of them overwriting the other's resolver would
   * leave a frame in `inbox` with nobody left to take it.
   */
  const inboxWaiters = new Set<() => void>();

  const unsubscribeFailure = owner.onFailure((error) => {
    fail(error);
  });

  const notifyInbox = (): void => {
    const waiters = [...inboxWaiters];
    inboxWaiters.clear();
    for (const resume of waiters) resume();
  };

  /** Read through a function so control-flow narrowing cannot go stale. */
  const isClosed = (): boolean => state === "closed";

  /**
   * Keep draining the source into `inbox` until it ends or the stream closes.
   *
   * Reading ahead by exactly one frame is deliberate: it is the smallest
   * amount that lets `pull` answer immediately when a frame is already
   * buffered, and it never grows without bound because a pull is always
   * outstanding while the consumer wants data.
   */
  const pumpOnce = async (): Promise<void> => {
    try {
      while (!isClosed() && inbox.length < 1) {
        const outcome = await reader.read();
        if (outcome.done) {
          inboxEnded = true;
          break;
        }
        inbox.push(outcome.value as AcpStreamMessage);
        notifyInbox();
      }
    } catch (error) {
      fail(error);
    } finally {
      pump = undefined;
      notifyInbox();
    }
  };

  const ensurePump = (): void => {
    if (pump !== undefined || inboxEnded || isClosed()) return;
    pump = pumpOnce();
  };

  /** Next frame from the agent, or `undefined` once the source has ended. */
  const readNext = async (): Promise<AcpStreamMessage | undefined> => {
    while (true) {
      const queued = inbox.shift();
      if (queued !== undefined) {
        ensurePump();
        return queued;
      }
      if (inboxEnded || isClosed()) return undefined;
      ensurePump();
      await new Promise<void>((resolve) => {
        inboxWaiters.add(resolve);
      });
    }
  };

  /**
   * Resolve once `inbox` is non-empty or the source ended; `false` on timeout.
   *
   * Waiting never consumes a frame, so a bounded wait that gives up leaves the
   * frame in `inbox` for the next `pull` instead of stranding it in an
   * abandoned promise.
   */
  const waitForFrame = async (timeoutMs: number): Promise<boolean> => {
    if (inbox.length > 0 || inboxEnded || state === "closed") return true;
    if (timeoutMs <= 0) return false;
    ensurePump();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let wake: (() => void) | undefined;
    const changed = new Promise<true>((resolve) => {
      wake = () => resolve(true);
      inboxWaiters.add(wake);
    });
    const timeout = new Promise<false>((resolve) => {
      timer = setTimeout(() => resolve(false), timeoutMs);
      timer.unref?.();
    });
    try {
      return await Promise.race([changed, timeout]);
    } finally {
      if (timer) clearTimeout(timer);
      // Leaving this waiter registered would keep resolving a dead promise.
      if (wake) inboxWaiters.delete(wake);
    }
  };

  /**
   * Hold a `session/new` success response until the follow-up config update
   * lands, folding that update's model list into the response Paseo reads.
   *
   * Paseo derives its provider catalog from this response alone and ignores a
   * later `config_option_update`, so a provider that registers asynchronously
   * after the session opens (dsh-workbuddy-bridge) is otherwise invisible in
   * the picker. Bounded by the configured discovery window; frames that arrive
   * during the wait are set aside in `mergeBuffer` and delivered afterwards in
   * their original order, through the same path as any other frame.
   */
  const holdSessionOpenForConfig = async (
    message: AcpStreamMessage,
  ): Promise<AcpStreamMessage> => {
    if (!isResponseFrame(message) || hasOwn(message, "error")) return message;
    const request = pendingConfigRequests.get(message.id);
    if (request?.method !== "session/new") return message;
    const result = message.result;
    if (!isRecord(result) || typeof result.sessionId !== "string") return message;
    if (!Array.isArray(result.configOptions)) return message;
    // Real sessions bypass this wait; catalog probes use a bounded window.
    if (mergeLimitMs <= 0) return message;
    // Discovery creates one session; never delay subsequent opens on the stream.
    if (mergedSessionOpen) return message;
    mergedSessionOpen = true;

    const sessionId = result.sessionId;
    const overallDeadline = Date.now() + mergeLimitMs;
    let configOptions: unknown[] = result.configOptions;
    let folded = false;
    while (Date.now() < overallDeadline) {
      const remaining = Math.max(0, overallDeadline - Date.now());
      if (!(await waitForFrame(remaining))) break;
      if (state === "closed") return message;

      let progressed = false;
      while (inbox.length > 0) {
        const head = inbox.shift() as AcpStreamMessage;
        const options = configUpdateFor(head, sessionId);
        if (options === undefined) {
          mergeBuffer.push(head);
        } else {
          configOptions = options;
          folded = true;
        }
        progressed = true;
      }
      if (!progressed) break;
    }
    if (!folded) return message;

    return {
      ...message,
      result: { ...result, configOptions },
    } as AcpStreamMessage;
  };

  /**
   * The config options carried by a `config_option_update` for `sessionId`,
   * or `undefined` for any other frame.
   */
  const configUpdateFor = (
    message: AcpStreamMessage,
    sessionId: string,
  ): unknown[] | undefined => {
    if (!isNotificationFrame(message) || message.method !== "session/update") return undefined;
    const params = (message as RecordValue).params;
    if (!isRecord(params) || params.sessionId !== sessionId) return undefined;
    const update = params.update;
    if (!isRecord(update) || update.sessionUpdate !== "config_option_update") return undefined;
    return Array.isArray(update.configOptions) ? update.configOptions : undefined;
  };

  const close = (reason?: unknown): Promise<void> => {
    if (closePromise) {
      return closePromise;
    }
    state = "closed";
    pendingLoads.clear();
    pendingConfigRequests.clear();
    providerDefaultIds.clear();
    presentation.reset();
    permissions.reset();
    mergeBuffer.length = 0;
    // Release any wait that would otherwise outlive the stream.
    notifyInbox();
    closePromise = (async () => {
      const results = await Promise.allSettled([
        reader.cancel(reason),
        writer.abort(reason),
        owner.close(reason),
      ]);
      unsubscribeFailure();
      onClosed();

      const ownerResult = results[2];
      if (ownerResult.status === "rejected") {
        throw asError(ownerResult.reason);
      }
    })();
    return closePromise;
  };

  function fail(error: unknown): void {
    if (state === "closed") {
      return;
    }
    failed = true;
    state = "closed";
    const original = asError(error);
    const message = redactDiagnostic(original.message, replayEnv);
    const normalized = original.message === message ? original : new Error(message);
    try {
      readableController?.error(normalized);
    } catch {
      // The stream may already have been terminated by its consumer.
    }
    void close(normalized).catch(() => undefined);
  }

  /**
   * Deliver one source frame to the consumer, running replay and translation.
   *
   * Every frame reaches the consumer through here — whether it came straight
   * from the pump, out of `mergeBuffer`, or was held back while a session-open
   * response was being merged — so a buffered frame can never skip the
   * `pendingLoads` replay handling that a direct one receives.
   *
   * Returns whether the consumer received a frame. A permission the policy
   * answers itself is consumed here and produces none, so `pull` keeps reading
   * instead of waiting for a re-schedule it may not get.
   */
  const deliver = async (
    controller: ReadableStreamDefaultController<AcpStreamMessage>,
    raw: AcpStreamMessage,
  ): Promise<boolean> => {
    const message = assertAcpStreamMessage(raw as AnyMessage);
    if (isResponseFrame(message)) {
      const load = pendingLoads.get(message.id);
      pendingLoads.delete(message.id);
      if (load && replayEnv && !hasOwn(message, "error")) {
        // Paseo must receive history before the translated load resolves.
        const replay = await buildSessionReplay(load, replayEnv);
        if (state === "closed") return false;
        for (const frame of replay.frames) controller.enqueue(transformInbound(frame));
        if (replay.failure) onReplayFailure?.(replay.failure);
      }
    }
    const merged = await holdSessionOpenForConfig(message);
    if (state === "closed") return false;
    const decision = permissions.intercept(transformInbound(merged));
    if ("answer" in decision) {
      // This session already grants the same operation, so DSH gets its own
      // approval without the client asking again.
      await writer.write(decision.answer);
      return false;
    }
    controller.enqueue(decision.forward);
    return true;
  };

  const readable = new ReadableStream<AcpStreamMessage>({
    start(controller) {
      readableController = controller;
    },
    async pull(controller) {
      try {
        while (state !== "closed") {
          const next = mergeBuffer.shift() ?? (await readNext());
          if (next === undefined) {
            await close(new Error("DeepSeek Harness ACP stdio reached EOF"));
            if (!failed) {
              controller.close();
            }
            return;
          }
          if (await deliver(controller, next)) return;
        }
      } catch (error) {
        fail(error);
      }
    },
    cancel(reason) {
      return close(reason);
    },
  });

  const writable = new WritableStream<AcpStreamMessage>({
    async write(input) {
      try {
        const message = assertAcpStreamMessage(input);
        await writer.write(transformOutbound(message));
      } catch (error) {
        fail(error);
        throw error;
      }
    },
    close() {
      return close(new Error("DeepSeek Harness ACP stdio writable closed"));
    },
    abort(reason) {
      return close(reason);
    },
  });

  return {
    readable,
    writable,
    close,
    fail,
  };

  function transformOutbound(message: AcpStreamMessage): AcpStreamMessage {
    if (state === "closed") {
      throw new Error("DeepSeek Harness ACP stream is closed");
    }

    if (state === "awaiting-initialize") {
      if (!isRequestFrame(message) || message.method !== "initialize") {
        throw new Error(
          "DeepSeek Harness ACP received a non-initialize frame before initialization",
        );
      }
      initializeId = message.id;
      state = "awaiting-initialize-response";
      return message;
    }

    if (state === "awaiting-initialize-response") {
      throw new Error(
        "DeepSeek Harness ACP received an outbound frame before initialize completed",
      );
    }

    const messageRecord = message as unknown as RecordValue;
    if (messageRecord.method === "initialize") {
      throw new Error(
        "DeepSeek Harness ACP received a duplicate initialize request",
      );
    }

    if (messageRecord.method !== "session/load") {
      return permissions.resolve(trackConfigRequest(message));
    }

    if (persistenceMode === "native-load") {
      return trackConfigRequest(message);
    }
    if (persistenceMode !== "resume") {
      throw new Error(
        "DeepSeek Harness ACP cannot translate session/load because the peer did not advertise session/resume",
      );
    }
    if (
      !isRequestFrame(message) ||
      !isLoadSessionParams(messageRecord.params)
    ) {
      throw new Error(
        "DeepSeek Harness ACP received an invalid session/load request",
      );
    }

    pendingLoads.set(message.id, {
      sessionId: messageRecord.params.sessionId,
      cwd: messageRecord.params.cwd,
    });
    return trackConfigRequest({
      ...message,
      method: "session/resume",
    } as AcpStreamMessage);
  }

  function transformInbound(message: AcpStreamMessage): AcpStreamMessage {
    if (state === "awaiting-initialize-response") {
      if (!isResponseFrame(message) || message.id !== initializeId) {
        throw new Error(
          "DeepSeek Harness ACP received an unexpected frame while waiting for initialize",
        );
      }

      state = "initialized";
      if (hasOwn(message, "error")) {
        return redactResponseError(message);
      }
      return projectInitializeCapabilities(message);
    }

    if (state === "awaiting-initialize") {
      throw new Error(
        "DeepSeek Harness ACP received a frame before the initialize request",
      );
    }
    if (state === "closed") {
      throw new Error("DeepSeek Harness ACP stream is closed");
    }

    return presentation.project(
      projectToolOutput(projectThoughtMessageId(projectSessionConfig(redactResponseError(message)))),
    );
  }

  function redactResponseError(message: AcpStreamMessage): AcpStreamMessage {
    if (!("error" in message)) return message;
    const error = redactErrorData(message.error, replayEnv);
    return error === message.error ? message : { ...message, error } as AcpStreamMessage;
  }

  function trackConfigRequest(message: AcpStreamMessage): AcpStreamMessage {
    if (!isRequestFrame(message)) return message;
    const { method } = message;
    const params = (message as RecordValue).params;
    if (method === "session/new") {
      pendingConfigRequests.set(message.id, { method });
      return message;
    }
    if (method !== "session/load" && method !== "session/resume" &&
        method !== "session/set_config_option" && method !== "session/close") {
      return message;
    }
    if (!isRecord(params) || typeof params.sessionId !== "string") return message;

    pendingConfigRequests.set(message.id, { method, sessionId: params.sessionId });
    const alias = providerDefaultIds.get(params.sessionId);
    if (method === "session/set_config_option" && params.configId === REASONING_EFFORT_ID &&
        alias !== undefined && params.value === alias) {
      return { ...message, params: { ...params, value: "" } } as AcpStreamMessage;
    }
    return message;
  }

  function projectSessionConfig(message: AcpStreamMessage): AcpStreamMessage {
    if (isResponseFrame(message)) {
      const request = pendingConfigRequests.get(message.id);
      pendingConfigRequests.delete(message.id);
      if (!request || !isRecord(message.result)) return message;
      const { result } = message;
      const sessionId = request.method === "session/new" ? result.sessionId : request.sessionId;
      if (typeof sessionId !== "string") return message;

      if (request.method === "session/set_config_option" && !Array.isArray(result.configOptions)) return message;
      if (request.method === "session/close" || !Array.isArray(result.configOptions)) {
        providerDefaultIds.delete(sessionId);
        return message;
      }
      const configOptions = projectReasoningOptions(sessionId, result.configOptions);
      return configOptions === result.configOptions ? message :
        { ...message, result: { ...result, configOptions } } as AcpStreamMessage;
    }

    if (!isNotificationFrame(message) || message.method !== "session/update" ||
        !isRecord(message.params)) return message;
    const { sessionId, update } = message.params;
    if (typeof sessionId !== "string" || !isRecord(update) ||
        update.sessionUpdate !== "config_option_update" ||
        !Array.isArray(update.configOptions)) return message;

    const configOptions = projectReasoningOptions(sessionId, update.configOptions);
    return configOptions === update.configOptions ? message :
      { ...message, params: { ...message.params, update: { ...update, configOptions } } } as AcpStreamMessage;
  }

  function projectReasoningOptions(sessionId: string, configOptions: unknown[]): unknown[] {
    // Each configuration frame is a complete snapshot. A model switch can
    // remove the default or introduce a real value that matches its old ID.
    providerDefaultIds.delete(sessionId);
    const index = configOptions.findIndex((option) =>
      isRecord(option) && option.id === REASONING_EFFORT_ID && option.type === "select",
    );
    const control = configOptions[index];
    if (!isRecord(control) || !Array.isArray(control.options)) return configOptions;

    const values = new Set<string>();
    for (const option of control.options) {
      for (const entry of isOptionGroup(option) ? option.options : [option]) {
        if (isRecord(entry) && typeof entry.value === "string") values.add(entry.value);
      }
    }
    if (!values.has("")) return configOptions;
    // Treat an unlisted current value as occupied as well.
    if (typeof control.currentValue === "string") values.add(control.currentValue);
    let alias = PROVIDER_DEFAULT_ID;
    for (let suffix = 1; values.has(alias); suffix++) {
      alias = PROVIDER_DEFAULT_ID + "_" + suffix;
    }
    providerDefaultIds.set(sessionId, alias);

    const project = (entry: unknown) =>
      isRecord(entry) && entry.value === "" ? { ...entry, value: alias } : entry;
    return configOptions.with(index, {
      ...control,
      ...(control.currentValue === "" ? { currentValue: alias } : {}),
      options: control.options.map((option) =>
        isOptionGroup(option) ? { ...option, options: option.options.map(project) } : project(option),
      ),
    });
  }

  function projectInitializeCapabilities(
    message: AcpStreamMessage,
  ): AcpStreamMessage {
    const messageRecord = message as unknown as RecordValue;
    if (!isRecord(messageRecord.result)) {
      throw new Error(
        "DeepSeek Harness ACP initialize succeeded without an object result",
      );
    }

    const result = messageRecord.result;
    const capabilitiesValue = result.agentCapabilities;
    if (capabilitiesValue === undefined) {
      persistenceMode = "none";
      return message;
    }
    if (!isRecord(capabilitiesValue)) {
      throw new Error(
        "DeepSeek Harness ACP initialize returned invalid agentCapabilities",
      );
    }

    const hasLoad = validateLoadCapability(capabilitiesValue);
    const sessionCapabilitiesValue = capabilitiesValue.sessionCapabilities;
    if (
      sessionCapabilitiesValue !== undefined &&
      sessionCapabilitiesValue !== null &&
      !isRecord(sessionCapabilitiesValue)
    ) {
      throw new Error(
        "DeepSeek Harness ACP initialize returned invalid sessionCapabilities",
      );
    }

    const resumeValue =
      isRecord(sessionCapabilitiesValue) &&
      hasOwn(sessionCapabilitiesValue, "resume")
        ? sessionCapabilitiesValue.resume
        : undefined;
    if (
      resumeValue !== undefined &&
      resumeValue !== null &&
      !isRecord(resumeValue)
    ) {
      throw new Error(
        "DeepSeek Harness ACP initialize returned invalid session/resume capability",
      );
    }

    if (hasLoad) {
      persistenceMode = "native-load";
      return message;
    }
    if (isRecord(resumeValue)) {
      persistenceMode = "resume";
      return {
        ...message,
        result: {
          ...result,
          agentCapabilities: {
            ...capabilitiesValue,
            loadSession: true,
          },
        },
      } as AcpStreamMessage;
    }

    persistenceMode = "none";
    return message;
  }
}

function projectThoughtMessageId(message: AcpStreamMessage): AcpStreamMessage {
  const params = (message as unknown as RecordValue).params;
  if (
    !isNotificationFrame(message) ||
    message.method !== "session/update" ||
    !isRecord(params) ||
    !isRecord(params.update)
  ) {
    return message;
  }
  const update = params.update;
  if (
    update.sessionUpdate !== "agent_thought_chunk" ||
    typeof update.messageId !== "string" ||
    update.messageId.length === 0
  ) {
    return message;
  }

  // dsh-acp sends a message's thought and answer chunks with one messageId;
  // ACP treats that as one message, so Paseo merges the two buffers. Remove
  // once DSH sends distinct IDs:
  // https://github.com/deepseek-ai/deepseek-harness/discussions/8235
  // ACP IDs are strings, not UUID-only. Keep the answer's native ID untouched.
  // Paseo 0.14 already keys chunk IDs by kind (getpaseo/paseo#7272); there the
  // suffix only renames the reasoning row and stays harmless, so keep it for 0.11-0.13.
  return {
    ...message,
    params: {
      ...params,
      update: { ...update, messageId: update.messageId + ":thought" },
    },
  } as AcpStreamMessage;
}

function projectToolOutput(message: AcpStreamMessage): AcpStreamMessage {
  const messageRecord = message as unknown as RecordValue;
  const paramsValue = messageRecord.params;
  if (
    !isNotificationFrame(message) ||
    messageRecord.method !== "session/update" ||
    !isRecord(paramsValue) ||
    !isRecord(paramsValue.update)
  ) {
    return message;
  }

  const params = paramsValue;
  const updateValue = params.update;
  if (!isRecord(updateValue)) {
    return message;
  }
  const update = updateValue;
  if (
    update.sessionUpdate !== "tool_call" &&
    update.sessionUpdate !== "tool_call_update"
  ) {
    return message;
  }
  if (!Array.isArray(update.content)) {
    return message;
  }
  if (hasOwn(update, "rawOutput") && update.rawOutput !== undefined) {
    return message;
  }

  return {
    ...message,
    params: {
      ...params,
      update: {
        ...update,
        rawOutput: {
          content: update.content,
        },
      },
    },
  } as AcpStreamMessage;
}

function assertAcpStreamMessage(value: AnyMessage): AcpStreamMessage {
  if (!isRecord(value) || value.jsonrpc !== "2.0") {
    throw new Error("DeepSeek Harness ACP received an invalid JSON-RPC frame");
  }
  const record = value as unknown as RecordValue;

  const hasMethod = hasOwn(record, "method");
  const hasId = hasOwn(record, "id");
  const hasResult = hasOwn(record, "result");
  const hasError = hasOwn(record, "error");

  if (hasMethod) {
    if (typeof record.method !== "string" || record.method.length === 0) {
      throw new Error("DeepSeek Harness ACP received an invalid RPC method");
    }
    if (hasId && !isRpcId(record.id)) {
      throw new Error("DeepSeek Harness ACP received an invalid RPC id");
    }
    if (hasResult || hasError) {
      throw new Error("DeepSeek Harness ACP received a mixed RPC frame");
    }
    return value as unknown as AcpStreamMessage;
  }

  if (!hasId || !isRpcId(record.id)) {
    throw new Error("DeepSeek Harness ACP received an invalid RPC response id");
  }
  if (hasResult === hasError) {
    throw new Error("DeepSeek Harness ACP received an invalid RPC response");
  }
  if (hasError && !isRpcError(record.error)) {
    throw new Error("DeepSeek Harness ACP received an invalid RPC error");
  }
  return value as unknown as AcpStreamMessage;
}

function isRequestFrame(
  value: AcpStreamMessage,
): value is AcpStreamMessage & {
  method: string;
  id: string | number | null;
} {
  const record = value as unknown as RecordValue;
  return (
    isRecord(record) &&
    hasOwn(record, "method") &&
    hasOwn(record, "id") &&
    typeof record.method === "string" &&
    isRpcId(record.id)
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

function isResponseFrame(
  value: AcpStreamMessage,
): value is AcpStreamMessage & {
  id: string | number | null;
  result?: unknown;
  error?: unknown;
} {
  const record = value as unknown as RecordValue;
  return (
    isRecord(record) &&
    !hasOwn(record, "method") &&
    hasOwn(record, "id") &&
    isRpcId(record.id) &&
    hasOwn(record, "result") !== hasOwn(record, "error")
  );
}

function isLoadSessionParams(value: unknown): value is RecordValue & ReplayTarget {
  return (
    isRecord(value) &&
    typeof value.sessionId === "string" &&
    typeof value.cwd === "string" &&
    Array.isArray(value.mcpServers)
  );
}

function validateLoadCapability(capabilities: RecordValue): boolean {
  if (
    hasOwn(capabilities, "loadSession") &&
    capabilities.loadSession !== undefined &&
    typeof capabilities.loadSession !== "boolean"
  ) {
    throw new Error(
      "DeepSeek Harness ACP initialize returned invalid loadSession capability",
    );
  }
  return capabilities.loadSession === true;
}

function isRpcId(value: unknown): value is string | number | null {
  return (
    value === null ||
    typeof value === "string" ||
    (typeof value === "number" && Number.isFinite(value))
  );
}

function isRpcError(value: unknown): value is RecordValue {
  return (
    isRecord(value) &&
    typeof value.code === "number" &&
    Number.isFinite(value.code) &&
    typeof value.message === "string"
  );
}

function isRecord(value: unknown): value is RecordValue {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isOptionGroup(value: unknown): value is RecordValue & { options: unknown[] } {
  return isRecord(value) && typeof value.group === "string" && Array.isArray(value.options);
}

function hasOwn(value: RecordValue, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(value, key);
}

function assertConnectorOpen(
  context: DshConnectorContext,
  phase: string,
): void {
  if (context.isClosed?.()) {
    throw new Error("DeepSeek Harness connector closed " + phase);
  }
}

async function registerConnectorResource(
  context: DshConnectorContext,
  resource: ConnectorResource,
  phase: string,
): Promise<void> {
  const reason = new Error(
    "DeepSeek Harness connector closed while registering " + phase,
  );
  if (context.isClosed?.()) {
    await resource.close(reason);
    throw reason;
  }

  context.resources.add(resource);
  if (!context.isClosed?.()) {
    return;
  }

  context.resources.delete(resource);
  try {
    await resource.close(reason);
  } catch (error) {
    throw new AggregateError(
      [reason, error],
      "DeepSeek Harness connector failed to close " + phase,
    );
  }
  throw reason;
}

function asError(value: unknown): Error {
  return value instanceof Error ? value : new Error(String(value));
}

function diagnosticSuffix(value: string, env: Readonly<Record<string, string>>): string {
  const diagnostic = redactDiagnostic(value, env).trim().slice(0, DIAGNOSTIC_LIMIT);
  return diagnostic ? " Diagnostic: " + diagnostic : "";
}

class BoundedCapture {
  private text = "";

  public constructor(private readonly limit: number) {}

  public append(chunk: unknown): void {
    if (this.text.length >= this.limit) {
      return;
    }
    const value =
      typeof chunk === "string"
        ? chunk
        : Buffer.from(chunk as Uint8Array).toString("utf8");
    this.text += value.slice(0, this.limit - this.text.length);
  }

  public get value(): string {
    return this.text;
  }
}

class ChildProcessOwner implements AcpStreamOwner {
  private readonly listeners = new Set<(error: Error) => void>();
  private failure: Error | undefined;
  private closed = false;
  private closePromise: Promise<void> | undefined;
  private exitedValue = false;

  public constructor(
    private readonly child: ChildProcess,
    private readonly command: string,
    private readonly diagnostics: () => string,
  ) {
    child.once("error", () => {
      this.reportFailure(
        new Error(
          "DeepSeek Harness ACP process failed for " +
            command +
            "." +
            this.diagnostics(),
        ),
      );
    });
    child.once("close", (code, signal) => {
      this.exitedValue = true;
      if (!this.closed) {
        this.reportFailure(
          new Error(
            "DeepSeek Harness ACP process exited (" +
              (signal ?? code ?? "unknown") +
              ")." +
              this.diagnostics(),
          ),
        );
      }
    });
  }

  public get hasExited(): boolean {
    return (
      this.exitedValue ||
      this.child.exitCode !== null ||
      this.child.signalCode !== null
    );
  }

  public onFailure(listener: (error: Error) => void): () => void {
    this.listeners.add(listener);
    if (this.failure) {
      queueMicrotask(() => listener(this.failure as Error));
    }
    return () => this.listeners.delete(listener);
  }

  public close(reason?: unknown): Promise<void> {
    if (this.closePromise) {
      return this.closePromise;
    }
    this.closed = true;
    this.closePromise = terminateChild(
      this.child,
      () => this.hasExited,
      reason,
    );
    return this.closePromise;
  }

  private reportFailure(error: Error): void {
    if (this.closed || this.failure) {
      return;
    }
    this.failure = error;
    for (const listener of this.listeners) {
      listener(error);
    }
    void this.close(error).catch(() => undefined);
  }
}

/** Checks the Node and DSH versions with the daemon-resolved launch. */
export async function checkDshStatus(
  launch: ProviderLaunch,
  cwd = process.cwd(),
): Promise<ProviderStatus> {
  try {
    assertSupportedNodeVersion();
    const env = launchEnvironment(launch.env, cwd);
    const probes = await cachedProbes(launch, cwd, env);
    await probeDshVersion(launch, cwd, env, {
      launch,
      cwd,
      env: {},
      resources: new Set(),
    }, probes);
    return { available: true };
  } catch (error) {
    return { available: false, diagnostic: asError(error).message };
  }
}

function launchEnvironment(env: Record<string, string>, cwd: string): Record<string, string> {
  const userHome = process.platform === "win32" ? env.USERPROFILE : env.HOME;
  return { ...env, DSH_HOME: resolveDshHome(env.DSH_HOME, cwd, userHome) };
}

async function probeDshVersion(
  launch: ProviderLaunch,
  cwd: string,
  env: Record<string, string>,
  context: DshConnectorContext,
  probes?: ReturnType<typeof probeCache.get>,
): Promise<string> {
  assertConnectorOpen(context, "before version probe");
  if (probes?.version !== undefined) return probes.version;
  const { command } = launch;
  let child: ChildProcess;
  try {
    child = spawnProcess(command, [...dshLauncherArgs(launch.args), "--version"], {
      cwd,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (error) {
    throw launchPathError(command, cwd, error);
  }

  const stdout = new BoundedCapture(STDERR_CAPTURE_LIMIT);
  const stderr = new BoundedCapture(STDERR_CAPTURE_LIMIT);
  child.stdout?.on("data", (chunk: unknown) => stdout.append(chunk));
  child.stderr?.on("data", (chunk: unknown) => stderr.append(chunk));
  const owner = new ChildProcessOwner(child, command, () => diagnosticSuffix(stderr.value, env));

  try {
    await registerConnectorResource(context, owner, "version probe");
    const result = await waitForProbe(child);
    assertConnectorOpen(context, "during version probe");
    if (result.error) {
      if (isMissingPathError(result.error)) {
        throw launchPathError(command, cwd, result.error);
      }
      throw new Error(
        "DeepSeek Harness version probe could not run " +
          command +
          "." +
          diagnosticSuffix(stderr.value, env),
      );
    }
    if (result.timedOut) {
      throw new Error(
        "DeepSeek Harness version probe timed out after " +
          VERSION_PROBE_TIMEOUT_MS +
          "ms for " +
          command +
          "." +
          diagnosticSuffix(stderr.value, env),
      );
    }
    if (result.code !== 0 || result.signal !== null) {
      throw new Error(
        "DeepSeek Harness version probe failed for " +
          command +
          " with exit " +
          (result.signal ?? result.code ?? "unknown") +
          "." +
          diagnosticSuffix(stdout.value + "\n" + stderr.value, env),
      );
    }

    const output = stdout.value + "\n" + stderr.value;
    const version = extractDshVersion(redactDiagnostic(output, env));
    if (!isSupportedDshVersion(version)) {
      throw new Error(
        "Unsupported DeepSeek Harness version " +
          (version ?? "unknown") +
          ". This plugin requires DeepSeek Harness " +
          MINIMUM_DSH_VERSION +
          " or newer; upgrade DSH or point agents.providers.deepseek-harness.command at the intended executable." +
          diagnosticSuffix(output, env),
      );
    }
    if (probes) probes.version = version;
    return version!;
  } finally {
    await owner.close(new Error("DeepSeek Harness version probe finished")).catch(
      () => undefined,
    );
    context.resources.delete(owner);
  }
}

/** Inspect only a bounded public config dump; never expose its possibly secret values. */
async function inspectConfig(
  context: DshConnectorContext,
  cwd: string,
  env: Record<string, string>,
  probes?: ReturnType<typeof probeCache.get>,
): Promise<InspectedConfig | undefined> {
  assertConnectorOpen(context, "before config inspection");
  if (probes?.config) return probes.config;
  const { command, args } = context.launch;
  const child = spawnProcess(command, [...dshLauncherArgs(args), "--dump-config"], {
    cwd, env, stdio: ["ignore", "pipe", "pipe"],
  });
  const chunks: Buffer[] = [];
  let size = 0;
  child.stdout?.on("data", (chunk: Buffer) => {
    const remaining = CONFIG_DUMP_LIMIT + 1 - size;
    if (remaining <= 0) return;
    const captured = chunk.subarray(0, remaining);
    chunks.push(captured);
    size += captured.length;
  });
  child.stderr?.resume();
  const owner = new ChildProcessOwner(child, command, () => "");
  try {
    await registerConnectorResource(context, owner, "config inspection");
    const result = await waitForProbe(child);
    assertConnectorOpen(context, "during config inspection");
    if (result.error || result.timedOut || result.code !== 0 || result.signal !== null) return;
    if (size > CONFIG_DUMP_LIMIT) {
      return { repair: undefined, systemPrompt: { error: "its configuration dump is too large" } };
    }
    let source: string;
    try {
      source = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks, size));
    } catch {
      return { repair: undefined, systemPrompt: { error: "its configuration dump is not valid UTF-8" } };
    }
    const config = { repair: imageStartupRepair(source), systemPrompt: systemPromptBase(source) };
    if (probes) probes.config = config;
    return config;
  } finally {
    await owner.close().catch(() => undefined);
    context.resources.delete(owner);
  }
}

interface ProbeResult {
  code: number | null;
  signal: NodeJS.Signals | null;
  error?: Error;
  timedOut: boolean;
}

function waitForProbe(child: ChildProcess): Promise<ProbeResult> {
  return new Promise((resolve) => {
    let settled = false;
    let timedOut = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let spawnError: Error | undefined;

    const finish = (result: Omit<ProbeResult, "timedOut">): void => {
      if (settled) {
        return;
      }
      settled = true;
      if (timer) {
        clearTimeout(timer);
      }
      child.off("error", onError);
      child.off("close", onClose);
      resolve({ ...result, timedOut });
    };

    const onError = (error: Error): void => {
      spawnError = asError(error);
      if (child.exitCode !== null || child.signalCode !== null) {
        finish({
          code: child.exitCode,
          signal: child.signalCode,
          error: spawnError,
        });
      }
    };
    const onClose = (code: number | null, signal: NodeJS.Signals | null): void => {
      finish({
        code,
        signal,
        error: spawnError,
      });
    };
    child.once("error", onError);
    child.once("close", onClose);
    timer = setTimeout(() => {
      // The cleanup-triggered close event normally wins this race. Latch the
      // deadline first so exit 143/SIGTERM cannot conceal the timeout cause.
      timedOut = true;
      void terminateChild(child, () => child.exitCode !== null || child.signalCode !== null)
        .catch(() => undefined)
        .finally(() =>
          finish({
            code: child.exitCode,
            signal: child.signalCode,
            error: spawnError,
          }),
        );
    }, VERSION_PROBE_TIMEOUT_MS);
  });
}

function waitForChildSpawn(child: ChildProcess): Promise<void> {
  if (child.pid !== undefined && child.pid !== null) {
    return Promise.resolve();
  }

  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error("DeepSeek Harness ACP process did not spawn in time"));
    }, STARTUP_TIMEOUT_MS);
    const onSpawn = (): void => {
      cleanup();
      resolve();
    };
    const onError = (error: Error): void => {
      cleanup();
      reject(error);
    };
    const cleanup = (): void => {
      clearTimeout(timer);
      child.off("spawn", onSpawn);
      child.off("error", onError);
    };
    child.once("spawn", onSpawn);
    child.once("error", onError);
  });
}

async function terminateChild(
  child: ChildProcess,
  hasExited: () => boolean,
  reason?: unknown,
): Promise<void> {
  if (hasExited()) {
    return;
  }

  // On Windows terminateProcess force-stops the whole tree at once, including
  // DSH behind a .cmd launcher; elsewhere it sends the signal to the child.
  let firstKillError: unknown;
  try {
    await terminateProcess(child, "SIGTERM");
  } catch (error) {
    firstKillError = error;
  }
  if (await waitForChildClose(child, hasExited, SHUTDOWN_SIGNAL_TIMEOUT_MS)) {
    return;
  }

  let secondKillError: unknown;
  try {
    await terminateProcess(child, "SIGKILL");
  } catch (error) {
    secondKillError = error;
  }
  if (await waitForChildClose(child, hasExited, SHUTDOWN_SIGNAL_TIMEOUT_MS)) {
    return;
  }

  throw new Error(
    "DeepSeek Harness ACP process did not terminate after SIGTERM and SIGKILL." +
      (reason ? " Cleanup reason: " + asError(reason).message : "") +
      (firstKillError ? " SIGTERM: " + asError(firstKillError).message : "") +
      (secondKillError ? " SIGKILL: " + asError(secondKillError).message : ""),
  );
}

function waitForChildClose(
  child: ChildProcess,
  hasExited: () => boolean,
  timeoutMs: number,
): Promise<boolean> {
  if (hasExited()) {
    return Promise.resolve(true);
  }

  return new Promise((resolve) => {
    let settled = false;
    const timer = setTimeout(() => finish(false), timeoutMs);
    const onClose = (): void => finish(true);
    const finish = (value: boolean): void => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      child.off("close", onClose);
      resolve(value || hasExited());
    };
    child.once("close", onClose);
    if (hasExited()) {
      finish(true);
    }
  });
}

function isMissingPathError(error: Error): boolean {
  return (error as NodeJS.ErrnoException).code === "ENOENT";
}

function launchPathError(command: string, cwd: string, cause: unknown): Error {
  return new Error(
    "DeepSeek Harness could not start executable " +
      command +
      " in working directory " + cwd +
      ". Check that both the executable and working directory exist. Install the official DeepSeek Harness package, or set agents.providers.deepseek-harness.command in the Paseo config to its path.",
    { cause },
  );
}
