'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),{EventEmitter}=require('node:events');
const fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');
const {frontend,worklet}=require('./helpers'),{serverModule}=require('./server-helpers');
const settle=()=>new Promise(resolve=>setImmediate(resolve));
function head(){const h=new Uint8Array(19);h.set(Buffer.from('OpusHead'));h[8]=1;h[9]=2;h[10]=56;h[11]=1;return h;}
const PACKET=Uint8Array.of(0xfc,0,0); // 20 ms CELT frame
function webcodecs(signal=()=>.2){
    const decoders=[];
    return {decoders,options:{AudioDecoder:class{
        constructor(options){this.options=options;this.state='unconfigured';this.decodeQueueSize=0;this.queued=[];this.resets=0;decoders.push(this);}
        configure(){this.state='configured';}
        decode(chunk){this.queued.push(chunk);}
        reset(){this.queued=[];this.resets++;}
        close(){this.state='closed';}
        deliver(){for(const {timestamp} of this.queued.splice(0))this.options.output({timestamp,numberOfFrames:960,numberOfChannels:2,sampleRate:48000,copyTo(p){p.fill(signal(timestamp));},close(){}});}
    },EncodedAudioChunk:class{constructor(options){Object.assign(this,options);}}}};
}
function encoder(){const p=new EventEmitter();p.stdout=new EventEmitter();p.stderr=new EventEmitter();p.stdin=new EventEmitter();p.stdin.writable=true;p.stdin.write=()=>true;p.kill=()=>{p.killed=true;};return p;}
function provider(){const processes=[],m=serverModule({spawn(){const p=encoder();processes.push(p);return p;}});return {m,processes,p:new m.api.OpusProvider({Channels:2,SampleRate:48000,FallbackClients:{opus:new Set()}},'ffmpeg')};}

