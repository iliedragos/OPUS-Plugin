# OPUS 1.6.8: playback while the page is being paused

Baseline: 1.6.7. The pre-edit SHA-256 fingerprint of every tracked file is in
[AUDIT_1.6.8_BASELINE.json](AUDIT_1.6.8_BASELINE.json).

Reported: frequent interruptions while the display is in standby, with 123 underruns
in the badge panel. When the system pauses a page, its audio packets wait and are then
released together. Three limits turned every such pause into an interruption:

| Cause | Since | Fix |
| --- | --- | --- |
| Over 600 ms of packets at once reset the WebCodecs decoder and discarded them | 1.6.6. 1.6.5 moved to the WASM decoder for good, which has no such limit | Up to 2.5 seconds are decoded. A dead decoder is still replaced within a second |
| The buffer could not grow beyond 600 ms | 1.6.5 or earlier | Repeated underruns, or one in a hidden page, let it follow the measured delay up to 2 seconds. It shrinks back after 20 steady seconds |
| The worklet held 1 second of audio, and the page sent it no more than that | 1.6.5 or earlier | Both hold 2.5 seconds |

## Verification

Real hidden page in Chromium, FM-DX Webserver 1.4.2, with the page's main thread
blocked at regular intervals. Interruptions in the last part of each run, after the
buffer had adapted:

| Pause | Every | 1.6.5 | 1.6.7 | 1.6.8 |
| --- | --- | --- | --- | --- |
| 0.7 s | 3 s | 0 | 2 in 12 s | 0 |
| 0.9 s | 4 s | 3 in 12 s | 3 in 12 s | 0 |
| 1.0 s | 1.1 s | 5 in 12 s | 6 in 12 s | 0 |
| 1.4 s | 5 s | not measured | not measured | 0 |

1.6.8 had one interruption in each run, at the first pause. Six new tests in
`tests/audit.test.js` fail on 1.6.7.

Not covered: a real display standby, real devices, Safari, Firefox, and a Windows
host. If the system stops the network or the page for more than about two seconds,
playback is still interrupted.

## Installation and rollback

Stop FM-DX, extract `packages/OPUS-Plugin-1.6.8.zip` into the FM-DX root, start it
and hard-refresh the page. The badge panel must show `opus plugin v1.6.8`. To roll
back, extract `packages/OPUS-Plugin-1.6.7.zip` the same way.
