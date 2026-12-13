import { createHash, randomUUID } from "node:crypto";
import { constants, type BigIntStats } from "node:fs";
import { lstat, mkdir, open, readdir, realpath, rename, rm, rmdir, unlink, utimes, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, relative } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { pathToFileURL } from "node:url";

// Portable raster formats recognized by the Paseo 0.16.2 file API.
// SVG is web-only in that release and can contain active content.
const PNG_SIGNATURE = Buffer.from("89504e470d0a1a0a", "hex");
const IMAGE_FORMATS = new Map<string, { extension: string; matches(bytes: Buffer): boolean }>([
  ["image/png", { extension: "png", matches: bytes => bytes.subarray(0, 8).equals(PNG_SIGNATURE) }],
  ["image/jpeg", { extension: "jpg", matches: bytes => bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff }],
  ["image/webp", { extension: "webp", matches: bytes => bytes.toString("ascii", 0, 4) === "RIFF" && bytes.toString("ascii", 8, 12) === "WEBP" }],
  ["image/gif", { extension: "gif", matches: bytes => ["GIF87a", "GIF89a"].includes(bytes.toString("ascii", 0, 6)) }],
]);
const HASH = "[0-9a-f]{64}";
const SHA256 = new RegExp(`^${HASH}$`);
const ATTACHMENT_ID = new RegExp(`^sha256:(${HASH})$`);
const PREVIEW_FILE = /^[0-9a-f]{64}\.(png|jpg|webp|gif)$/;
const CACHE_DIRECTORY = ".paseo-dsh-image-cache";
const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
const MAX_CACHE_BYTES = 64 * 1024 * 1024;
const MAX_CACHE_FILES = 128;
const CACHE_STAT_BATCH = 8;
const EXPIRY_MS = 7 * 24 * 60 * 60 * 1000;
const uid = process.getuid?.();
const READ_FLAGS = constants.O_RDONLY | (uid === undefined ? 0 : constants.O_NOFOLLOW | constants.O_NONBLOCK);

export interface DshImageAttachment {
  hash: string;
  mediaType: string;
}

/** Share canonical roots across one replay, after owner and permission checks. */
export interface ImageReplayDirectories {
  objects?: Promise<string>;
  home?: Promise<string>;
  previews?: Map<string, { path: string; preview: BigIntStats; source: BigIntStats }>;
}

/** Reads the attachment reference carried by a DSH v4 image block. */
export function readDshImageAttachment(value: unknown): DshImageAttachment | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const attachment = value as Record<string, unknown>;
  const id = attachment.attachmentId;
  const mediaType = attachment.mediaType;
  const match = typeof id === "string" && ATTACHMENT_ID.exec(id);
  return match && typeof mediaType === "string" && IMAGE_FORMATS.has(mediaType)
    ? { hash: match[1], mediaType } : null;
}

