'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),{EventEmitter}=require('node:events');
const {frontend,worklet}=require('./helpers'),{serverModule}=require('./server-helpers');
const settle=()=>new Promise(resolve=>setImmediate(resolve));
function head(){const h=new Uint8Array(19);h.set(Buffer.from('OpusHead'));h[8]=1;h[9]=2;h[10]=56;h[11]=1;return h;}
const PACKET=Uint8Array.of(0xfc,0,0); // 20 ms CELT frame
function webcodecs(){
    const decoders=[];
    return {decoders,options:{AudioDecoder:class{
        constructor(options){this.options=options;this.state='unconfigured';this.decodeQueueSize=0;this.queued=[];this.resets=0;decoders.push(this);}
        configure(){this.state='configured';}
        decode(chunk){this.queued.push(chunk);}
        reset(){this.queued=[];this.resets++;}
        close(){this.state='closed';}
        deliver(){for(const {timestamp} of this.queued.splice(0))this.options.output({timestamp,numberOfFrames:960,numberOfChannels:2,sampleRate:48000,copyTo(p){p.fill(.2);},close(){}});}
    },EncodedAudioChunk:class{constructor(options){Object.assign(this,options);}}}};
}
function encoder(){const p=new EventEmitter();p.stdout=new EventEmitter();p.stderr=new EventEmitter();p.stdin=new EventEmitter();p.stdin.writable=true;p.stdin.write=()=>true;p.kill=()=>{p.killed=true;};return p;}
function provider(){const processes=[],m=serverModule({spawn(){const p=encoder();processes.push(p);return p;}});return {m,processes,p:new m.api.OpusProvider({Channels:2,SampleRate:48000,FallbackClients:{opus:new Set()}},'ffmpeg')};}

