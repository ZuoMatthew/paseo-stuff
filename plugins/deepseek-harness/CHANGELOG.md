# Changelog

## Unreleased

- Offer two **Always allow** choices on the DSH approval prompt, on by default:
  one stops asking for the same command, file, pattern or URL until the session
  ends, the other for every call from that tool ("Always allow pwsh for this
  session"). DSH defines only `allow_once` and `reject_once`; the plugin adds the
  choices and answers DSH with its own approval. Grants never reach DSH's
  approval policy and `DSH_DISABLE_ALLOW_ALWAYS=1` restores the two original
  choices.
- Present tool calls by their command, file, pattern or URL instead of the bare
  tool name, and name the permission prompt after the call it asks about. DSH
  sends every call as `title: <tool name>` with `kind: "other"` and asks with the
  tool-call ID alone, so Paseo rendered raw JSON and a generic "Tool" prompt.
  Permission options, decisions and every other frame are unchanged; unknown
  tools and unparsed arguments pass through, and `allow_always` still needs DSH.
- Include asynchronous model configuration updates received within the bounded
  catalog discovery window; do not delay real session opens. Allow 30 seconds
  for ACP initialization and preserve buffered frames and replay processing.

## 0.1.0-beta.25 — 2026-12-13

- Resolve relative DSH_HOME before launch so the CLI and local history replay
  use the same configuration root. Match the saved working directory and
  session ID so an unrelated log cannot hide the correct transcript.
- Remove private values from startup, status and ACP error diagnostics. Fall
  back to .env when the primary credential file is malformed.
- Reuse a valid image preview within one replay, preserving transcript order
  and the preview deadline.
- Official DSH 0.2.2-rc.5 still rejects duplicate session IDs across projects
  before the plugin receives a successful resume response.
  [#82](https://github.com/geoqiao/paseo-stuff/pull/82)

## 0.1.0-beta.24 — 2026-12-13

- Apply Paseo's system prompt to new and resumed DSH sessions. The connector
  appends it to the global `personaSuffix` using a private startup patch and
  preserves the composed row's other settings. An unreadable config or
  incompatible row stops the session from opening. Custom profiles with scoped
  or complete prompt overrides can replace the global suffix at runtime.
  Each `{{` receives a zero-width space to avoid DSH template expansion.
- Fix replay of v4 conversation history when informational events appear
  between a compaction marker and its replacement. Recognize equivalent
  workspace paths and give image previews a separate time budget so text can
  still be recovered. [#78](https://github.com/geoqiao/paseo-stuff/pull/78)
  [#79](https://github.com/geoqiao/paseo-stuff/pull/79)
- Reuse short-lived startup probes for unchanged standard ACP launches and
  batch image-cache reads. Preserve the provider-default reasoning choice
  when DSH acknowledges a setting without returning updated options. Add
  generated regression cases for version ordering, reasoning IDs and replay.
  [#79](https://github.com/geoqiao/paseo-stuff/pull/79)

## 0.1.0-beta.23 — 2026-11-30

- Fix the reasoning picker on Paseo 0.18.1 by discovering the effort choices
  for each DSH model. Custom models can show and select **Provider default**
  alongside the explicit efforts they support. [#70](https://github.com/geoqiao/paseo-stuff/issues/70)
- Typecheck, lint and all 283 tests pass with Paseo SDKs 0.11.4, 0.16.2 and
  0.18.1.

## 0.1.0-beta.22 — 2026-11-28

- Fix agent creation with custom DSH models that expose an empty provider-default
  reasoning effort. Paseo can select the default or a supported explicit effort.
  The provider-default selection also survives a session reload. [#70](https://github.com/geoqiao/paseo-stuff/issues/70)
- Restore supported image attachments as standalone previews in replayed DSH v4
  history. Missing images and preview failures leave a text placeholder so the
  surrounding conversation remains visible. [#65](https://github.com/geoqiao/paseo-stuff/pull/65)
- Typecheck, lint and 283 tests pass with Paseo SDKs 0.11.4 and 0.16.2.
  Official DSH 0.2.2-rc.5 on macOS passed isolated loopback checks for a custom
  model at provider default and high, and for the built-in DeepSeek Flash model.

## 0.1.0-beta.21 — 2026-11-13

- Preserve text/tool history when DSH 0.2.2-rc.2 records `team/mode` changes.
  Refresh the independently published v4 event catalog to all 63 types, with
  exact npm provenance and the upstream license retained.
- Cover the new metadata in replay and production-provider regressions. Keep
  unknown required records, unsupported attachments and recovery bounds intact.
- Verify the official rc.2 CLI/ACP/persistence distribution on Node 24.18.0:
  provider status, model/reasoning discovery, configuration and fresh-process
  persistence reopen after an official batch append of synthetic text and
  Team-mode events. No model calls or user configuration changes are needed.
- Typecheck, lint and 251 tests pass with pinned Paseo 0.11.4 and no-save
  0.15.4 SDKs. Update the isolated Windows CI tool lock to DSH rc.2 and keep
  plugin SDK pins, minimum requirements and installation state unchanged.

## 0.1.0-beta.20 — 2026-11-10

- Recognise all non-transcript event types in the published DSH 0.2.2-rc.1
  v4 catalog. Todo snapshots, approvals, retries, title requests, subagent and
  workspace metadata no longer discard otherwise valid text/tool history.
- Honour unknown informational events explicitly marked `ignorable: true`,
  including plugin records with arbitrary JSON payloads. Keep rejecting
  unknown required events, missing envelope data and unknown surface changes.
- Add an independently sourced 62-event catalog with provenance and license,
  plus regressions for complete history, unchanged logs and ignorable envelopes.
  Image/attachment replay and existing recovery bounds remain unchanged.

## 0.1.0-beta.19 — 2026-11-07

- Keep v4 history replay working when DSH 0.2.2-rc.1 records model/reasoning
  changes through ACP configuration. Treat `model/selection` as bookkeeping;
  preserve text/tool history.
- Restore original v4 history after context compaction and tool-output pruning.
  Omit rewrites only when correlated with the preceding marker. Support repeated
  prefix compaction with decreasing endpoint sequence numbers, retaining complete
  messages and tool output without duplicate summaries or checkpoints.
- Verify official DSH 0.2.2-rc.1 with the production provider on Node 24.18.0:
  initialization, capability mapping, catalog, session list, fresh-process
  persistence reopen and clean close, without credentials or model calls.
- Typecheck, lint and all 171 tests pass with the pinned Paseo 0.11.4 SDK and
  the no-save 0.15.3 target SDK. Keep minimum SDK pins unchanged.
- Update prerequisites for DSH's Node.js 24.9.0 minimum and document the
  retained resume bridge, v4 replay limits and default-image startup repair.
- Load the beta.19 tarball with runtime-only dependencies on an isolated Paseo
  0.15.3 daemon: running plugin, Ready diagnostic and model/reasoning discovery.
  Stop it gracefully without leftover processes. UI and real-model verification
  remain at Paseo 0.14.0 / DSH 0.2.1-rc.5.

## 0.1.0-beta.18 — 2026-10-31

- Repair DSH rc.5's stale official ACP startup default using a private process-only
  overlay. Default-config image prompts no longer require editing the DSH profile.
- Inspect the public configuration dump within bounded time/size; retain other ACP
  settings, explicit Paseo model choices and different custom routes. Keep DSH's
  actual capability negotiation and per-model validation.
- Remove the overlay with its process, never modify DSH configuration or package
  files, and cover startup inspection/cleanup with synthetic provider tests.

## 0.1.0-beta.17 — 2026-10-31

- After a successful context resume with history recovery requested, emit one
  nonfatal provider notice if the transcript log is missing, corrupt, unsupported,
  over the existing recovery limits or unreadable. Keep successful/empty replay,
  history-skipping opens, native load and failed opens silent.
- Use fixed plain-English reasons without transcript text, paths, credentials or
  raw errors. Preserve replay bounds and avoid synthetic assistant messages.
- Add synthetic provider/bridge coverage for ordering, session keys, duplicate
  responses, close/failure safety and privacy. Check exact image pass-through and
  document the separately verified image-capable ACP profile and replay limit.

## 0.1.0-beta.16 — 2026-10-31

- Replay recognised DSH v4 text transcripts before completing translated
  `session/load` requests, including user messages, reasoning, answers and tool
  calls/results. Native `session/load` remains unchanged. Fixes #43.
- Share `DSH_HOME` resolution with the Usage source and apply the session's
  environment over the daemon-resolved launch environment.
- Bound replay by time, compressed/decoded size and record count. Missing,
  corrupt, unsupported or changing logs safely keep context-only resume.
- Add synthetic multi-frame Zstandard, compatibility-stream and provider tests.
- Support Paseo 0.14.0 as the verification target. 0.14 already keys ACP chunk IDs
  by kind, so the reasoning tests now check distinct reasoning and answer IDs instead
  of exact IDs. The `:thought` shim stays for Paseo 0.11 to 0.13; behavior there is unchanged.
- Test DSH 0.2.1-rc.5, now both npm `latest` and `next`, and install it in the README.
- `npm run check` passes with the 0.11.4 and 0.14.0 SDKs. On a Paseo 0.14.0 daemon,
  a released idle runtime resumed with its context and without duplicate timeline rows.

## 0.1.0-beta.15 — 2026-10-28

- Update the runtime dependency `zod` from 4.4.3 to 4.6.7, which fixes
  [GHSA-mrhx-c7xc-m3w5](https://github.com/advisories/GHSA-mrhx-c7xc-m3w5), a memory
  exhaustion when validating oversized collections. `zod` validates the ACP messages
  from `dsh`. Behavior is unchanged from beta.14.

## 0.1.0-beta.14 — 2026-10-26

- Add a Simplified Chinese listing: `OVERVIEW.zh-CN.md` and a `zh-CN` description
  under `translations` in `paseo-plugin.json`. The registry reads `translations`;
  Paseo ignores it.
- Add the upgrade note for `DSH_PASEO_COMMAND` and `DSH_PASEO_PROFILE` to
  `OVERVIEW.md`, as the registry review of beta.13 suggested (getpaseo/plugins#670).
- Paseo 0.13.2 is the current support target, and the README installs DSH
  0.2.1-rc.3. Runtime code is unchanged from beta.13. Repository CI now loads the
  package and the Windows `dsh.cmd` launcher in a Paseo 0.13.2 daemon.
- `npm run check` passes with the 0.11.4 and 0.13.2 SDKs. The packed package ran real
  tool turns with DSH 0.2.1-rc.3 on a Paseo 0.13.2 daemon on macOS.

## 0.1.0-beta.13 — 2026-10-18

- **Requires Paseo 0.11.0 or later.** On Paseo 0.8 to 0.10, stay on beta.12.
- Launch DSH the way Paseo launches its own providers. The plugin registers
  the default command `dsh --profile acp`; the daemon finds it on PATH or
  applies `agents.providers.deepseek-harness.command` and passes the resolved
  executable and environment. Processes start with the SDK's `spawnProcess`
  and stop with `terminateProcess`, so a `dsh.cmd` launcher works on Windows
  and the whole process tree stops there. This replaces the hand-built Windows
  shell handling proposed in #27.
- **Breaking:** `DSH_PASEO_COMMAND` and `DSH_PASEO_PROFILE` are no longer
  read. Put the executable and profile in
  `agents.providers.deepseek-harness.command`.
- Add provider `status()`: an unreadable or too-old `dsh` now shows the
  provider as unavailable, and `paseo provider diagnostic deepseek-harness`
  gives the reason, before an agent is started.
- Add a DeepSeek usage source. The Usage panel shows the API balance from
  `https://api.deepseek.com/user/balance`, as text in the account's currency.
  The key is looked up in DSH's order (environment, `$DSH_HOME/.credentials.yaml`,
  `$DSH_HOME/.env`) on each fetch and is not stored. Adds the runtime
  dependencies `yaml` 2.9.1 and `zod` 4.4.3.
- Document that the displayed timeline is empty after an agent reload or
  daemon restart: Paseo rebuilds it from the provider's replay, and DSH does
  not replay.
- SDK development dependencies move from 0.9.2 to 0.11.4.
- Tests start the fake DSH peer through Node, so they no longer fail with
  `spawn EFTYPE` on Windows. A new Windows CI job loads the plugin in a Paseo
  0.11.4 daemon with the npm `dsh.cmd` launcher.

## 0.1.0-beta.12 — 2026-10-18

- Ship `npm-shrinkwrap.json` in the npm package. Paseo's registry requires a
  published lock for runtime dependencies, so the registry entry
  `geoqiao/deepseek-harness` stayed pinned to beta.10, which has no
  `icon.svg`, and `paseo plugin add geoqiao/deepseek-harness` still failed
  with `Invalid plugin provider icon "icon.svg"` (#28). `prepack` now writes
  the shrinkwrap from the production entries of `package-lock.json`; it locks
  `@agentclientprotocol/sdk` 1.4.0 with its resolved URL and integrity, and
  `postpack` removes it from the source tree.
- Runtime code is unchanged from beta.11.

## 0.1.0-beta.11 — 2026-10-11

- Fix npm installation on Paseo 0.11. The npm package omitted `icon.svg`, the
  icon the provider registers, and Paseo 0.11.2 rejects the plugin with
  `Invalid plugin provider icon "icon.svg"`. This affected the npm package and
  the registry entry `geoqiao/deepseek-harness`, which installs it; the Git
  source was not affected. The package now ships the icon, and a test checks
  that the registered icon is in the package `files` list.
- Ship `OVERVIEW.md` in the package for the Paseo plugin registry listing.
- Runtime code is unchanged from beta.10.

## 0.1.0-beta.10 — 2026-09-29

- Keep DSH reasoning out of assistant replies. dsh-acp sends thought and answer
  chunks with the same ACP `messageId`, which ACP defines as one message, so
  Paseo showed the reasoning again in the answer. The compatibility bridge adds
  `:thought` only to nonempty thought IDs; answer IDs, text, and metadata are
  preserved. Reported upstream as deepseek-harness#8235; the shim will be
  removed once DSH sends distinct IDs.
- Add regression coverage for incremental and interleaved chunks, missing IDs,
  restored sessions, and history updates during load/resume. The nine new
  cases pass with SDK 0.9.2 and 0.10.1; see `docs/compatibility.md` for
  verification scope, including a live Paseo 0.10.1 turn.

## 0.1.0-beta.9 — 2026-09-29

- Add a Cafe cover screenshot and publishable npm package metadata. The Git
  source build remains in the repository manifest; npm packages omit that build
  because its `npm ci` and `npm run check` steps require the lockfile, tests and
  development dependencies, while Paseo installs runtime dependencies for npm
  sources.
- No runtime code changes.

## 0.1.0-beta.8 — 2026-09-29

- Replace the exact DSH version allowlist with a minimum, `0.1.5-rc.1`, so new
  DSH releases are no longer rejected before they are listed. Beta.7 refused the
  official `0.2.0-rc.1`. Versions are compared by Semantic Versioning
  precedence; only older releases and unparseable `--version` output fail.
- Verify the official `0.2.0-rc.1` closure through the production provider
  factory (capabilities, catalog, session list, clean close), matching a
  `0.1.7-rc.2` control. No prompt or paid inference was used.

## 0.1.0-beta.7 — 2026-09-28

- Replace the manifest range `>=0.8.0 <0.10.0` with the minimum-only
  `>=0.8.0`, so Paseo 0.10 daemons no longer reject the plugin. Paseo defines
  this range as admitting later prereleases and breaking releases; it is not a
  compatibility promise for untested versions.
- Move the exact Paseo SDK dev dependencies to `0.9.2`. Typecheck, lint and all
  32 tests also pass against `0.9.0-beta.1` and `0.10.0-beta.1`. A live load
  and one real turn passed on a 0.10.0-beta.1 daemon; no live 0.9.x daemon was tested.
- Add the published DSH `0.1.7-rc.2` CLI/ACP closure to the exact runtime
  guard after an isolated official-closure ACP probe and a production provider
  factory initialize/catalog/close check. The guard now checks membership in
  the version list, still without prefix, range or build-metadata matching.
- Retain the narrow `session/load` to `session/resume` bridge, typed tool
  output projection, opaque model IDs, ACP SDK `1.4.0`, and the existing
  no-auto-approval policy.
- Update the pinned installation reference and verification record. No model
  prompt or paid inference was used for the isolated DSH `0.1.7-rc.2` check.

## 0.1.0-beta.6 — 2026-09-24

- Add the published DSH `0.1.7-rc.1` CLI/ACP closure to the exact runtime
  guard after an isolated official-closure ACP probe and a production provider
  factory initialize/close check.
- Retain exact rejection of untested DSH versions, the narrow
  `session/load` to `session/resume` bridge, typed tool output projection,
  opaque model IDs, and the existing no-auto-approval policy.
- Update the pinned installation reference and verification record. No model
  prompt or paid inference was used for this upstream compatibility check.

## 0.1.0-beta.5 — 2026-09-23

- Add the published DSH `0.1.7-alpha.2` CLI/ACP closure to the exact runtime
  guard after an isolated official-closure ACP probe and a production provider
  factory initialize/close check.
- Retain the narrow `session/load` to `session/resume` bridge, typed tool
  output projection, opaque model IDs, and the existing no-auto-approval policy.
- Update the pinned installation reference and verification record. No model
  prompt or paid inference was used for this upstream compatibility check.

## 0.1.0-beta.4 — 2026-09-18

- Migrate the plugin's exact Paseo SDK dependencies to `0.9.0-beta.1` and
  bound the manifest to `>=0.8.0 <0.10.0`.
- Add the published DSH `0.1.6-alpha.2` CLI/ACP closure to the exact runtime
  gate after real ACP control-surface and provider checks; retain `0.1.5-rc.1`
  and `0.1.5-rc.2` support.
- Keep the narrow `session/load` to `session/resume` bridge and typed tool
  output projection because both tested DSH ACP closures advertise resume
  without legacy load support.
- Verify the latest alpha's real persistence reopen and typed read-tool output
  with bounded synthetic prompts, without changing approval policy.
- Update pinned installation instructions and verification records for Paseo 0.9
  beta and the alpha DSH release.

## 0.1.0-beta.3

- Move development and releases to `geoqiao/paseo-stuff`, subdirectory `plugins/deepseek-harness`, retaining the `deepseek-harness` plugin ID.
- Update repository metadata, installation instructions and the existing Cafe pointer. Runtime and dependencies are unchanged from beta.2.
- Old standalone release tags remain unchanged. Installed Git sources do not migrate automatically; preserve the existing runtime ID and enable/disable choice when switching sources.

## 0.1.0-beta.2

- Follow-up to a separate code review; see `docs/code-review.md`.
- Redact JSON-quoted and space-separated credential labels in startup diagnostics,
  including escaped quoted values. Tests use synthetic secrets only.
- Preserve the version-probe timeout cause instead of reporting its cleanup exit.
- Report missing executable/cwd ambiguity honestly, and identify stable/build
  versions without accepting an untested prefix.
- Remove a redundant connection reference and clarify environment propagation.
- Typecheck/lint and 32 tests pass, including 13 additional regression cases.

## 0.1.0-beta.1

Initial beta release.

- Registers DeepSeek Harness as a Paseo provider with the public ACP shim.
- Launches the official DSH ACP profile without a shell.
- Bridges DSH session/resume to the shim private session/load expectation
  only when the initialized peer advertises resume but not load.
- Preserves DSH model, reasoning, MCP, image, tool, usage, permission and
  cancellation behavior without local session or credential storage.
- Supports and tests DSH 0.1.5-rc.1 and 0.1.5-rc.2.
- Closes connector resources during version probing, initialization and active
  prompts without allowing a post-close ACP child spawn.
- Owns pending connects and already-closing connections in async entry cleanup,
  fixing the installed-host IPC shutdown acknowledgement race.
- Records separate live public-SDK verification for both CLI versions; see the
  README for the exact scope and desktop/mobile limitations.
- Passes 19 automated tests and a repeated installed macOS Paseo 0.8.0 cycle:
  clean stop/start, complete tool output, restored context and retained history.