for(const [contextRate,rate] of [[48000,1.0002],[48000,.9988],[44100,1],[44100,1.0002]])
test(`worklet keeps broadcast treble within 0.1 dB at ${contextRate} Hz output, rate ${rate}`,()=>{
    for(const frequency of [1000,10000,15000,18000]){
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
test('a stopped audio context stays readable for meters and is closed by the next Play',async()=>{
    const f=frontend(),socket={Send(){}},closed=[];
    const watch=(fallback,name)=>{fallback.Audio.close=()=>{closed.push(name);return Promise.resolve();};return fallback;};
    const play=name=>{const next=watch(new f.context.Fallback(new f.context.Logging(),new f.context.Fallback_Settings()),name);f.context.Stream={Fallback:next};next.Init(socket);return next;};
    const first=play('first');
    first.Reset();first.Init(socket);await settle();assert.deepEqual(closed,[],'a reconnect keeps its context');
    first.Reset();f.context.Stream=null;await settle();assert.deepEqual(closed,[],'Stop leaves it to the meters');
    const second=play('second');await settle();assert.deepEqual(closed,['first']);
    second.Reset();f.context.Stream=null;play('third');await settle();assert.deepEqual(closed,['first','second']);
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
// Page-side resampling for contexts without AudioWorklet.
function pageResampler(){
    const context={Float32Array,Float64Array,Math};context.globalThis=context;vm.createContext(context);
    vm.runInContext(fs.readFileSync(path.join(__dirname,'../plugins/opus/opus-worklet.js'),'utf8'),context);
    return context.FmDxOpusStreamResampler;
}
for(const [contextRate,rate] of [[48000,1.0002],[44100,1],[44100,.9988]])
test(`scheduled blocks join seamlessly and keep treble at ${contextRate} Hz, rate ${rate}`,()=>{
    const Resampler=pageResampler(),r=new Resampler(48000,contextRate),output=[];let n=0;
    const frequency=20000,blocks=100;
    for(let i=0;i<blocks;i++)output.push(...r.process([Float32Array.from({length:960},()=>.5*Math.sin(2*Math.PI*frequency*n++/48000))],rate)[0]);
    assert.ok(Math.abs(output.length-blocks*960*contextRate/48000/rate)<64,'no frames lost or repeated');
    for(let i=100;i<output.length;i++){
        const position=i*48000/contextRate*rate;
        assert.ok(Math.abs(output[i]-.5*Math.sin(2*Math.PI*frequency*position/48000))<.001,`frame ${i}`);
    }
});
test('the scheduler plays resampled blocks at the context rate on its sample grid',()=>{
    const f=frontend();f.fallback.Audio.sampleRate=44100;f.context.FmDxOpusStreamResampler=pageResampler();
    for(let i=0;i<15;i++){f.reader.OnPcm([new Float32Array(960).fill(.2),new Float32Array(960).fill(-.2)],48000,960);f.advance(5);}
    const sources=[...f.fallback.Audio.sources];assert.equal(sources.length,15);
    let expected=null;
    for(const source of sources){
        assert.equal(source.playbackRate.value,1);assert.equal(source.buffer.sampleRate,44100);
        const frame=source.started*44100;assert.ok(Math.abs(frame-Math.round(frame))<1e-6);
        if(expected!==null)assert.equal(Math.round(frame),expected);
        expected=Math.round(frame)+source.buffer.length;
    }
    f.reader.Reset();assert.equal(f.fallback.Audio.sources.size,0);
});
const resamplerScripts=f=>f.scripts.filter(script=>/opus-worklet\.js/.test(script.src));
test('without a worklet the page loads the shared resampler once and retries after a failure',()=>{
    const f=frontend();assert.equal(resamplerScripts(f).length,1);
    const play=()=>{f.reader.Reset();f.reader.OnPcm([new Float32Array(960)],48000,960);};
    play();assert.equal(resamplerScripts(f).length,1,'one request at a time');
    const [script]=resamplerScripts(f);script.remove=()=>{script.removed=true;};script.onerror();assert.ok(script.removed);
    play();assert.equal(resamplerScripts(f).length,2);f.reader.Reset();
});
test('a context without audioWorklet loads the resampler even if AudioWorkletNode exists',()=>{
    const f=frontend({AudioWorkletNode:class{}});f.reader.OnPcm([new Float32Array(960)],48000,960);assert.equal(resamplerScripts(f).length,1);f.reader.Reset();
});
for(const contextRate of [44100,48000])
test(`a resampler that arrives during playback takes over without a click at ${contextRate} Hz`,()=>{
    const f=frontend(),audio=f.fallback.Audio,frequency=3000;audio.sampleRate=contextRate;let n=0;
    const push=()=>{f.reader.OnPcm([Float32Array.from({length:960},()=>.5*Math.sin(2*Math.PI*frequency*n++/48000))],48000,960);f.advance(5);};
    for(let i=0;i<3;i++)push();
    f.context.FmDxOpusStreamResampler=pageResampler();for(let i=0;i<6;i++)push();
    const sources=[...audio.sources],origin=sources[0].started;let end=null;
    assert.equal(sources.length,9);
    sources.forEach((source,index)=>{
        const rate=source.playbackRate.value;assert.equal(source.buffer.sampleRate,index<3?48000:contextRate);
        if(end!==null)assert.ok(source.started-end<1/contextRate+1e-9&&source.started-end>-1e-9,`join ${index}`);
        end=source.started+source.buffer.length/source.buffer.sampleRate/rate;
        if(index>=3)source.buffer.getChannelData(0).forEach((value,frame)=>{
            const time=source.started-origin+frame/contextRate;
            assert.ok(Math.abs(value-.5*Math.sin(2*Math.PI*frequency*time))<.002,`block ${index}, frame ${frame}: ${value} at ${time}`);
        });
    });
    f.reader.Reset();
});
test('the shared resampler file adds a single name to the page',()=>{
    const context={Float32Array,Float64Array,Math};context.globalThis=context;vm.createContext(context);
    const source=fs.readFileSync(path.join(__dirname,'../plugins/opus/opus-worklet.js'),'utf8');
    vm.runInContext('const TAPS=1,interpolate=2,HALF_TAPS=3;',context);vm.runInContext(source,context);
    assert.deepEqual(Object.keys(context).filter(key=>/opus/i.test(key)),['FmDxOpusStreamResampler']);
    assert.equal(vm.runInContext('TAPS',context),1);
});

// Pages the system keeps pausing, such as with the display in standby.
test('packets released together after a two second pause are all decoded',()=>{
    const w=webcodecs(),f=frontend(w.options);f.reader.PushData(head());const decoder=w.decoders[0];
    for(let i=0;i<10;i++){f.advance(20);f.reader.PushData(PACKET);decoder.deliver();}
    let frames=0;const push=f.fallback.Player.PushBuffer;
    f.fallback.Player.PushBuffer=buffer=>{frames+=buffer.length;return push(buffer);};
    f.advance(2000);for(let i=0;i<100;i++)f.reader.PushData(PACKET);
    assert.equal(decoder.resets,0);decoder.deliver();
    assert.equal(frames,100*960,'the whole burst reaches the player');f.reader.Reset();
});
for(const [pause,period] of [[700,3000],[1000,1100],[1400,5000]])
test(`repeated ${pause} ms pauses interrupt playback at most twice`,async()=>{
    // The reader and its real worklet; messages wait while the page is paused.
    const w=worklet(),port={postMessage:m=>w.send(m),close(){}},codec=webcodecs();
    const f=frontend({...codec.options,AudioWorkletNode:class{constructor(){this.port=port;}connect(){}disconnect(){}}});
    f.fallback.Audio.audioWorklet={addModule:async()=>{}};
    const deliver=()=>{for(const data of w.messages.splice(0))port.onmessage({data});};
    f.reader.PushData(head());
    const packet=()=>{f.reader.PushData(PACKET);codec.decoders[0].deliver();};
    packet();await settle();assert.equal(f.reader.Playback.status,'worklet');
    let sent=1,nextTick=0,silent=0,gaps=0,lateSilence=0;
    for(let block=0;block<22500;block++){
        const now=block*128/48;
        if(now<5000||now%period>=pause){
            deliver();
            for(;sent*20<=now;sent++)packet();
            if(now>=nextTick){f.tick();nextTick=now+1000;}  // hidden pages run timers once a second
        }
        const last=w.render()[0][127];
        if(last<.19){if(silent++===0&&now>1000)gaps++;if(now>30000)lateSilence++;}else silent=0;
        f.advance(128/48);
    }
    assert.ok(gaps<=2,`${gaps} audible interruptions`);assert.equal(lateSilence,0,'then continuous audio');
    assert.ok(f.reader.Underruns>=1&&f.reader.Underruns<=2);assert.ok(f.reader.Controller.target<=2);
    f.reader.Reset();
});
test('only a repeated or hidden interruption allows a deep reserve, which then shrinks back',()=>{
    const make=()=>{const c=frontend().reader.Controller;c.jitterMs=1000;return c;};
    let c=make();c.starve(1000);c.prime();assert.ok(c.target<=.6,'a single interruption keeps latency low');
    c.starve(200000);c.prime();assert.ok(c.target<=.6,'interruptions far apart are unrelated');
    c.starve(210000);c.prime();assert.equal(c.target,1.25);
    let now=210000;while(now<900000){now+=250;c.update(now,c.target);}
    assert.ok(c.target<.4);assert.equal(c.deep,false);
    c=make();c.starve(1000,true);c.prime();assert.equal(c.target,1.25,'nobody waits for a hidden page');
});
test('hidden page state reaches the buffer controller',()=>{
    const f=frontend();f.context.document.hidden=true;
    f.reader.OnPcm([new Float32Array(960)],48000,960);f.advance(3000);
    f.reader.OnPcm([new Float32Array(960)],48000,960);
    assert.equal(f.reader.Underruns,1);assert.equal(f.reader.Controller.deep,true);f.reader.Reset();
});
test('the deep reserve is given up once someone uses the page and delivery is steady',()=>{
    const deep=()=>{const c=frontend().reader.Controller;c.jitterMs=1000;c.starve(1000,true);c.prime();assert.equal(c.target,1.25);return c;};
    const run=(c,from,to)=>{for(let now=from;now<=to;now+=250){c.arrival(now,250);c.update(now,c.target);if(c.relax(now))return now;}return null;};
    let c=deep();assert.equal(run(c,1000,19000),null,'nobody is using the page');assert.equal(c.target,1.25);
    c=deep();c.attention=true;const at=run(c,1000,30000);
    assert.equal(at,11000);assert.ok(c.target<=.5);assert.equal(c.deep,false);
    c=deep();c.attention=true;run(c,1000,3000);
    assert.equal(c.relax(60000),false,'a timer that runs before the delayed packets proves nothing');
    assert.equal(run(c,60000,69000),null,'steady delivery is counted from after the pause');assert.equal(run(c,69250,72000),70000);
    c=deep();c.attention=true;c.starve(9000);assert.equal(run(c,9000,28000),null,'an interruption after the last use keeps the reserve');
});
for(const kind of ['worklet','scheduler'])
test(`returning to the page restores low latency (${kind})`,async()=>{
    // Each packet carries its own level, so the output tells which one is playing.
    const w=worklet(),port={postMessage:m=>w.send(m),close(){}},codec=webcodecs(timestamp=>.1+timestamp/20000%500/1000);
    const f=frontend({...codec.options,...(kind==='worklet'?{AudioWorkletNode:class{constructor(){this.port=port;}connect(){}disconnect(){}}}:{})});
    if(kind==='worklet')f.fallback.Audio.audioWorklet={addModule:async()=>{}};
    f.reader.PushData(head());f.context.document.hidden=true;
    const packet=()=>{f.reader.PushData(PACKET);codec.decoders[0].deliver();};
    packet();await settle();assert.equal(f.reader.Playback.status,kind);
    let sent=1,nextTick=0,deepLead=0,late=0;
    for(let block=0;block<22500;block++){
        const now=block*128/48;
        if(now>=30000&&f.context.document.hidden){
            deepLead=f.reader.Playback.lead();f.context.document.hidden=false;f.listeners.get('visibilitychange')();
        }
        if(now<5000||now>=30000||now%3000>=1000){
            if(kind==='worklet')for(const data of w.messages.splice(0))port.onmessage({data});
            for(;sent*20<=now;sent++)packet();
            if(now>=nextTick){f.tick();nextTick=now+250;}
        }
        const last=w.render()[0][127];if(kind==='worklet'&&now>30000&&last<.09)late++;
        f.advance(128/48);
        if(now>45000){
            const lead=f.reader.Playback.lead();assert.ok(lead>.1&&lead<.6,`${lead} s at ${now} ms`);
            if(kind==='worklet'){
                const playing=Math.round((last-.1)*1000),behind=(sent-1-playing%500+500)%500*20;
                assert.ok(behind>100&&behind<620,`${behind} ms behind live at ${now} ms`);
            }
        }
    }
    assert.ok(deepLead>.9,`reserve of ${deepLead} s while hidden`);assert.equal(late,0,'no silence');
    f.reader.Reset();assert.equal(f.listeners.has('visibilitychange'),false);assert.equal(f.listeners.has('pointermove'),false);
});
