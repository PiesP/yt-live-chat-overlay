# Hosted overlay comparison

Use **Actions → Overlay performance → Run workflow** on a reviewed ref.
Use full commit SHAs reachable from that checkout. The manual baseline
defaults to `143a37548a968ae56756c88cf8ee9a0e96ddb062`, before fixed-layout
reuse. B defaults to the selected ref. For same-repository harness PRs,
compare the event's base SHA with its merge ref. Older measurements against
`b496a29e151819767be2c6cedba7d92c5e79941f` predate changes to the rendered
pixels and cannot qualify the new fixed-mode comparisons. Use a new run to
replicate a result.
The workflow is read-only, advisory and independent of release publication.

## What runs

Two distinct Ubuntu runners each execute all samples serially in pinned
Chromium. Both arms use the host checkout's Vite, path mappings, dependency
graph outside src and pinned browser-core. The harness reads application
sources from Git, substitutes a controlled platform Worker URL resolver
and inserts identical timing and completed-draw markers in the renderer
loops. Only these benchmark bundles are instrumented. Missing or ambiguous
markers fail the build. Use compatible revisions with these entry points.
Each observation has a fresh page and a fresh CanvasRenderer. Network
requests are blocked except for the locally fulfilled fixture document.
The Worker route uses the actual manager, protocol, Web Worker and
transferred OffscreenCanvas. A fallback invalidates the sample.

The deterministic replay-mode mix includes English, Korean, Japanese,
Arabic, Unicode symbols, moderator messages, Super Chats and memberships.
It starts at renderer ingress, bypassing polling, translation, external
images, live rate limiting and real Replay seek behavior. It does not
qualify YouTube, extension injection, public Worker availability, historical
input accounting, actual monitor latency or long-session memory.

- **mixed-main / mixed-worker** time a 16-message burst until the host sees
  the first complete top-mode frame with all 16 distinct IDs. Include the
  matching admission receipt in Worker mode. This is simultaneous drawing,
  not just an empty queue.
- **worker-batches** use the overlay's user pause and verify the Worker remains
  paused in the final snapshot. Warmups also exercise a visibility pause and
  resume before submission. Send 12 ordered batches of 20 and
  wait for each matching receipt before continuing. Time through the final
  admission. Outside timing verify the actual pending IDs from a Worker
  snapshot. Older protocols report aggregate admission. Check every
  per-message outcome when supplied. The P95 round trip starts at postMessage.
  This case does not claim the 240 messages were displayed.
- **render-main / render-worker** use scrolling mode with the mixed input.
  **single-main / single-worker** isolate 16 ordinary single-segment scrolling
  messages with longer English, Korean, Japanese and Chinese sentences within
  the 80-code-point display limit. Each frame must retain input order.
  **top-main / top-worker**
  and **bottom-main / bottom-worker** use the mixed input’s text and authors with ordinary messages only,
  so paid animations do not change the comparison image. Each of the eight cases sums time inside
  48 consecutive render callbacks after 12 complete warm frames. All 60
  frames remain in the report. The first 12 are excluded from the sum and
  frame-interval P95.
  Require all 16 unique IDs on each frame. The report separates this sum
  from elapsed wall time including startup and waiting, and the P95 interval
  between callback starts. Neither is a measurement of GPU completion.

After timing, fixed comparisons require matching full-size Canvas RGBA hashes
and final draw order across all samples on each runner. Other drawing cases
check a downscaled readback for nonzero alpha only.
A 1280×1440 viewport at DPR 1 leaves space for the full mix. In a separate
1000-pixel-high setup trial, cards and lane reservations prevented all
16 top-mode messages from appearing at once. Do not infer behavior on
shorter screens from the larger viewport.

## Controls

Align submission with an animation frame after setup to limit phase noise.
Warm up A twice and B once. Rotate A/A, A/B and A against A with 5 ms
or 300 ms injected in seven paired blocks. Reverse the initial order on
the second VM. Inject a timed wait before ingress for mixed and batch
tests. In render tests insert a single synchronous stall in the 25th
measured callback. Never include controls in the unmodified A/B samples.

The raw evidence keeps the original millisecond samples. After validation,
the analyzer rounds each elapsed time and measured delay to the nearest
nanosecond before subtraction. It computes the median, MAD and decision bounds
in that unit and converts the results to milliseconds for reporting. A tie at
the required gain or loss threshold is inconclusive.

Positive paired gain is median(A − B) divided by median(A). Use the median
absolute deviation (MAD) of the paired differences. A/A noise is the
absolute median difference plus twice MAD. Above max(1 ms, 15% of A),
withhold the verdict. Each delay must be within 25% of target, its observed
effect within the same tolerance of the actual delay, and its effect less
twice MAD above noise. Missing the 300 ms probe prevents calibration.
Missing 5 ms sets a minimum change of 5 ms. Require the same direction
after allowing twice MAD, above both A/A noise and 5% of A, on both
runners. These screens are not confidence intervals. Read the summary
and the two JSON artifacts (14 days). A green check means the comparison
completed, including when evidence is inconclusive.
