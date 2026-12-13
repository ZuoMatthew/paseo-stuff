import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { literalPromptText, systemPromptBase, systemPromptPatch } from "./system-prompt";

const dump = (row: string) => `# == @deepseek-ai/dsh-base
- id: logger
  name: '@deepseek-ai/dsh-logger'
${row}
- id: acp
  name: '@deepseek-ai/dsh-acp'
  config:
    provider: deepseek-official
`;
const stockRow = `# == @deepseek-ai/dsh-base, patched by @deepseek-ai/dsh-acp-app
- id: system-prompt
  name: '@deepseek-ai/dsh-system-prompt'
  config:
    personaPrefix: You are a coding agent powered by the {{model}} model.`;

const patchOf = (source: string, instructions: string) => {
  const base = systemPromptBase(source);
  if ("error" in base) throw new Error(base.error);
  return parse(systemPromptPatch(base.config, instructions)) as { id: string; config: Record<string, unknown> }[];
};

describe("literalPromptText", () => {
  it("breaks every double opening brace so DSH never reads a variable", () => {
    const text = literalPromptText("run ${{ secrets.TOKEN }} and {{model}} and {{{x}}} and a lone {{");
    expect(text).not.toMatch(/\{\{/);
    expect(text.replaceAll("​", "")).toBe("run ${{ secrets.TOKEN }} and {{model}} and {{{x}}} and a lone {{");
  });

  it("leaves text without double braces unchanged", () => {
    expect(literalPromptText("a {b} c }} d")).toBe("a {b} c }} d");
  });
});

describe("systemPromptBase and systemPromptPatch", () => {
  it("keeps the composed row and sets only the persona suffix", () => {
    const patch = patchOf(dump(stockRow), "# Role\n\nBe careful.");
    expect(patch).toEqual([{
      id: "system-prompt",
      config: {
        personaPrefix: "You are a coding agent powered by the {{model}} model.",
        personaSuffix: "# Role\n\nBe careful.",
      },
    }]);
  });

  it("appends to an existing suffix and keeps its own variables", () => {
    const row = stockRow + "\n    personaSuffix: Operator note for {{model}}.";
    expect(patchOf(dump(row), "Plugin {{text}}")[0].config.personaSuffix)
      .toBe("Operator note for {{model}}.\n\nPlugin {​{text}}");
  });

  it("keeps tagged values of other keys as written", () => {
    const row = stockRow.replace(/personaPrefix: .*/, "personaPrefix: !!js process.env.PREFIX");
    const base = systemPromptBase(dump(row));
    if ("error" in base) throw new Error(base.error);
    expect(systemPromptPatch(base.config, "x")).toContain("!!js process.env.PREFIX");
  });

  it("starts from an empty config when the row has none", () => {
    const row = "- id: system-prompt\n  name: '@deepseek-ai/dsh-system-prompt'";
    expect(patchOf(dump(row), "only this")[0].config).toEqual({ personaSuffix: "only this" });
  });

  it.each([
    ["missing", "- id: other\n  name: x", /no "system-prompt" row/],
    ["duplicated", stockRow + "\n" + stockRow, /more than one "system-prompt" row/],
    ["foreign", stockRow.replace("@deepseek-ai/dsh-system-prompt", "@example/prompt"), /is not @deepseek-ai\/dsh-system-prompt/],
    ["disabled", stockRow + "\n  disabled: true", /is disabled/],
    ["dynamic enablement", stockRow + '\n  disabled: !!js "false"', /does not have a static enabled state/],
    ["non-map config", "- id: system-prompt\n  name: '@deepseek-ai/dsh-system-prompt'\n  config: [1]", /config is not a map/],
    ["computed suffix", stockRow + "\n    personaSuffix: !!js process.env.X", /personaSuffix is not plain text/],
  ])("refuses a %s system-prompt row", (_name, row, message) => {
    const base = systemPromptBase(dump(row));
    expect("error" in base && base.error).toMatch(message);
  });

  it("refuses unreadable dumps", () => {
    expect(systemPromptBase("- [")).toHaveProperty("error");
    expect(systemPromptBase("a: 1")).toHaveProperty("error");
    expect(systemPromptBase("x".repeat(256 * 1024 + 1))).toHaveProperty("error");
  });

  it("reads the JSON dump format", () => {
    const json = JSON.stringify([{ id: "system-prompt", name: "@deepseek-ai/dsh-system-prompt", config: { personaPrefix: "P" } }]);
    expect(patchOf(json, "S")[0].config).toEqual({ personaPrefix: "P", personaSuffix: "S" });
  });
});
