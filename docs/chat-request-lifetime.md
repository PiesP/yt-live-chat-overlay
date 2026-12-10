# Chat request lifetime

Treat a request deadline as a source failure and a session stop or replaced seek
as cancellation. Diagnose from the observed abort reason. An aborted signal
read later cannot establish which event caused the failure.

- [Request and retry tests](../test/browser/core/chat-endpoint-retry.browser.test.ts)
- [Live source tests](../test/browser/source-live.browser.test.ts)
- [Replay source tests](../test/browser/source-replay.browser.test.ts)

## Bounded replay admission check

The [independent model](../test/unit/chat/replay-admission-model.test.ts) and
[production replay tests](../test/browser/source-replay.browser.test.ts) cover
late settlement after replacement.

The model starts with one active operation. It allows one seek or one
stop/start pair and one successor. The old deadline may fire once while its
transport is pending. Transport can fulfill, reject independently, or reject
with the first abort reason. Each request must settle for a trace to complete.
A settlement event includes the resulting microtasks and a display
opportunity for due messages. Retry schedules, repeated replacements, and
network or display progress without settlement are outside the model.

Browser Mode uses a controlled Chromium page. Installed browsers, native PiP
and live YouTube each require separate evidence.

The reused-ID-before-clear-acknowledgement observation is preserved in
[PiesP/yt-live-chat-overlay#473](https://github.com/PiesP/yt-live-chat-overlay/issues/473).
