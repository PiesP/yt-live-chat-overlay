# Resident pending selection experiment

This prototype starts with the numeric priority/eligibility state of #522. TypeScript and Rust retain up to 1,000 slots and an ordered eligible index for each renderer priority. The exact incumbent reconstructs priority groups from an eligible snapshot. The prototype reads the already resident groups and returns at most 32 generation-bound handles in drain order. Cursor lookup is binary within the eligible group. Insertion at the tail and priority-local moves avoid constructing a full snapshot on each selection. Deferral, re-enabling, and removal may shift entries within their priority group. Reused slots advance their generation. Worker-style same-priority replacement retains FIFO position and rechecks placement eligibility.

The experiment runs in repository tests and has no distribution entry point. The caller still owns payloads, renderer epoch, cross-priority replacement, queue admission/eviction, clock reads and actual attempt settlement. Rust accepts ordered scalar mutation calls. Its selection returns a count and a memory view with the ordered handles. The copy-only control writes the recorded exact result into the same output layout. It controls result movement alone. Neither the synthetic boundary nor a 32-attempt output implies a 4 ms execution bound.

## Reproduce

Use the repository's prepared Node/pnpm toolchain and frozen install. The same tests can load the standalone module built from a Rust installation with the target already available.

```bash
source /home/piesp/.config/shell/env.sh
vp test run --project=unit test/unit/core/resident-pending-selector.test.ts test/unit/core/drain-batch.test.ts
rustc --edition=2024 --target wasm32-unknown-unknown --crate-type cdylib \
  -Dwarnings -Copt-level=3 -Cpanic=abort -Cstrip=symbols --remap-path-prefix="$PWD"=. \
  tooling/experiments/resident-scheduler/pending_selector.rs -o /absolute/scratch/pending-selector.wasm
OVERLAY_RESIDENT_PENDING_WASM=/absolute/scratch/pending-selector.wasm \
  vp test run --project=unit test/unit/core/resident-pending-selector.test.ts test/unit/core/drain-batch.test.ts
```

The stock oracle uses the production selector, ordinary-service rule and interrupted-priority rule over a seeded 350-frame selection tape. Fixed checks cover the supported priorities, ordering, omission, capacity, deferral, same-priority replacement, reset and stale generations. The optional Rust arm separately executes the compiled selection and copy-only calls on the same expected values. The tape models interrupted work by selecting a deterministic attempt count. It supplies no wall-clock timing, resolved lane/motion parity, continuous compositor evidence or live service results.

A product trial needs a distinct resident geometry/reservation and drain-ownership design, a qualified independent stock run, and the original Main/Worker budget, service, presentation and performance gates.

## Resident collision reservations

The second, independent component retains committed motion plans and per-lane
numeric membership ordered by visible exit across placement checks. Both
renderers currently collect neighboring lane members into a Set. They skip
members with sufficient vertical clearance, reconstruct motion for each
remaining member they examine, and stop at the first blocker. This trial computes the
motion plan on update and skips the prefix whose visible exit is at or
before the candidate's earliest relevant time. The protected comparator
requires a nonempty common visible interval, so this conservative cutoff
does not remove a possible collision. The exact comparator handles the
remaining slots, each at most once per query. It uses the supported maximum
active message count (300) and admits up to 1,024 lanes in the experimental
index.

The host publishes a complete geometry snapshot under a new epoch for resize,
mode changes, pause reflow, and seek. Within an epoch, each contiguous revision
applies a bounded batch with at most one mutation per slot. Duplicate,
skipped, stale, and malformed operations refuse the batch before publication.
Queries require the exact committed epoch and revision. Inserts fence reused
slots by generation, refreshes preserve the live generation, and removals
require the live generation to match. Hosts that cannot express a boundary
with these inputs need an explicit fallback before using the prototype.

```bash
source /home/piesp/.config/shell/env.sh
vp test run --project=unit test/unit/core/resident-reservations.test.ts \
  test/unit/core/message-schedule.test.ts test/unit/core/message-reflow.test.ts
```

The test oracle recreates the protected Main/Worker per-lane collection and
uses the production geometry and motion functions over a seeded tape of
5,120 candidate queries. The tests separately cover the exact vertical
epsilon, horizontal headway and visible-interval boundaries, atomic residency
across a synthetic yield, an invalid seed, duplicate/missing mutations, and
resize and seek invalidation. Operation-count controls exercise 300 active
entries, a full retirement delta, a late blocker after 299 expired entries
and reuse of a computed plan. Counts establish
the current boundary's work shape. The experiment does not send actual
Worker messages, change render or timing policy, or perform an installed
product measurement. The pending-selection Rust/WASM artifact and this
TypeScript geometry trial are separate experimental arms.

## Disposition and reuse

Retain these components as comparison fixtures for [#522](https://github.com/PiesP/yt-live-chat-overlay/issues/522).
The shipping renderer remains the reference. Retire the prototypes when the
scheduler comparison concludes or a replacement covers the same controls.
Recheck the fixtures whenever production priorities, drain order, geometry
or motion rules change.

A priority-changing edit requires the host's pending order. The Worker replaces
the row in place before a stable sort. Removing a paid row and appending its
ordinary replacement can put it behind a younger ordinary peer. The two-slot
control demonstrates this mismatch in TypeScript and Rust. See the
[combined Worker comparison](https://github.com/PiesP/yt-live-chat-overlay/issues/522#issuecomment-7665651578)
for the order-preserving alternatives. Neither prototype implements that host
integration. Missing reset geometry rejects the proposed epoch and leaves
the previous snapshot available.
