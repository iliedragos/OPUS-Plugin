# OPUS 1.6.7: meters after Stop and treble

Baseline: 1.6.6. The pre-edit SHA-256 fingerprint of every tracked file is in
[AUDIT_1.6.7_BASELINE.json](AUDIT_1.6.7_BASELINE.json). Both defects were
reproduced on 1.6.6 before the fix; `tests/audit.test.js` covers them.

| Defect in 1.6.6 | Effect | Fix |
| --- | --- | --- |
| Stop closed the `AudioContext`. An analyser in a closed context keeps returning its last block | Meters of plugins that read the 3LAS audio graph, such as MetricsMonitor, froze on their last value | The stopped context stays open and silent, so meters fall to zero, and the next Play closes it. At most one idle context exists |
| Pages without AudioWorklet (plain HTTP) left resampling to the browser. The worklet's own 16-tap filter was also not flat above 15 kHz at 44.1 kHz | See the table below | One 64-tap resampler, flat to 20 kHz, shared by the worklet and the scheduler |

## Treble, measured in the browser

Four equal tones at 192 kbps, captured from the page's audio output at 44.1 kHz,
relative to 1 kHz. They include the encoder and the decoder.

| Playback path | Version | 10 kHz | 15 kHz | 18 kHz |
| --- | --- | --- | --- | --- |
| AudioWorklet (HTTPS) | 1.6.6 | -0.01 dB | -0.12 dB | -0.29 dB |
| AudioWorklet (HTTPS) | 1.6.7 | -0.03 dB | -0.14 dB | -0.01 dB |
| Scheduler (HTTP) | 1.6.6 | -1.24 dB | -3.00 dB | -4.18 dB |
| Scheduler (HTTP) | 1.6.7 | -0.03 dB | -0.14 dB | -0.01 dB |

Playback artefacts on the scheduler path fell from -15 dB to -46 dB, the same as
the worklet path. The resampler alone deviates by less than 0.01 dB up to 20 kHz,
which is the upper limit of Opus, so the remaining 0.14 dB comes from the codec.

At 256 kbps 1.6.7 stays within 0.05 dB from 1 to 18 kHz on both paths. Bass is flat
as well: tones at 20, 40 and 80 Hz stay within 0.1 dB of 1 kHz.

A page that receives the resampler late, or only after a failed download, switches to
it during playback without a gap.

What is left to gain depends on `opusBitrate`. For pink noise the encoder kept the
level within 0.05 dB at every bitrate, but the signal-to-error ratio between 14 and
15.5 kHz was 3 dB at 96k, 7 dB at 128k, 11 dB at 192k, 16 dB at 256k, 20 dB at 320k
and 21 dB at 510k. The default stays `96k`; see [Bitrate](../README.md#bitrate).

## Verification

Besides the automated suites, the plugin ran inside FM-DX Webserver 1.4.2 with a
simulated sound card, MetricsMonitor 2.8b and headless Chromium: three Play/Stop
cycles with meters, all playback paths, a blocked main thread, an FFmpeg without
`libopus`, and a killed and a frozen encoder.

Not covered: audible output on real devices, Safari, Firefox, and a Windows host.

## Installation and rollback

Stop FM-DX, extract `packages/OPUS-Plugin-1.6.7.zip` into the FM-DX root, start it
and hard-refresh the page. The badge panel must show `opus plugin v1.6.7`. To roll
back, extract `packages/OPUS-Plugin-1.6.6.zip` the same way.
