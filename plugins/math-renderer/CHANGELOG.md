# Changelog

## 0.1.0-beta.11 — 2026-12-13

- Keep shell variables and inline code readable next to formulas. Render multiline display formulas with a TeX row break followed by a literal closing bracket, and keep empty `math` fences as Markdown or code. [#78](https://github.com/geoqiao/paseo-stuff/pull/78) [#83](https://github.com/geoqiao/paseo-stuff/pull/83)
- Give genuine GenUI fences a chance to render and preserve formulas beside literal fence examples. GenUI 0.3.3 can still misread those examples in its own scanner. [#83](https://github.com/geoqiao/paseo-stuff/pull/83)
- Reuse source lines to parse long replies with many fences and shorten rendering waits for replies with many new formulas. Accept more host foreground color formats. [#78](https://github.com/geoqiao/paseo-stuff/pull/78) [#79](https://github.com/geoqiao/paseo-stuff/pull/79) [#83](https://github.com/geoqiao/paseo-stuff/pull/83)
- Typecheck, lint and 177 tests pass with Paseo SDKs 0.13.2 and 0.16.2. This release's client checks use host fixtures and Hermes. Live client timing was outside the verification scope.

## 0.1.0-beta.10 — 2026-12-09

- Retry transient renderer-busy responses so completed replies with more than 16 distinct formulas can finish rendering. Tap the LaTeX source of an inline formula to retry if the request still fails. [Issue #75](https://github.com/geoqiao/paseo-stuff/issues/75)
- Typecheck, lint and 122 tests pass with Paseo SDKs 0.13.2, 0.16.2, 0.19.1 and 0.20.3. The regression test renders 25 distinct formulas in a cold renderer. Paseo Desktop 0.19.1 was outside the end-to-end verification scope.

## 0.1.0-beta.9 — 2026-11-23

- Yield completed replies containing a live-UI fence recognized by GenUI 0.3.3, including `ui`, `app`, `ui.json` and `app.html`. Paseo sorts plugins by `${serverId}/${id}` and uses the first transformer that claims the reply. Yielding lets a UI plugin whose installation ID sorts after `math-renderer` render the reply. With Math Renderer alone, replies mixing formulas and live-UI fences fall back to native Markdown. Plain formula replies and streaming are unchanged. This is a temporary workaround pending transformer priority or block-level composition in [Paseo #10486](https://github.com/getpaseo/paseo/issues/10486).
- Refresh the pinned host fixtures to Paseo 0.16.2. The host tests cover Full, Collapse tool calls, Collapse turns and chat Find. On 0.16.2, completed formula replies fold in Collapse turns. Use native-reply mode for folding formula replies on Paseo 0.14 through 0.15.4 or for finding formula source.
- Typecheck, lint and 119 tests pass with the pinned Paseo 0.13.2 SDKs and the no-save Paseo 0.16.2 SDKs, including Hermes and offline host tests for the GenUI handoff.

## 0.1.0-beta.8 — 2026-10-28

- Bundle markdown-it 14.3.3 instead of 14.3.2. It fixes two quadratic-time parsing problems: inline HTML with `html` enabled, which the plugin enables, and a long multi-line link reference definition. A crafted reply could otherwise stall the client while it parsed. Rendering is unchanged from beta.7.
- Update the development copy of `zod` to 4.6.7.

## 0.1.0-beta.7 — 2026-10-26

- Require Paseo 0.13.0 or newer (`>=0.13.0`) and drop Paseo 0.9 to 0.12. Those releases should keep beta.6.
- Render top-level blocks without a formula, such as tables, images, code, file links and HTML, with the host `Markdown` component from `@getpaseo/plugin/client/ui`. These blocks no longer force the whole reply native. Blocks that contain a formula keep the plugin renderer, so ordered lists keep their numbering. Link reference definitions are repeated in each host segment so reference links still resolve.
- Match the host Markdown text size, line height and block spacing, and drop the link underline so plugin links look like host links.
- Rename the Command Center actions to "Math: use native replies to search formula source" and "Math: render formulas". On Paseo 0.13.2, chat Find reaches rendered replies; only formula source still needs native-reply mode.
- Add the `zh-CN` manifest translation and `OVERVIEW.zh-CN.md`.
- Pin the SDK, client and protocol packages to 0.13.2. Replace the 0.8 and 0.9 host fixtures with seven unmodified v0.13.2 sources.
- `npm run check` passes: 5 files and 90 tests. Live-tested on a Paseo 0.13.2 daemon in the 0.13.2 web client; see the verification record.

## 0.1.0-beta.6 — 2026-10-18

- Publish on npm as `paseo-math-renderer`, so the Paseo registry can track new versions without a manual pull request. Rendering is unchanged from beta.5.
- The package contains the generated Markdown parser and embedded resvg WASM, and an `npm-shrinkwrap.json` for MathJax and resvg. Its manifest has no build steps because npm installs the runtime dependencies; the Git manifest keeps them.
- Move `markdown-it` to development dependencies. Only `prepare:markdown` reads it; the generated parser contains its code. `shared/markdown.ts` now takes its `Token` type from the generated parser, because Paseo also resolves type-only imports when it compiles the plugin.
- The packed package loaded and rendered inline and block formulas on an isolated Paseo 0.12.0-beta.3 daemon, installed from npm through a local registry and from the unpacked directory, in the 0.12.0-beta.3 web client.

## 0.1.0-beta.5 — 2026-10-18

- Typeset inline math. `\(...\)` and `$...$` inside paragraphs, headings, lists and quotes render as formula images on the text baseline. Tap a formula to see its LaTeX source; tap the source to switch back.
- Keep prices as text. Like Pandoc, `$` needs no space just inside either delimiter and no digit right after the closing `$`, so `$5 and $10` stays text. `\[...\]` and `$$...$$` in the middle of a paragraph and unclosed delimiters still keep their source.
- Keep punctuation after an inline formula on the formula's line. The plugin puts an invisible word joiner (U+2060) before the punctuation, so copied text contains that character.
- Raise the per-reply formula limit from 32 to 64, counting inline formulas. The render RPC now takes `display` and returns the image's depth below the baseline.
- Live-tested on a Paseo 0.12.0-beta.2 daemon with the hosted 0.11.4 web client and the 0.12.0-beta.3 web client. `npm run check` passes with the 0.9.2 and 0.11.4 packages. In the 0.11.4 web client, the most recent reply stays native after a page reload until the next turn; see the README limitations. In the 0.12.0-beta.3 web client, chat Find matches text in rendered replies.

## 0.1.0-beta.4 — 2026-09-28

- Require Paseo 0.9.0-beta.1 or newer (`>=0.9.0-beta.1`). The previous `<0.10.0` bound made the Paseo 0.10.0-beta.1 daemon reject the plugin. No newer API is adopted, so the minimum is unchanged.
- Build and test against the exact 0.9.2 SDK, client and protocol packages. The same checks also pass with the 0.10.0-beta.1 packages.
- Refresh the pinned host presentation, Markdown splitting and chat Find fixtures to Paseo v0.9.2, which are identical in v0.10.0-beta.1. The host now splits native history replies into Markdown block rows; tests assert that unsupported replies stay native and that native-reply mode resolves chat Find targets through the host message identity. Rendered formula rows still cannot be found.
- Loaded on a live 0.10.0-beta.1 daemon: the hosted web client rendered a block formula, and chat Find worked in native-reply mode. The desktop app and mobile remain unverified.

## 0.1.0-beta.3 — 2026-09-18

- Target Paseo 0.9.0-beta.1 and the 0.9 SDK. Keep streaming replies native and render supported whole replies after completion, avoiding repeated parsing and mid-stream ownership changes.
- Add client-local Command Center actions to restore native replies for chat Find and re-enable block formula rendering. Do not mutate history or host preferences.
- Open HTTP(S) links through the public host `openExternalUrl` API.
- Add pinned 0.9 host fixtures and regression coverage for mixed/oversized whole-message fallback, stable history identity, native tool modes and the remaining Find identity gap.
- Retain all parser, TeX and rendering bounds. Unsupported whole replies remain native; inline math and full native Markdown parity remain outside this beta.

## 0.1.0-beta.2

- Enable MathJax's bundled boldsymbol extension so valid formulas containing
  bold Greek symbols render, including the multivariate normal density.
- Fix the mobile startup error `Cannot read property 'prototype' of undefined`
  reproduced in Hermes while loading the Markdown parser's entity decoder.
- Prepare the pinned parser as function-based JavaScript with an ESM wrapper;
  generate it during installation and CI without committing compiled artifacts.
- Test complete client-bundle loading, streaming Markdown, fallback and cleanup
  in Node and the RN Hermes executable. On-device UI acceptance remains outstanding.

## 0.1.0-beta.1

First public experimental release, targeting Paseo 0.8.0.

- Render closed display-math delimiters and math fences in assistant reply bodies.
- Use local MathJax and embedded resvg WASM to produce PNGs for React Native.
- Preserve surrounding supported Markdown, incomplete source, and invalid formulas.
- Keep one muted English action row per formula: Show LaTeX and Copy LaTeX.
- Preserve manual source viewing across text/theme updates while mounted.
- Normalize one redundant display-delimiter pair inside math fences.
- Let the host derive unique source-relative replacement IDs for split reply rows.
- Include bounded rendering, source fallback, explicit retry and lifecycle cleanup.

This is block math only. Inline math, complete native Markdown parity, native mobile
acceptance and sustained resource stress testing are not complete. See README.md.
