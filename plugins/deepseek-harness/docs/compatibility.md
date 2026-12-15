# ACP reasoning compatibility

DSH's ACP bridge (`@deepseek-ai/dsh-acp`, `assistantUpdates`, still present in
0.1.7-rc.2 and 0.2.0-rc.1) sends a message's `agent_thought_chunk` and
`agent_message_chunk` with the same `messageId`. ACP v1
([Prompt Turn → Message IDs](https://agentclientprotocol.com/protocol/prompt-turn))
says chunks with the same `messageId` belong to the same message, and a thought
and an answer are different messages. Paseo SDK 0.9.2 and 0.10.1 follow that
rule: [`resolveChunkId()`](https://github.com/getpaseo/paseo/blob/v0.10.1/packages/plugin/src/server/acp-internal/connection.ts#L922)
keys buffers by the explicit ID regardless of chunk kind, so the reasoning is
prepended to the answer. Reported upstream as
[deepseek-harness#8235](https://github.com/deepseek-ai/deepseek-harness/discussions/8235).

The bridge appends `:thought` only to nonempty string IDs on
`agent_thought_chunk` notifications. Assistant IDs, text, and other fields are
unchanged; missing, null, empty, or malformed IDs retain existing behavior.
ACP 1.4.0 defines `MessageId` as a string (`zMessageId = z.string()`), so the
suffix needs no UUID conversion. It assumes native DSH IDs do not occupy the
suffixed thought namespace; observed DSH message IDs are UUIDs. Remove the shim
once dsh-acp sends distinct IDs for thought and answer chunks.

Verified 2026-09-29 with synthetic ACP peers and the real `runAcpProvider()`:

- SDK 0.9.2: the nine tests in `server/reasoning.test.ts` went from eight
  failures plus the passing no-ID control to nine passes. Typecheck, lint,
  and the full suite pass (74 tests / 3 files).
- Installed Paseo 0.10.1 SDK: the same nine cases changed from eight failures
  to nine passes. For this isolated check, TypeScript was transpiled locally,
  the test registration import was changed from Vitest to `node:test`, and the
  SDK import targeted the app's bundled module. Electron's helper ran in Node
  mode.
- Cases cover exact `Thinking.` / `Answer.` separation, multiple chunks,
  thought/text interleaving with stable IDs, unchanged answer `messageId`,
  no-ID fallback grouping, native load, and the load-to-resume translation.
  History updates before load acknowledgment are checked at the bridge
  boundary; SDK integration checks turns after restore. At that verification date DSH resumed
  without replay, and the 0.10.1 SDK could drop pre-acknowledgment replay because it
  assigns its native session ID after the load response. This shim does not
  change that separate limitation or the SDK's grouping of interleaved blocks.

Live check, 2026-09-29: the installed plugin was reloaded from the fix on a
macOS Paseo 0.10.1 daemon, and one DSH turn ran with `deepseek-v4-flash`
(thinking High). In the hosted web client, the reasoning appeared only in the
collapsed Thinking block and the answer contained only the reply text. Mobile
was not checked. The shim does not repair host timeline items stored before
the fix. The plugin's minimum Paseo requirement is unchanged.

## v4 session history replay

The compatibility stream now replays recognised v4 logs before a successful
translated load response; native load and resume errors bypass it. The historical
0.10.1 observation above is not the current 0.13.2 and 0.14.0 contract: Paseo 0.13
and 0.14 admit updates in its load replay window. The provider regression checks that
window on 0.13.2 and 0.14.0 and explicitly records the empty-history behavior of the minimum 0.11.4
SDK. See [verification.md](verification.md) for the executed checks and limits.

The beta.21 reader recognises all 63 event types from the published DSH
0.2.2-rc.2 v4 catalog, including `team/mode`. It displays the four conversation/tool types and omits
auxiliary metadata, matching the ACP presentation scope. Unknown events may be
omitted only with DSH's explicit `ignorable: true` envelope and no surface
operation or source references; their payload can be any JSON value. Unknown
required events and unknown content blocks still prevent replay. Image replay uses
Paseo 0.16.2's cross-platform PNG, JPEG, GIF and WebP preview formats. Missing
source files, unsupported formats and preview failures leave text placeholders
while preserving the transcript. The daemon user's private cache holds up to
8 MiB per image, 64 MiB and 128 files. New cache entries trigger expiry after seven
days of inactivity and evict the least recently used previews when space is
needed. Synthetic catalog coverage and a macOS 0.15.3 desktop reload are recorded
in verification.

## DSH 0.2.2-rc.5

The rc.5 release changes web-search routing. The published CLI entry, ACP,
Session and persistence JavaScript used by the provider matches rc.4.
The published beta.21 provider passes no-inference startup, catalog,
configuration, list and fresh-process history replay against the official
rc.5 CLI with SDK 0.16.2. Its default ACP model still differs from the base
profile, so the existing startup overlay remains in use.
See [verification.md](verification.md) for the checks and their scope.

## DSH 0.2.2-rc.4

The rc.4 release retains the rc.3 CLI, ACP, Session and persistence implementation
sources. The published ACP, Session and persistence JavaScript also matches
byte for byte, including all 63 v4 event types. The published beta.21 provider
passes initialization, model/reasoning configuration, listing and fresh-process
replay of official batched text and Team-mode records with SDK 0.16.1 on
Node 24.18.0. The existing resume, reasoning-ID and image-startup adapters
remain necessary. See [verification.md](verification.md) for the executed checks.

## DSH 0.2.2-rc.3

The rc.3 release tags retain the rc.2 CLI, ACP, Session and persistence
implementation sources. Their published ACP, Session and persistence JavaScript
also matches byte for byte. Beta.21 passes no-inference production-provider
initialization, model/reasoning configuration, listing and fresh-process replay
of official batched text and Team-mode records with SDK 0.15.4 on Node 24.18.0.
All 63 event types and the existing resume, reasoning-ID and image-startup
adapter conditions remain unchanged. See [verification.md](verification.md) for
the package and tagged-source evidence and device limits.

## Paseo 0.15.4 and DSH 0.2.2-rc.2

The 0.15.4 public SDK retains the resolved launch and ACP load-replay interfaces.
Typecheck, lint and 251 tests pass with both the pinned 0.11.4 SDK and no-save
0.15.4 SDK. The production provider also passes official DSH 0.2.2-rc.2
initialization, catalog/list, configuration and fresh-process persistence reopen after
an official batch append of synthetic text and Team-mode events, plus cleanup
on Node 24.18.0 without model calls. DSH now requires Node 24.9+ for its CLI;
the plugin's Node 22.19+ requirement remains useful for older DSH versions.

Compared with 0.2.1-rc.5, the
[ACP configuration path](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.2-rc.1/packages/acp/acp/src/index.ts)
now delegates model changes to the Agent's durable model selection. A configured
session records `model/selection` events even before a model prompt. Beta.19
skips those bookkeeping events so they do not discard the transcript or produce
an unsupported-history warning. Its tarball also
loads as running with runtime-only dependencies on an isolated 0.15.3 daemon;
provider diagnostic and model/reasoning discovery pass without model calls.

The official peer still advertises resume without legacy load, shares reasoning
and answer message IDs, writes v4 logs and ships the stale default ACP model.
The existing resume, reasoning and image-startup adapters remain in place.
The raw ACP advertises images as disabled; the private startup repair enables
the real image capability without changing user configuration.

The current
[surface implementation](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.2-rc.1/packages/core/session/src/surface.ts)
orders replacement ranges by surface position. Event sequence IDs can be
non-monotonic after replacement, so numeric start/end ordering is not a valid
compaction assumption. Beta.19 recognises replacements correlated with the preceding
compaction marker without requiring numerically increasing endpoints. Original
messages and full tool output remain visible after compaction/pruning, including
repeated prefix compaction. Unknown replacements retain the safe fallback.
See [verification.md](verification.md) for scope and evidence.

## Paseo 0.14.0

Paseo 0.14 keys each ACP chunk ID by its kind (getpaseo/paseo#7272), so a reasoning
chunk and an answer chunk with the same native message ID no longer share a timeline
ID. The `:thought` suffix from the 0.1.0-beta.13 fix is then redundant but harmless:
it renames only the reasoning row. It stays, because 0.11 to 0.13 still need it. The
reasoning tests now assert distinct IDs and that only the answer keeps `messageId`,
so they pass under both SDK lines.

0.14 also releases an idle agent's runtime after 60 minutes. The ACP shim does not
advertise `session.can_stop_runtime`, so the host releases DSH sessions too, then
resumes them through `session/load` with history replay on the next prompt. The
agent manager treats an existing durable timeline as already primed and does not
append the provider replay. A live 0.14.0 check confirmed that the resumed agent kept
its context and that the timeline gained only the new turn.

## Paseo 0.16.0

Typecheck, lint and all 251 regression tests pass with the published 0.16.0 SDK.
Minimum requirements and the 0.11.4 development pins are unchanged. The official
DSH rc.3 process and persistence checks above used SDK 0.15.4; no new model turn
or live UI check was performed for 0.16.0.

## Tool and permission presentation (2026-12-14)

DSH's ACP bridge reports every call as `title: <tool name>` with `kind: "other"`,
and asks for permission with `toolCall: { toolCallId }` only and two options
(`allow_once`, `reject_once`). ACP clients render a tool card and the approval
prompt from those fields, so the call read as `pwsh` with raw JSON beneath it and
the prompt fell back to "Tool" plus the same JSON.

The compatibility stream now names each call from its own arguments: `execute`
with the first command line for `bash`/`pwsh`, `edit` with the file for
`edit`/`write`/`apply_patch` (the envelope's first `*** Update File:`), `read`
with the path, `search` with the pattern for `grep`/`glob`, and `fetch` with the
URL or first query. Titles are one collapsed line of at most 160 characters.
`locations` is filled only when the peer sent none. The last 256 calls are
remembered so `session/request_permission` can carry the same `title`, `kind` and
`rawInput`, which is what the prompt displays.

Everything else stays DSH's: `status`, `content`, the existing `rawOutput`
projection, permission `options` and every decision. Unknown tools, malformed
arguments and an empty command pass through unchanged, and a peer that already
sends `title`/`kind` keeps its own values. The separate Always allow projection
below adds two `allow_always` choices; it never changes DSH's own option ids or
decisions. Timelines stored before this change keep their old rows.

## Always allow (2026-12-14)

DSH defines only `allow_once` and `reject_once`, so the client cannot grant an
operation for the rest of a session. The compatibility stream adds two options
to the request Paseo renders: `paseo-allow-always` (named **Always allow**) and
`paseo-allow-tool` (named **Always allow <tool> for this session**), both with
`kind: allow_always`. When the client selects either, the stream answers DSH with
`allow-once` — the only approval DSH knows — and remembers that scope.

The first scope is the operation named by the enriched tool call: the same
command line, `file_path`, `pattern` or `url`, keyed with its `kind`. The second
scope is the tool that made the call (e.g. `pwsh`), so any later command from that
tool is answered without a prompt. A different operation still asks under the
first grant, and a different tool still asks under the second. A call with none of
those operation fields asks every time because it cannot be named safely. Grants
live in the ACP stream (one session): a new or resumed session starts empty, and
nothing is written to DSH's `approval/policy`. A peer that already offers
`allow_always` keeps its own options and is never answered for. Set
`DSH_DISABLE_ALLOW_ALWAYS=1` in the daemon or session environment to pass DSH's
two choices through unchanged.

This is a client-side projection only: DSH still records the operation as
approved once, so its own approval counters and telemetry cannot distinguish a
repeated grant from a fresh one.
