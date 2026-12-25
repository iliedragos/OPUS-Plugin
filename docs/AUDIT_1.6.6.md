# OPUS 1.6.6: full audit

Baseline: 1.6.5. The pre-edit SHA-256 fingerprint of every tracked file is in
[AUDIT_1.6.6_BASELINE.json](AUDIT_1.6.6_BASELINE.json). Every defect below was
reproduced on 1.6.5 before the fix; `tests/audit.test.js` covers them.

[1.6.7](AUDIT_1.6.7.md) replaces the fix for item 5, which froze the meters of other
plugins, and removes the resampling limit of the scheduler path described below.

| # | Defect in 1.6.5 | Effect | Fix |
| --- | --- | --- | --- |
| 1 | The worklet resampled with two-point linear interpolation | 15 kHz lost up to 5 dB and its level wavered during clock correction; a 44.1 kHz output lost 2.9 dB permanently | 16-tap Kaiser-windowed sinc, within 0.1 dB up to 15 kHz, exact at native rate |
| 2 | No fallback when the server delivers no Opus (FFmpeg without `libopus`, or plugin enabled without a server restart) | Endless silent reconnects | MP3 after three connections without Opus audio; the next Play tries Opus again |
| 3 | A packet stream paused for over 500 ms (network gap, encoder restart) or a blocked main thread was taken for a dead WebCodecs decoder | Permanent switch to the WASM decoder on the main thread until reload | Only a decoder with more than 200 ms of unanswered input is suspected, and a further 250 ms without output confirms it; an overfull queue skips to live audio |
| 4 | Time without PCM input counted as encoder silence | A healthy encoder could be killed when audio input started late or resumed | The stall window starts when input starts or resumes |
| 5 | Each Stop left a running `AudioContext` behind (3LAS behaviour) | One more audio rendering thread per Play/Stop cycle | The context is closed once its stream is gone |
| 6 | `min buffer` included the silence before playback | The diagnostic always showed 0 ms | Only measured during playback |

Also: FFmpeg's own error text now appears in the encoder warning, the badge writes
to the page only when it changes, duplicated MP3 fallback code is one path, and the
decoder is the unmodified `opus-decoder` 0.7.12 build (same WebAssembly payload and
identical PCM output compared with the previously bundled file).

No injection, path traversal or unbounded queue was found: FFmpeg is started without
a shell from validated values, asset names are fixed, page text is written with
`textContent`, and client, PCM, Ogg and decoder queues are all bounded.

## Verification

Besides the automated suites, the plugin ran inside an actual FM-DX Webserver 1.4.2
with a simulated sound card and headless Chromium: WebCodecs with AudioWorklet, WASM
with the scheduler, a blocked main thread, an FFmpeg without `libopus`, a killed and
a frozen encoder, and repeated Play/Stop.

Not covered: audible output on real devices, Safari, Firefox, and a Windows host.
The scheduler path (pages without a secure context) still uses the browser's own
resampler, so serve the page over HTTPS for the best quality. Pages opened with
`?opus=0` keep stock 3LAS behaviour, including item 5.

## Installation and rollback

Stop FM-DX, extract `packages/OPUS-Plugin-1.6.6.zip` into the FM-DX root, start it
and hard-refresh the page. The badge panel must show `opus plugin v1.6.6`. To roll
back, extract `packages/OPUS-Plugin-1.6.5.zip` the same way.
