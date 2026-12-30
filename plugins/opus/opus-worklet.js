/* Bounded PCM playback for the FM-DX Opus plugin. No allocations in the sample loop. */
'use strict';
// As a page script it must not add names to the global scope, hence the wrapper.
(function () {
    // Band-limited fractional resampling: a Kaiser-windowed sinc, tabulated once per
    // audio context, flat to 20 kHz. Two-point interpolation dulls and modulates treble.
    // The page loads this same file when it has to schedule audio without a worklet.
    const HALF_TAPS = 32;
    const TAPS = HALF_TAPS * 2;
    const PHASES = 256;
    const WINDOW_SHAPE = 9;
    const MAX_TARGET = 2; // Matches DEEP_BUFFER_MAX in frontend.js.
    const clampTarget = (value) => Math.max(.25, Math.min(MAX_TARGET, value));
    function createResamplerTable(cutoff) {
        const bessel = (x) => {
            let sum = 1, term = 1;
            for (let k = 1; term > 1e-9 * sum; k++) { term *= (x / (2 * k)) ** 2; sum += term; }
            return sum;
        };
        const table = new Float32Array((PHASES + 1) * TAPS);
        for (let phase = 0; phase <= PHASES; phase++) {
            const row = new Float64Array(TAPS);
            let sum = 0;
            for (let tap = 0; tap < TAPS; tap++) {
                const x = tap - (HALF_TAPS - 1) - phase / PHASES;
                const angle = Math.PI * cutoff * x;
                const window = bessel(WINDOW_SHAPE * Math.sqrt(Math.max(0, 1 - (x / HALF_TAPS) ** 2)));
                sum += row[tap] = (angle === 0 ? 1 : Math.sin(angle) / angle) * window;
            }
            // Unity gain for every phase, so a changing phase cannot modulate level.
            for (let tap = 0; tap < TAPS; tap++) table[phase * TAPS + tap] = row[tap] / sum;
        }
        return table;
    }
    // Value at `fraction` after samples[index + HALF_TAPS - 1], in a ring or a plain array.
    function interpolate(table, samples, index, capacity, fraction) {
        const position = fraction * PHASES;
        const phase = Math.floor(position);
        const blend = position - phase;
        let coefficient = phase * TAPS;
        let value = 0;
        for (let tap = 0; tap < TAPS; tap++, coefficient++) {
            value += samples[index] * (table[coefficient] + (table[coefficient + TAPS] - table[coefficient]) * blend);
            if (++index === capacity) index = 0;
        }
        return value;
    }
    // Continuous resampling of consecutive blocks for pages without AudioWorklet.
    class OpusStreamResampler {
        constructor(inputRate, outputRate) {
            this.ratio = inputRate / outputRate;
            this.table = createResamplerTable(Math.min(1, outputRate / inputRate));
            this.reset();
        }
        // Starts `offset` input frames into the next block, continuing the `previous` one.
        reset(previous = null, offset = 0) {
            this.fraction = offset;
            this.history = previous && previous.map((plane) => {
                const history = new Float32Array(HALF_TAPS - 1);
                const tail = plane.subarray(Math.max(0, plane.length - history.length));
                history.set(tail, history.length - tail.length);
                return history;
            });
        }
        process(planes, rate) {
            const step = this.ratio * rate;
            if (!this.history || this.history.length !== planes.length) {
                this.history = planes.map(() => new Float32Array(HALF_TAPS - 1));
            }
            const input = planes.map((plane, channel) => {
                const joined = new Float32Array(this.history[channel].length + plane.length);
                joined.set(this.history[channel]);
                joined.set(plane, this.history[channel].length);
                return joined;
            });
            // `position` counts input frames from the first one with a full left wing.
            const available = input[0].length - TAPS;
            const frames = Math.max(0, Math.floor((available - this.fraction) / step) + 1);
            const output = input.map((samples) => {
                const block = new Float32Array(frames);
                for (let i = 0; i < frames; i++) {
                    const position = this.fraction + i * step;
                    const index = Math.floor(position);
                    block[i] = interpolate(this.table, samples, index, samples.length, position - index);
                }
                return block;
            });
            const end = this.fraction + frames * step;
            const consumed = Math.min(Math.floor(end), input[0].length);
            this.fraction = end - consumed;
            this.history = input.map((samples) => samples.slice(consumed));
            return output;
        }
    }
    if (typeof AudioWorkletProcessor === 'undefined') {
        globalThis.FmDxOpusStreamResampler = OpusStreamResampler;
    } else {
        class FmDxOpusProcessor extends AudioWorkletProcessor {
            constructor() {
                super();
                this.capacity = 48000 * 2.5; // At the Opus output rate, allocated once.
                this.left = new Float32Array(this.capacity);
                this.right = new Float32Array(this.capacity);
                this.read = 0;
                this.count = 0;
                this.fraction = 0;
                this.inputRate = 48000;
                this.table = createResamplerTable(Math.min(1, sampleRate / this.inputRate));
                this.target = 1 / 3;
                this.rate = 1;
                this.playing = false;
                this.startAt = null;
                this.startDelay = null;
                this.handover = false;
                this.alive = true;
                this.underruns = 0;
                this.resyncs = 0;
                this.reportFrames = 0;
                this.receivedFrames = 0;
                this.fadeFrames = Math.max(1, Math.round(sampleRate * .005));
                this.fade = 0;
                this.lastLeft = 0;
                this.lastRight = 0;
                this.port.onmessage = ({data}) => this.receive(data);
            }
            receive(data) {
                if (!data || !this.alive) return;
                if (data.type === 'dispose') {
                    this.alive = false;
                    this.count = 0;
                    this.port.onmessage = null;
                    return;
                }
                if (data.type === 'reset') {
                    this.count = 0;
                    this.fraction = 0;
                    this.playing = false;
                    this.startAt = null;
                    this.startDelay = null;
                    this.handover = false;
                    this.fade = this.fadeFrames;
                    return;
                }
                if (data.type === 'trim') {
                    if (Number.isFinite(data.target)) this.keepNewest(Math.round(clampTarget(data.target) * this.inputRate));
                    return;
                }
                if (data.type === 'config') {
                    if (this.startAt === null && Number.isFinite(data.startDelay)) {
                        this.startDelay = Math.max(0, Math.min(MAX_TARGET, data.startDelay));
                        this.handover = data.handover === true;
                    }
                    if (Number.isFinite(data.target)) this.target = clampTarget(data.target);
                    if (Number.isFinite(data.rate)) this.rate = Math.max(.97, Math.min(1.03, data.rate));
                    return;
                }
                if (data.type !== 'pcm' || !Array.isArray(data.planes) ||
                    data.planes.length < 1 || data.planes.length > 2 || data.sampleRate !== 48000) return;
                const l = data.planes[0], r = data.planes[1] || l;
                if (!(l instanceof Float32Array) || !(r instanceof Float32Array) ||
                    l.length === 0 || l.length > 5760 || r.length !== l.length) return;
                if (this.startAt === null) this.startAt = currentTime + (this.startDelay === null ? this.target : this.startDelay);
                const hardLimit = Math.round(Math.max(.80, this.target + .35) * this.inputRate);
                if (this.count + l.length > hardLimit) {
                    // Emergency only.
                    this.keepNewest(Math.round(this.target * this.inputRate) - l.length);
                }
                let write = (this.read + this.count) % this.capacity;
                const first = Math.min(l.length, this.capacity - write);
                this.left.set(l.subarray(0, first), write);
                this.right.set(r.subarray(0, first), write);
                if (first < l.length) {
                    this.left.set(l.subarray(first), 0);
                    this.right.set(r.subarray(first), 0);
                }
                this.count += l.length;
                this.receivedFrames += l.length;
            }
            // Skip to the newest `frames` of audio, blending the boundary for 5ms.
            keepNewest(frames) {
                const skip = this.count - Math.max(0, frames);
                if (skip <= 0) return;
                this.read = (this.read + skip) % this.capacity;
                this.count -= skip;
                this.fraction = 0;
                this.fade = this.fadeFrames;
                this.resyncs++;
            }
            report() {
                this.port.postMessage({type:'status',buffer:this.count / this.inputRate,
                    underruns:this.underruns,resyncs:this.resyncs,playing:this.playing,time:currentTime,receivedFrames:this.receivedFrames});
            }
            process(_inputs, outputs) {
                if (!this.alive) return false;
                const out = outputs[0];
                if (!out || !out[0]) return true;
                const l = out[0], r = out[1] || null;
                const step = this.inputRate / sampleRate * this.rate;
                const needed = Math.max(Math.ceil(step), HALF_TAPS) + 1;
                const table = this.table, left = this.left, right = this.right, capacity = this.capacity;
                if (!this.playing && this.startAt !== null && currentTime >= this.startAt &&
                    this.count >= (this.handover ? needed : Math.ceil(this.target * this.inputRate))) {
                    this.playing = true;
                    this.handover = false;
                    this.fade = this.fadeFrames;
                }
                for (let i = 0; i < l.length; i++) {
                    let a = 0, b = 0;
                    if (this.playing && this.count >= needed) {
                        // The ring always holds more than HALF_TAPS already-played frames,
                        // because the queue limit stays well below its capacity.
                        let index = this.read - (HALF_TAPS - 1);
                        if (index < 0) index += capacity;
                        a = interpolate(table, left, index, capacity, this.fraction);
                        b = interpolate(table, right, index, capacity, this.fraction);
                        if (!Number.isFinite(a)) a = 0;
                        if (!Number.isFinite(b)) b = 0;
                        this.fraction += step;
                        const advance = Math.floor(this.fraction);
                        this.fraction -= advance;
                        this.read = (this.read + advance) % this.capacity;
                        this.count -= advance;
                    } else if (this.playing) {
                        this.playing = false;
                        this.startAt = null;
                        this.startDelay = null;
                        this.handover = false;
                        this.count = 0;
                        this.fraction = 0;
                        this.fade = this.fadeFrames;
                        this.underruns++;
                        this.report();
                    }
                    if (this.fade > 0) {
                        // Blend both restart and starvation boundaries; no full-frame drop.
                        const weight = 1 / this.fade;
                        a = this.lastLeft + (a - this.lastLeft) * weight;
                        b = this.lastRight + (b - this.lastRight) * weight;
                        this.fade--;
                    }
                    l[i] = a;
                    if (r) r[i] = b;
                    this.lastLeft = a;
                    this.lastRight = b;
                }
                this.reportFrames += l.length;
                if (this.reportFrames >= sampleRate / 10) {
                    this.reportFrames = 0;
                    this.report();
                }
                return true;
            }
        }
        registerProcessor('fm-dx-opus-pcm', FmDxOpusProcessor);
    }
})();
