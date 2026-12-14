# Installing this fork

A runbook for an agent asked to install, or move a host onto, the maintained
fork of this plugin. Follow the steps in order and stop at the first failed
gate; do not improvise a source or a directory layout.

## Target

| Item | Value |
| --- | --- |
| Source | `git:ZuoMatthew/paseo-stuff:plugins/deepseek-harness` |
| Ref | `main` (or an explicit commit when a host must stay pinned) |
| Runtime ID | `deepseek-harness` — keep it, or the provider ID changes |
| Requirements | Paseo `>=0.11.0`; the `git:` prefix is mandatory |

Only managed installs are supported for daily use. A directory install runs the
checkout you point at, so moving or deleting that checkout breaks the plugin.

## 0. Preconditions

```sh
paseo --version
paseo daemon status --json
```

Continue only when the daemon is reachable and its home is the host you mean to
change. If `pluginsEnabled` is missing or `false` in `<paseo-home>/config.json`,
stop and ask the user before enabling plugins: plugins are trusted, unsandboxed
code that runs on the daemon host.

## 1. Inspect what is installed

```sh
paseo plugin ls deepseek-harness --json
```

Read `installation.identity.kind`:

- `git` with remote `ZuoMatthew/paseo-stuff` → go to step 3.
- `npm`, a registry identity, a `directory` path, or no entry → go to step 2.

## 2. Switch the source

Removing an installation also deletes that plugin's saved settings. Check
`<paseo-home>/plugin-settings/<id>/` and ask the user before removing if it
holds anything.

```sh
paseo plugin remove deepseek-harness
paseo plugin add git:ZuoMatthew/paseo-stuff:plugins/deepseek-harness --ref main
```

The build runs `npm ci` followed by `npm run typecheck`; the full test suite
gates CI instead, so an install should not take more than a couple of minutes.

## 3. Update an existing Git install

```sh
paseo plugin update deepseek-harness --yes
```

`--yes` is required in a non-interactive shell; without it the CLI answers
`Confirmation required; rerun with --yes`. The command does not follow `main` on
its own, so run it after every push.

## 4. Verify

```sh
paseo plugin ls deepseek-harness --json
paseo provider diagnostic deepseek-harness
paseo provider models deepseek-harness --json
```

Gates, in order:

1. `status` is `running` and `installation.identity.kind` is `git`.
2. `Status: Ready`, with a non-zero `Models` count, in the diagnostic.
3. The model list contains every provider route the DSH profile supplies.

Models from a provider that registers asynchronously — `workbuddy` in the
`acp` profile — appear only while that desktop app is signed in. Their absence
is a sign-in fact, not an install failure; do not remove or reinstall to "fix" it.

## Do not

- Do not install by directory path on a host that is used day to day.
- Do not copy `node_modules`, or vendor the plugin into another folder.
- Do not edit anything under `<paseo-home>/plugins/deepseek-harness/…/checkout`;
  `plugin update` replaces that tree.
- Do not restart the daemon to load a change. Source edits need
  `paseo plugin reload deepseek-harness`; a source or config change needs
  `paseo plugin update` or `paseo reload`.
- Do not fall back to the registry entry `geoqiao/deepseek-harness` when
  asynchronous provider models are required: the published package predates the
  discovery fix and silently drops them.
- Do not echo values from `config.json`, `.credentials.yaml`, `.env` or plugin
  logs into a reply.

## Failure modes

| Symptom | Action |
| --- | --- |
| `Confirmation required; rerun with --yes` | Re-run with `--yes`. |
| `Plugin build command failed … "npm" "run" "typecheck"` | Retry once; if it repeats, capture the message and stop — the checkout or lockfile is broken. |
| `Plugin build command failed … "npm" "run" "check"` | The host is installing an older commit whose build still runs the suite; update to the latest `main`. |
| `Status: Error: … did not initialize` | Cold start. Wait for it to settle and re-check; ACP initialization allows 30s. Repeated failures are a real diagnostic. |
| Provider Ready but a provider route is missing | Check that route's sign-in; the catalog only reports what DSH lists. |
| `no adapter registered for provider …` | A DSH bundle registered asynchronously and lost the race; reload the plugin and re-check the model list. |

## Rollback

Back to a published version:

```sh
paseo plugin remove deepseek-harness
paseo plugin add geoqiao/deepseek-harness
```

Stay on a specific fork commit:

```sh
paseo plugin remove deepseek-harness
paseo plugin add git:ZuoMatthew/paseo-stuff:plugins/deepseek-harness --ref <commit>
```