export async function materializeDshImage(
  attachment: DshImageAttachment,
  dshHome: string,
  signal: AbortSignal = AbortSignal.timeout(1_000),
  pinned: ReadonlySet<string> = new Set(),
  directories: ImageReplayDirectories = {},
): Promise<string | null> {
  const format = IMAGE_FORMATS.get(attachment.mediaType);
  if (!format || !SHA256.test(attachment.hash)) return null;
  try {
    const objects = await (directories.objects ??= attachmentObjects(dshHome, signal));
    const bucket = join(objects, attachment.hash.slice(0, 2));
    await checkDirectory(bucket, signal, false);
    const source = join(bucket, attachment.hash);
    const filename = `${attachment.hash}.${format.extension}`;
    const prior = directories.previews?.get(filename);
    if (prior) {
      const cache = dirname(prior.path);
      const [currentPreview, currentSource, canonicalCache, canonicalSource, privateCache] = await Promise.all([
        lstat(prior.path, { bigint: true }).catch(() => undefined),
        lstat(source, { bigint: true }).catch(() => undefined),
        realpath(cache).catch(() => undefined),
        realpath(source).catch(() => undefined),
        checkDirectory(cache, signal, true).then(() => true, () => false),
      ]);
      signal.throwIfAborted();
      if (currentPreview && currentSource && privateCache && canonicalCache === cache && canonicalSource === source &&
        sameFile(prior.preview, currentPreview) && sameFile(prior.source, currentSource)) return prior.path;
      directories.previews?.delete(filename);
    }
    const { bytes, entry } = await readImageFile(source, signal);
    if (createHash("sha256").update(bytes).digest("hex") !== attachment.hash ||
      !format.matches(bytes)) return null;
    signal.throwIfAborted();
    const cacheHome = await (directories.home ??= checkedHome(homedir(), signal));
    signal.throwIfAborted();
    if (relative(cacheHome, await realpath(cacheHome)) !== "") return null;
    const cache = join(cacheHome, CACHE_DIRECTORY);
    signal.throwIfAborted();
    await mkdir(cache, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "EEXIST") throw error;
    });
    await checkDirectory(cache, signal, true);
    signal.throwIfAborted();
    if (relative(cache, await realpath(cache)) !== "") return null;
    const target = join(cache, filename);
    const rememberPreview = async () => {
      if (directories.previews) {
        const preview = await lstat(target, { bigint: true }).catch(() => undefined);
        if (preview?.isFile()) directories.previews.set(filename, { path: target, preview, source: entry });
      }
    };
    const release = await lockCache(cache, signal);
    try {
      signal.throwIfAborted();
      // A concurrent replay may have published it while we validated the source.
      const existing = await readImageFile(target, signal, true).catch(() => null);
      signal.throwIfAborted();
      if (!sameFile(entry, await lstat(source, { bigint: true }))) return null;
      signal.throwIfAborted();
      if (existing?.bytes.equals(bytes)) {
        const now = new Date();
        await utimes(target, now, now);
        await rememberPreview();
        signal.throwIfAborted();
        return target;
      }
      if (!await makeCacheRoom(cache, target, bytes.length, pinned, signal)) return null;
      const staging = join(cache, ".preview.tmp");
      try {
        signal.throwIfAborted();
        await writeFile(staging, bytes, { flag: "wx", mode: 0o600, signal });
        signal.throwIfAborted();
        await rename(staging, target);
        await rememberPreview();
        if (signal.aborted) {
          await unlink(target);
          return null;
        }
        return target;
      } finally {
        await rm(staging, { force: true }).catch(() => undefined);
      }
    } finally {
      await release();
    }
  } catch {
    // Attachment and cache failures must never discard the text transcript.
    return null;
  }
}

async function attachmentObjects(home: string, signal: AbortSignal): Promise<string> {
  let directory = await checkedHome(home, signal);
  for (const part of ["attachments", "v1", "objects"]) {
    directory = join(directory, part);
    await checkDirectory(directory, signal, false);
  }
  return directory;
}

async function checkedHome(path: string, signal: AbortSignal): Promise<string> {
  signal.throwIfAborted();
  const home = await realpath(path);
  for (let directory = home; ; directory = dirname(directory)) {
    await checkDirectory(directory, signal, false, directory !== home);
    if (dirname(directory) === directory) return home;
  }
}

async function checkDirectory(
  path: string, signal: AbortSignal, privateDirectory: boolean, ancestor = false,
): Promise<void> {
  signal.throwIfAborted();
  const info = await lstat(path);
  const stickyAncestor = ancestor && (info.mode & 0o1000) !== 0;
  if (!info.isDirectory() || (uid !== undefined && (
    (info.uid !== uid && !(ancestor && info.uid === 0)) ||
    (!stickyAncestor && (info.mode & (privateDirectory ? 0o077 : 0o022)) !== 0)
  ))) throw new Error("Unsafe image directory");
}

async function readImageFile(
  path: string, signal: AbortSignal, privateFile = false,
): Promise<{ bytes: Buffer; entry: BigIntStats }> {
  signal.throwIfAborted();
  const entry = await lstat(path, { bigint: true });
  if (!entry.isFile() || entry.size < 1n || entry.size > MAX_IMAGE_BYTES ||
    (privateFile && uid !== undefined && (entry.uid !== BigInt(uid) || (entry.mode & 0o077n) !== 0n))) {
    throw new Error("Invalid image file");
  }
  signal.throwIfAborted();
  if (relative(path, await realpath(path)) !== "") throw new Error("Image path changed");
  signal.throwIfAborted();
  const handle = await open(path, READ_FLAGS);
  try {
    signal.throwIfAborted();
    if (!sameFile(entry, await handle.stat({ bigint: true }))) throw new Error("Image file changed");
    const bytes = Buffer.alloc(Number(entry.size));
    let offset = 0;
    while (offset < bytes.length) {
      signal.throwIfAborted();
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
      if (!bytesRead) throw new Error("Image file changed");
      offset += bytesRead;
    }
    signal.throwIfAborted();
    if (!sameFile(entry, await lstat(path, { bigint: true }))) throw new Error("Image file changed");
    return { bytes, entry };
  } finally {
    await handle.close();
  }
}

