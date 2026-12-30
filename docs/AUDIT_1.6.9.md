# OPUS 1.6.9: low latency after returning to the page

Baseline: 1.6.8. The pre-edit SHA-256 fingerprint of every tracked file is in
[AUDIT_1.6.9_BASELINE.json](AUDIT_1.6.9_BASELINE.json).

1.6.8 lets the buffer grow up to 2 seconds while the system keeps pausing the page.
It then shrank by 20 ms every five seconds, so tuning stayed delayed for minutes after
the display came back.

Now the page becoming visible, or any pointer, wheel or key input on it, asks for low
latency. After ten seconds of steady delivery the player skips to live audio and returns
to its normal reserve. The worklet blends the skip over 5 ms; pages without a worklet
restart with a short gap. A new interruption cancels the request, and a page nobody uses
keeps its reserve.

## Verification

Hidden page in Chromium with FM-DX Webserver 1.4.2, blocked for 1 second every 4 seconds,
then shown again after the pauses ended:

| Playback path | Buffer while hidden | About 15 s after returning |
| --- | --- | --- |
| AudioWorklet | 1.44 s | 0.34 s |
| Scheduler | 1.52 s | 0.38 s |

Three new tests in `tests/audit.test.js` cover both paths, the unused page and a new
interruption.

Not covered: a real display standby, real devices, Safari, Firefox, and a Windows host.

## Installation and rollback

Stop FM-DX, extract `packages/OPUS-Plugin-1.6.9.zip` into the FM-DX root, start it
and hard-refresh the page. The badge panel must show `opus plugin v1.6.9`. To roll
back, extract `packages/OPUS-Plugin-1.6.8.zip` the same way.
