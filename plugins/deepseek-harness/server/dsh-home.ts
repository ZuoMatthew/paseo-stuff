import { homedir } from "node:os";
import { join, resolve } from "node:path";

export function resolveDshHome(value: string | undefined, cwd = process.cwd(), userHome = homedir()): string {
  const trimmed = value?.trim();
  if (!trimmed) return resolve(cwd, userHome, ".dsh");
  if (trimmed === "~") return resolve(cwd, userHome);
  if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) return resolve(cwd, join(userHome, trimmed.slice(2)));
  return resolve(cwd, trimmed);
}
