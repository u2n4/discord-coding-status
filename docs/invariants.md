# Presence invariants and regression checks

Run `npm test` for the suite. After a build, `node scripts/bench-t3.js` measures
100 reads following 20 warm-up reads on a synthetic database with 512 threads
and 100,000 earlier events indexed by kind, stream and sequence.
An optional argument points to a previous build's dist directory for alternating
measurements. Use a build that already understands thread opens. The script
checks the model after each change. Timings exclude Discord rendering.

## Why checking changed threads is sufficient

Order eligible threads by the pair (has a visit or open, latest time in ms),
using the update time only when neither timestamp exists. Let w be the unique
previous winner, r its previous rank, and D the set of changed thread IDs.
Let C consist of w and D, after filtering out rows no longer eligible.

Assume every eligibility or rank change since the last read belongs to D.
Every current row outside C was eligible before, was different from w, and
has unchanged rank strictly below r. If the maximum rank in C is at least r,
every global maximizer must belong to C. In particular, no outside row can
tie that maximum. This proves the restricted query and the full scan have
the same winning set under the stated assumption.

The reader uses one read transaction and only the sequence and stream IDs of
thread events in a contiguous, bounded projection interval. It falls back to
a full scan for a missing or incompatible cursor, a gap, a previous tie,
an unvisited winner, or a missing or lower new maximum. The argument assumes
T3 records changed threads in the projection event stream. It does not cover
an out-of-band editor making unlogged changes alongside logged writes.

A counterexample to checking only two rows is three equal timestamps with
models A, A, B. A two-row limit can return A. The reader examines the entire
winning set. A disagreement suppresses the model. Matching selections can
name a model but cannot identify the thread that owns a draft.

## Regression coverage

| Earlier failure or risk | Check | Scope |
| --- | --- | --- |
| Idle thread switches and rounded ties | `t3-presence.test.js` compares a seeded update sequence to an independent maximum, with archival, deletion, invalid times and missing events | SQLite fixtures |
| Lost unsent provider selection | Every ordered pair of five providers switches out and back, followed by draft deletion | LevelDB fixtures |
| Reused log keeps an old pick | Replace same-length values at different modification times | File fixture |
| Stream noise causes repeated full presence passes | 24 changes with the same visible result, followed by a real switch | Snapshot comparison |
| Background tool steals focus | `presence-invariants.property.test.js` enumerates 128 live sets and 81 focus pairs | Exhaustive over the named domain |
| Wrong Muse instance | Foreground and unmatched process choices in two arrival orders | Synthetic bindings |
| Agent and effort labels leak extra detail | Hidden levels, combined Ultracode, repeated agents, focused model and payload limits | Generated input families |
| Tool events or nested T3 hooks add unnecessary work | All subsets of six lifecycle events and two T3 markers across five providers | Hook filtering and isolated CLI processes |
| Short reads change the selected model | `hook-cost.property.test.js` exercises split UTF-8, malformed tails, read boundaries, and independent model and effort precedence | Synthetic transcripts |
| Installer starts a native binary as JavaScript or matches an editor | Launcher and command-line matrices, plus existing platform integration tests | Command construction |

These checks cover specific decisions. Real operating system scheduling,
Discord visibility, provider billing, and future T3 schema changes are
outside the proof.