function sameFile(before: BigIntStats, after: BigIntStats): boolean {
  return after.isFile() && before.dev === after.dev && before.ino === after.ino &&
    before.size === after.size && before.mtimeNs === after.mtimeNs && before.ctimeNs === after.ctimeNs;
}

/** Serialize admission even when two daemons use the same OS profile. */
async function lockCache(cache: string, signal: AbortSignal): Promise<() => Promise<void>> {
  const lock = join(cache, ".lock");
  const owner = `${process.pid}-${randomUUID()}`;
  const candidate = join(cache, `.lock-${owner}`);
  signal.throwIfAborted();
  await mkdir(candidate, { mode: 0o700 });
  try {
    signal.throwIfAborted();
    await writeFile(join(candidate, owner), "", { flag: "wx", mode: 0o600, signal });
    for (;;) {
      signal.throwIfAborted();
      try {
        // A nonempty directory cannot replace another nonempty directory.
        await rename(candidate, lock);
        return () => releaseCacheLock(lock, owner);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== "EEXIST" && code !== "ENOTEMPTY" &&
          !(process.platform === "win32" && (code === "EPERM" || code === "EACCES"))) throw error;
        signal.throwIfAborted();
        const owners = await readdir(lock).catch((readError: NodeJS.ErrnoException) => {
          if (readError.code === "ENOENT") return [];
          throw readError;
        });
        signal.throwIfAborted();
        if (owners.length === 0) await rmdir(lock).catch(() => undefined);
        if (owners.length === 1 && ownerExited(owners[0])) await releaseCacheLock(lock, owners[0]);
        await wait(10, undefined, { signal });
      }
    }
  } finally {
    await rm(candidate, { recursive: true, force: true }).catch(() => undefined);
  }
}

function ownerExited(owner: string): boolean {
  const match = /^([1-9]\d*)-[0-9a-f-]{36}$/.exec(owner);
  if (!match) return false;
  try {
    process.kill(Number(match[1]), 0);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ESRCH";
  }
}

async function releaseCacheLock(lock: string, owner: string): Promise<void> {
  // Only remove our own marker. rmdir cannot remove a successor's nonempty lock.
  await unlink(join(lock, owner)).catch(() => undefined);
  await rmdir(lock).catch(() => undefined);
}

async function makeCacheRoom(
  cache: string, target: string, size: number, pinned: ReadonlySet<string>, signal: AbortSignal,
): Promise<boolean> {
  signal.throwIfAborted();
  await rm(join(cache, ".preview.tmp"), { force: true });
  signal.throwIfAborted();
  const names = await readdir(cache);
  const entries: { path: string; size: number; mtime: number }[] = [];
  const expiry = Date.now() - EXPIRY_MS;
  let total = 0;
  // Hold the lock throughout admission. Batch metadata reads so a replay
  // doesn't need a serial filesystem round trip for every cached preview.
  for (let offset = 0; offset < names.length; offset += CACHE_STAT_BATCH) {
    signal.throwIfAborted();
    const batch = await Promise.all(names.slice(offset, offset + CACHE_STAT_BATCH).map(async name => {
      const path = join(cache, name);
      return { name, path, info: PREVIEW_FILE.test(name) ? await lstat(path) : undefined };
    }));
    for (const { name, path, info } of batch) {
      signal.throwIfAborted();
      if (!info) {
        if (name.startsWith(".lock-") && ownerExited(name.slice(".lock-".length))) {
          await rm(path, { recursive: true, force: true });
        }
        continue;
      }
      if (path === target || !pinned.has(path) && (info.mtimeMs < expiry || !info.isFile())) {
        await unlink(path);
        continue;
      }
      entries.push({ path, size: info.size, mtime: info.mtimeMs });
      total += info.size;
    }
  }
  let count = entries.length;
  for (const entry of entries.sort((a, b) => a.mtime - b.mtime)) {
    if (count < MAX_CACHE_FILES && total + size <= MAX_CACHE_BYTES) break;
    if (pinned.has(entry.path)) continue;
    signal.throwIfAborted();
    await unlink(entry.path);
    total -= entry.size;
    count--;
  }
  return count < MAX_CACHE_FILES && total + size <= MAX_CACHE_BYTES;
}

/** Markdown image that Paseo's chat renderer loads through its file API. */
export function dshImageMarkdown(path: string): string {
  return `\n\n![Image](${fileUri(path)})\n\n`;
}

export function fileUri(path: string): string {
  const windows = /^[A-Za-z]:[\\/]/.test(path) || path.startsWith("\\\\");
  return pathToFileURL(path, { windows }).href.replace(/\(/g, "%28").replace(/\)/g, "%29");
}
