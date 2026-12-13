import type { PluginTimelineTransformerContribution } from "@getpaseo/plugin/client";
import { MATH_KIND, MAX_TEXT } from "../shared/contracts";
import { parseDocument, type Document } from "../shared/markdown";

// The renderer and transformer run in the same client bundle. Keep the
// parsed blocks local so host snapshots still contain only the source text.
const parsedMessages = new Map<string, Document>();
export function parseMessage(text: string) {
  // The renderer also calls this directly for persisted plugin items.
  if (!text || text.length > MAX_TEXT || hasUiFence(text)) return null;
  const cached = parsedMessages.get(text);
  if (cached) {
    parsedMessages.delete(text);
    parsedMessages.set(text, cached);
    return cached;
  }
  const parsed = parseDocument(text);
  if (parsed?.formulas) {
    parsedMessages.set(text, parsed);
    if (parsedMessages.size > 16) parsedMessages.delete(parsedMessages.keys().next().value!);
  }
  return parsed;
}

// Match the GenUI 0.3.3 language token: ui.json and app.html are ui and app.
const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})\s*([A-Za-z0-9_-]*)/;

/** True when the reply opens a ```ui or ```app fence another plugin renders live. */
function hasUiFence(text: string): boolean {
  if (!text.includes("```") && !text.includes("~~~")) return false;
  const lines = text.split("\n");
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index];
    const open = FENCE_OPEN.exec(line);
    if (open === null) continue;
    const [, marker, info] = open;
    // CommonMark forbids backticks in a backtick fence's info string.
    // A line such as ```js``` is inline code and cannot swallow a later fence.
    if (marker[0] === "`" && line.includes("`", open[0].length)) continue;
    const language = info.toLowerCase();
    if (language === "ui" || language === "app") return true;
    // A fence of another language swallows its body: a ```ui inside it is code
    // being quoted. Skip to the closing marker (or the end of the message).
    const closing = new RegExp(`^ {0,3}${marker[0] === "`" ? "`" : "~"}{${marker.length},}\\s*$`);
    let close = index + 1;
    while (close < lines.length && !closing.test(lines[close] ?? "")) close++;
    index = close;
  }
  return false;
}

export const transformMessage: PluginTimelineTransformerContribution<"assistant_message">["transform"] = ({ item, phase }) => {
  // Paseo supplies the entire growing reply. Keep streaming native: a later image,
  // file link or size limit must not tear down an already interactive math card.
  // This also avoids parsing the whole document on every token update.
  if (phase === "streaming") return undefined;
  // Paseo sorts plugins by `${serverId}/${id}` and uses the first transform that
  // claims the reply. Yield when a live-UI fence is present so a later-sorting
  // UI installation gets a turn. With math-renderer alone, the reply stays native.
  // Temporary until Paseo supports priority or block composition (getpaseo/paseo#10486).
  if (!/(?:\$|\\[[(]|(?:`{3,}|~{3,})[ \t]*math\b)/.test(item.text)) return undefined;
  const parsed = parseMessage(item.text);
  if (!parsed?.formulas) return undefined;
  // Let the host derive source identity; explicit IDs are plugin-global.
  return { items: [{ type: "plugin", kind: MATH_KIND, version: 1, data: { text: item.text } }] };
};