for(const [contextRate,rate] of [[48000,1.0002],[48000,.9988],[44100,1],[44100,1.0002]])
test(`worklet keeps broadcast treble within 0.1 dB at ${contextRate} Hz output, rate ${rate}`,()=>{
    for(const frequency of [1000,10000,15000]){
        const w=worklet(contextRate);w.send({type:'config',target:1/3,rate});
        let n=0;const output=[];
        const feed=()=>{const l=Float32Array.from({length:960},()=>.5*Math.sin(2*Math.PI*frequency*n++/48000));w.send({type:'pcm',planes:[l],sampleRate:48000});};
        for(let i=0;i<20;i++)feed();
        for(let i=0;i<contextRate*2/128;i++){if(w.processor.count<19000)feed();output.push(...w.render()[0]);}
        const size=Math.round(contextRate*.02);
        for(let start=contextRate;start+size<=output.length;start+=size){
            let a=0,b=0;
            for(let i=0;i<size;i++){const phase=2*Math.PI*frequency*rate*i/contextRate;a+=output[start+i]*Math.cos(phase);b+=output[start+i]*Math.sin(phase);}
            const db=20*Math.log10(Math.hypot(a,b)*2/size/.5);
            assert.ok(Math.abs(db)<.1,`${frequency} Hz deviates ${db.toFixed(2)} dB`);
        }
    }
});
test('worklet reproduces samples exactly at native rate',()=>{
    const w=worklet();w.send({type:'config',target:.25,rate:1});
    const input=Float32Array.from({length:14400},(_,i)=>Math.sin(i*i/7000)*.7),output=[];
    for(let i=0;i<15;i++)w.send({type:'pcm',planes:[input.subarray(i*960,(i+1)*960)],sampleRate:48000});
    for(let i=0;i<180;i++)output.push(...w.render()[0]);
    const start=output.findIndex(v=>Math.abs(v)>1e-9),shift=start-input.findIndex(v=>v!==0);
    for(let i=start+300;i<start+9000;i++)assert.ok(Math.abs(output[i]-input[i-shift])<1e-6);
});
test('a blocked main thread does not discard a healthy native decoder',()=>{
    const w=webcodecs(),f=frontend(w.options);f.reader.PushData(head());const native=f.reader.Backend,decoder=w.decoders[0];
    for(let i=0;i<10;i++){f.advance(20);f.reader.PushData(PACKET);decoder.deliver();}
    f.reader.PushData(PACKET);f.advance(3000);          // output callbacks could not run
    f.reader.CheckDecoderHealth();                      // the overdue timer fires first
    for(let i=0;i<150;i++)f.reader.PushData(PACKET);    // then all delayed packets at once
    assert.equal(f.reader.Backend,native);assert.ok(decoder.resets>0);
    assert.ok(decoder.queued.length<=30,'only live audio is retained');
    decoder.deliver();f.advance(1000);f.reader.CheckDecoderHealth();
    assert.equal(f.reader.Backend,native);assert.equal(f.context.__fmDxOpusWebCodecsHealthy,true);
});
test('a decoder that never answers is still replaced within one second',()=>{
    const w=webcodecs(),f=frontend(w.options);f.reader.PushData(head());const native=f.reader.Backend;
    let elapsed=0;
    while(f.reader.Backend===native&&elapsed<2000){f.advance(20);elapsed+=20;f.reader.PushData(PACKET);if(elapsed%240===0)f.reader.CheckDecoderHealth();}
    assert.ok(elapsed<=1000,`replaced after ${elapsed} ms`);assert.equal(w.decoders[0].state,'closed');
});
test('a paused packet stream is not a stalled decoder',()=>{
    const w=webcodecs(),f=frontend(w.options);f.reader.PushData(head());const native=f.reader.Backend;
    for(let i=0;i<10;i++){f.advance(20);f.reader.PushData(PACKET);w.decoders[0].deliver();}
    f.reader.PushData(PACKET); // held back by the decoder until another packet arrives
    for(let i=0;i<20;i++){f.advance(250);f.reader.CheckDecoderHealth();}
    assert.equal(f.reader.Backend,native);assert.equal(f.context.__fmDxOpusWebCodecsHealthy,true);
});
test('connections without any Opus audio end in MP3 instead of endless silence',()=>{
    const f=frontend(webcodecs().options),sent=[],socket={Send(m){sent.push(JSON.parse(m).data);}};
    for(let i=0;i<4;i++){f.fallback.Init(socket);if(i<3)f.fallback.Reset();}
    assert.deepEqual(sent,['opus','opus','opus','mp3']);
    assert.ok(f.fallback.FormatReader instanceof f.context.AudioFormatReader_MPEG);
    const nextPlay=new f.context.Fallback(new f.context.Logging(),new f.context.Fallback_Settings());
    nextPlay.Init(socket);
    assert.equal(sent.at(-1),'opus','the next Play tries Opus again');
});
test('decoded audio clears the silent connection count',()=>{
    const f=frontend(webcodecs().options),sent=[],socket={Send(m){sent.push(JSON.parse(m).data);}};
    for(let i=0;i<20;i++){f.fallback.Init(socket);if(i%3===0)f.reader.OnPcm([new Float32Array(960)],48000,960);f.fallback.Reset();}
    assert.equal(sent.length,20);assert.ok(sent.every(format=>format==='opus'));
});
test('stopping playback closes the audio context, reconnecting keeps it',async()=>{
    const f=frontend();let closed=0;f.fallback.Audio.close=()=>{closed++;return Promise.resolve();};
    f.fallback.Reset();await settle();assert.equal(closed,0);
    f.fallback.Reset();f.context.Stream=null;await settle();assert.equal(closed,1);
});
test('minimum buffer ignores the silent start before playback',()=>{
    const f=frontend();
    for(let i=0;i<10;i++){f.reader.OnPcm([new Float32Array(960)],48000,960);f.advance(20);}
    assert.ok(f.reader.GetBufferDiagnostics().minBufferMs>250);f.reader.Reset();
});
test('PCM that starts or resumes late is not mistaken for a stalled encoder',()=>{
    const {m,processes,p}=provider();
    m.setNow(60000);p.InsertData(Buffer.alloc(3840));p.CheckHealth();
    assert.equal(processes[0].killed,undefined);
    const h=Buffer.from(head());p.OnPacket(h);p.OnPacket(Buffer.alloc(100));
    m.setNow(70000);p.InsertData(Buffer.alloc(3840));p.CheckHealth();
    assert.equal(processes[0].killed,undefined);
    for(let t=70100;t<=73100;t+=100){m.setNow(t);p.InsertData(Buffer.alloc(3840));}
    p.CheckHealth();assert.equal(processes[0].killed,true);p.Dispose();
});
test('encoder failure is logged with the reason reported by FFmpeg',()=>{
    const {m,processes,p}=provider();
    processes[0].stderr.emit('data',Buffer.from("banner\r\nUnknown enc"));
    processes[0].stderr.emit('data',Buffer.from("oder 'libopus'\n"));processes[0].emit('exit',1,null);
    assert.ok(m.logs.some(line=>line.includes("exit code 1: Unknown encoder 'libopus'")));p.Dispose();
});
