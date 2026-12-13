import { Document, isMap, isScalar, parseDocument } from "yaml";

/**
 * Paseo's `systemPrompt` is appended to the global `personaSuffix` through a per-process
 * startup patch. A custom DSH profile can shadow that suffix or replace the entire prompt.
 *
 * A DSH patch replaces a row's whole config map, so the patch starts from the row as the
 * profile composes it (from `--dump-config`) and changes only `personaSuffix`. `personaSuffix`,
 * `--dump-config` and `--patch` exist from DSH 0.1.5-rc.1, this plugin's minimum.
 */
export const SYSTEM_PROMPT_ROW = "system-prompt";
export const SYSTEM_PROMPT_PACKAGE = "@deepseek-ai/dsh-system-prompt";

const MAX_DUMP_BYTES = 256 * 1024;
const ZERO_WIDTH_SPACE = "​";

export type SystemPromptBase = { config: string } | { error: string };

/**
 * DSH treats every `{{` followed later by `}}` as a strict variable reference and fails prompt
 * assembly on an unknown name, with no escape syntax. Instructions are literal prose, so each
 * `{{` is broken with a zero-width space (`{​{`): readable text, never a reference.
 */
export function literalPromptText(text: string): string {
  return text.replace(/\{(?=\{)/g, "{" + ZERO_WIDTH_SPACE);
}

/** The composed `system-prompt` row config, as YAML, from `--dump-config` output. */
export function systemPromptBase(source: string): SystemPromptBase {
  if (Buffer.byteLength(source) > MAX_DUMP_BYTES) return { error: "its configuration dump is too large" };
  let doc;
  let entries: unknown;
  try {
    doc = parseDocument(source);
    if (doc.errors.length > 0) return { error: "its configuration dump could not be parsed" };
    entries = doc.toJS({ maxAliasCount: 20 });
  } catch {
    return { error: "its configuration dump could not be parsed" };
  }
  if (!Array.isArray(entries)) return { error: "its configuration dump is not a list of rows" };
  const indexes = entries.flatMap((entry, index) =>
    typeof entry === "object" && entry !== null && entry.id === SYSTEM_PROMPT_ROW ? [index] : []);
  if (indexes.length !== 1) return { error: `its profile has ${indexes.length === 0 ? "no" : "more than one"} "${SYSTEM_PROMPT_ROW}" row` };
  const [index] = indexes;
  if (doc.getIn([index, "name"]) !== SYSTEM_PROMPT_PACKAGE) {
    return { error: `its "${SYSTEM_PROMPT_ROW}" row is not ${SYSTEM_PROMPT_PACKAGE}` };
  }
  const disabled = doc.getIn([index, "disabled"], true);
  if (isScalar(disabled) && disabled.value === true) {
    return { error: `its "${SYSTEM_PROMPT_ROW}" row is disabled` };
  }
  if (disabled !== undefined && (!isScalar(disabled) || disabled.value !== false ||
      (disabled.tag !== undefined && disabled.tag !== "tag:yaml.org,2002:bool"))) {
    return { error: `its "${SYSTEM_PROMPT_ROW}" row does not have a static enabled state` };
  }
  const config = doc.getIn([index, "config"], true);
  if (config !== undefined && config !== null && !isMap(config)) {
    return { error: `its "${SYSTEM_PROMPT_ROW}" config is not a map` };
  }
  const suffix = isMap(config) ? config.get("personaSuffix", true) : undefined;
  if (suffix !== undefined && (!isScalar(suffix) || typeof suffix.value !== "string" || suffix.tag && suffix.tag !== "tag:yaml.org,2002:str")) {
    return { error: `its "${SYSTEM_PROMPT_ROW}" personaSuffix is not plain text` };
  }
  try {
    const content = isMap(config) ? new Document(config.clone()).toString() : "{}\n";
    // A cloned map must not leave references to anchors outside that map.
    parseDocument(content).toJS({ maxAliasCount: 20 });
    return { config: content };
  } catch {
    return { error: `its "${SYSTEM_PROMPT_ROW}" config could not be copied` };
  }
}

/** The startup patch that appends `instructions` to the row's existing persona suffix. */
export function systemPromptPatch(base: string, instructions: string): string {
  const doc = parseDocument(base);
  const config = doc.contents;
  if (!isMap(config)) throw new Error("DSH system-prompt base config is not a map");
  const existing: unknown = doc.getIn(["personaSuffix"]);
  const text = literalPromptText(instructions);
  doc.setIn(["personaSuffix"], typeof existing === "string" && existing.trim() ? existing + "\n\n" + text : text);
  return new Document([{ id: SYSTEM_PROMPT_ROW, config }]).toString();
}
