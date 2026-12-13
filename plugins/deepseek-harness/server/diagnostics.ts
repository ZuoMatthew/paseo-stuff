const REDACTED = "[redacted]";
const ANSI_ESCAPE = new RegExp(String.fromCharCode(27) + "\\[[0-?]*[ -/]*[@-~]", "g");
const FIELD = /(?<![\w.-])(?:["'])([\w.-]+)["'][ \t]*[:=][ \t]*|(?<![\w.-])([\w.-]+(?:[ \t]+key)?)[ \t]*[:=][ \t]*/gi;

function privateField(name: string): boolean {
  const field = name.replace(/([a-z\d])([A-Z])/g, "$1_$2").toLowerCase();
  return /(?:^|[_. -])(?:api[_. -]?key|access[_. -]?key|private[_. -]?key|authorization|bearer|token|secret|password|passwd|credential[s]?|cookie)(?:$|[_. -])/.test(field)
    || /^(?:(?:private_|extra_|request_|http_)?headers?|env|environment(?:_variables)?)$|^x-/.test(field);
}

/** Skip quoted strings and nested collections, including a cut-off stderr capture. */
function privateValueEnd(text: string, start: number): number {
  const delimiters: string[] = [];
  let quote = "";
  for (let index = start; index < text.length; index++) {
    const char = text[index];
    if (quote) {
      if (char === "\\") index++;
      else if (char === quote) {
        quote = "";
        if (!delimiters.length) return index + 1;
      }
    } else if (char === '"' || char === "'") quote = char;
    else if (char === "{" || char === "[") delimiters.push(char === "{" ? "}" : "]");
    else if (char === delimiters.at(-1)) {
      delimiters.pop();
      if (!delimiters.length) return index + 1;
    }
  }
  return text.length;
}

function redactFields(text: string): string {
  let output = "";
  let cursor = 0;
  // Each match owns its value. Continue after that value so a nested private
  // object or a quoted value containing field syntax is redacted in one piece.
  const fields = new RegExp(FIELD);
  for (let match = fields.exec(text); match; match = fields.exec(text)) {
    if (!privateField(match[1] ?? match[2])) continue;
    const start = fields.lastIndex;
    const value = text.slice(start);
    const header = /^(?:(?:proxy-)?authorization|(?:set-)?cookie|x-[\w-]+)$/i.test(match[1] ?? match[2]);
    const end = /^["'{[]/.test(value) ? privateValueEnd(text, start)
      : start + (/^(?:\r?\n[ \t]+[^\r\n]*)+/.exec(value)?.[0].length
        ?? (header ? /^[^\r\n]*/.exec(value)?.[0].length : undefined)
        ?? /^[^\r\n,;}]*?(?=[ \t]+[\w.-]+[ \t]*[:=]|[\r\n,;}]|$)/.exec(value)?.[0].length
        ?? 0);
    output += text.slice(cursor, start) + REDACTED;
    fields.lastIndex = cursor = end;
  }
  return output + text.slice(cursor);
}

/** Keep error text while removing private fields and bare echoes of launch secrets. */
export function redactDiagnostic(value: string, env?: Readonly<Record<string, string | undefined>>): string {
  let text = value.replace(ANSI_ESCAPE, "");
  const secrets = Object.entries(env ?? {}).flatMap(([name, secret]) =>
    privateField(name) && secret ? [secret, JSON.stringify(secret).slice(1, -1)] : []);
  for (const secret of [...new Set(secrets)].sort((a, b) => b.length - a.length)) {
    text = text.replaceAll(secret, REDACTED);
  }
  return redactFields(text).replace(/(\bBearer[ \t]+)[^\s,;]+/gi, "$1" + REDACTED);
}

export function redactErrorData(value: unknown, env?: Readonly<Record<string, string | undefined>>): unknown {
  if (typeof value === "string") return redactDiagnostic(value, env);
  if (!value || typeof value !== "object") return value;
  const entries = Object.entries(value);
  const cleaned = entries.map(([key, item]) =>
    [key, privateField(key) ? REDACTED : redactErrorData(item, env)] as const);
  if (cleaned.every(([, item], index) => item === entries[index][1])) return value;
  return Array.isArray(value) ? cleaned.map(([, item]) => item) : Object.fromEntries(cleaned);
}
