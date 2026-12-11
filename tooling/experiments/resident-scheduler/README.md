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
