# Fast focus switching

Display contract is unchanged: Discord shows only `Playing <AI App>` plus
`Model: <raw model id>` when the model is positively bound. Unknown models stay
absent. Privacy, config keys, Discord IDs, hooks, lifecycle isolation, and the
atomic state retry are preserved.

## Architecture

- Slow health census (10s, `POLL_INTERVAL_MS`): full `Win32_Process` snapshot
  replaces the cache in `src/adapters/system/process-cache.ts`.
- Fast path (focus/hook/model events): reads the cache only. Unknown foreground
  PIDs merge a small targeted subtree (root + descendants, depth <= 4) with
  single-flight + 2s TTL dedup. No full census ever runs at sampler rate.
- Windows setup compiles two C# sources into one local executable using
  the .NET Framework compiler. The npm package contains only sources.
  A SHA-256 digest in the installed runtime identifies the binary in the
  sibling cache. The foreground and census workers run independently.
- The foreground worker listens for `EVENT_SYSTEM_FOREGROUND` and writes only
  a numeric PID on change. A 1 s check covers missed events. The sampling
  interval applies only when Windows cannot install the event hook.
- The census worker queries the same Win32_Process fields and executable
  filter as PowerShell. An idle worker can answer a targeted PID or parent
  query on the same pipe. Busy or unavailable workers use the original
  bounded PowerShell lookup. Process details stay local.
- Last-focused memory (`src/core/selection/last-focused.ts`): remembers the
  last displayable alive AI family. Null/browser/Discord/game focus retains it;
  the entry clears only when its family leaves the alive displayable set, never
  because another hook is newer. Missing-ID families are excluded by the caller
  and can neither be remembered nor blank a configured tool.
- Muse instance selection (`src/core/selection/muse-instance.ts`): competing
  Muse hook sessions resolve by positive binding, not newest-hook. The session
  bound to the Muse PID under the focused console wins; else the retained
  last-focused instance; else the family stays app-only. Binding-invalid
  (dead PID / creation mismatch) sessions are excluded, and shared terminal
  panes fail closed. Reuses the cached process snapshot and foreground PID —
  no new census.
- Selected-model watch (`src/adapters/system/selected-model-watch.ts`): watches
  ONLY the currently selected positively bound Muse exec session file so bound
  model switches publish without a new focus event. No global inference; bare
  TUI, ambiguous, and unbound tools stay unwatched and app-only.
- Publish order (`updateActivities`): the new target is published BEFORE the
  previous app is cleared, so a not-yet-ready connection never blanks Discord.
  When the new target cannot publish, the previous activity is retained and the
  next pass retries. Signature dedup is retained. No numeric Discord rate limit
  is assumed (official `SET_ACTIVITY` docs publish none); rapid events are
  coalesced by generation and RPC errors/backpressure trigger retry.

## Native-helper lifecycle

- Normal daemon exit: daemon closes the helper stdin (EOF) and SIGTERMs the
  child, with a SIGKILL fallback. No orphan, no new scheduled task.
- The standalone workers wait on the parent process handle and exit on
  stdin EOF. A failed worker can fall back independently to PowerShell.
- Set `DISCORD_CODING_STATUS_WINDOWS_HELPER=0` before starting the daemon to
  use PowerShell for both workers. This is also the default for source
  builds without setup, missing compilers or a mismatched executable.
- `DISCORD_CODING_STATUS_FOREGROUND_WATCH=off` disables the foreground watcher.
  `DISCORD_CODING_STATUS_FOREGROUND_SAMPLE_MS` overrides its polling fallback
  (120 ms by default, clamped to 50–1000 ms).

## Observation interface

- `getForegroundWatcherStats()` (`dist/adapters/system/foreground-watch`):
  `{ available, backend, pid, startedAt, sampleMs, changes, lastPid, restarts,
  lastError, uptimeMs, estimatedSamples }`.
- `getProcessCacheStats()` (`dist/adapters/system/process-cache`):
  `{ size, updatedAt, refreshAttempts, refreshSucceeded, refreshDeduped,
  lastRefreshMs, inFlight }`.
- Daemon log lines: `Foreground watcher started (PID <pid>, <backend>, <ms>ms fallback).`,
  `Foreground PID changed to ...`, `Fast pass ...`, `Watching selected Muse
  model file ...`.

Measure the daemon together with its child processes. Private working set
excludes shared pages. Divide CPU time by elapsed time and the number of
logical processors to get the fraction of system CPU used.

Focus->RPC-ACK is measured separately from visible Discord UI rendering: the
benchmark below times daemon-side publish to a fake ACK; Manager measures live
UI switches afterward with manual A/B/Discord changes.

## Tests and benchmark (safe, isolated)

```powershell
npm run build
node --test --test-concurrency=1 test/fast-focus-switching.test.js
npm test
node scripts/bench-fast-focus.js --iterations=50
```

- `fast-focus-switching.test.js` covers A->B->Discord/browser retention, game
  ignore, dead-B fallback, missing-ID exclusion, bound model change without
  focus, rapid A/B latest-wins, cache/dedup bounds, sampler script properties,
  and helper normal/parent-death/stdin-EOF cleanup. Daemon cases use tmpdir
  isolation (`createTestEnvironment`); no real task, config, or runtime is
  touched; no UI automation.
- `bench-fast-focus.js` is bounded (default 50, max 200 iterations, fake RPC
  ACK, controlled snapshot, no network/daemon). Provisional warm target
  250-500ms focus->RPC-ACK until measured live.

## Limitations

- Process death is observed at the next slow census (<=10s) or targeted
  refresh; focus switches themselves are fast.
- Hook-only mode (`PROCESS_DETECTION=off`) has no PID attribution, so
  foreground retention needs detection on (production default).
- The sampler is Windows-only. macOS and Linux rely on hook events and process snapshots.
- `estimatedSamples` is uptime/sampleMs, not an observed tick counter, because
  the helper emits only on PID change by design.
