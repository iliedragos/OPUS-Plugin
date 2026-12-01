'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');
const { serverModule } = require('./server-helpers');

// Exercise the actual pinned upstream StreamServer/StreamClient implementation.
// Native encoders, sockets, config and stdin are isolated test doubles; do not
// start the FM-DX server, install its npm dependencies or access real devices.
async function upstreamServer() {
    const file = path.join(process.env.FM_DX_WEBSERVER_DIR || path.resolve(__dirname, '../.test-upstream'),
        'server/stream/3las.server.js');
    const mod = { exports: {} };
    const errors = [];
    const settings = { FallbackUseMp3: false, FallbackUseWav: false };
    const localFs = { readFileSync(name) {
        assert.equal(path.resolve(name), path.resolve(path.dirname(file), 'settings.json'));
        return JSON.stringify(settings);
    } };
    const denySpawn = () => { throw new Error('Unexpected upstream encoder spawn'); };
    const logger = { logDebug() {}, logInfo() {}, logWarn() {}, logFfmpeg() {},
        logError(...args) { errors.push(args.map(String).join(' ')); } };
    const dependencies = {
        fs: localFs, path, './checkFFmpeg': async () => 'ffmpeg',
        child_process: { spawn: denySpawn }, '../console': logger,
        '../server_config': { serverConfig: { audio: { audioChannels: 2, samplerateOffset: 0 } } },
        ws: { OPEN: 1 }
    };
    const context = {
        module: mod, exports: mod.exports, __dirname: path.dirname(file),
        Buffer, process: { stdin: new EventEmitter() },
        require(name) {
            assert.ok(Object.hasOwn(dependencies, name), 'Unexpected upstream dependency: ' + name);
            return dependencies[name];
        }
    };
    vm.runInNewContext(fs.readFileSync(file, 'utf8'), context, { filename: file, timeout: 1000 });
    let timer;
    try {
        await Promise.race([mod.exports.waitUntilReady,
            new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('Upstream initialization timed out: ' + errors.join('; '))), 2000); })]);
    } finally { clearTimeout(timer); }
    assert.deepEqual(errors, []);
    assert.ok(mod.exports.Server);
    return mod.exports.Server;
}

function fakeEncoder() {
    const child = new EventEmitter();
    child.stdin = new EventEmitter();
    child.stdin.writable = true;
    child.stdin.write = () => true;
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = () => {};
    return child;
}

function fakeSocket() {
    const socket = new EventEmitter();
    socket.readyState = 1;
    socket.bufferedAmount = 0;
    socket.sent = [];
    socket.send = (data, options) => socket.sent.push({ data, options });
    socket.close = () => { if (socket.readyState !== 1) return; socket.readyState = 3; socket.emit('close'); };
    return socket;
}

test('actual upstream 3LAS client switches fallback, receives Opus, and is cleaned up', async () => {
    const server = await upstreamServer();
    let primed = 0;
    server.FallbackProvider.mp3 = { PrimeClient() { primed++; } };
    const { api } = serverModule({ spawn: fakeEncoder });
    const provider = api.installServerHooks(server, 'ffmpeg');
    try {
        assert.equal(api.installServerHooks(server, 'ffmpeg'), provider, 'hooks must be idempotent');
        const socket = fakeSocket();
        server.OnServerConnection(socket);
        const client = [...server.Clients][0];
        const select = format => socket.emit('message', Buffer.from(JSON.stringify({ type: 'fallback', data: format })), false);

        select('mp3');
        assert.equal(primed, 1);
        assert.equal(server.FallbackClients.mp3.has(client), true);
        select('opus');
        assert.equal(server.FallbackClients.mp3.size, 0);
        assert.equal(server.FallbackClients.opus.has(client), true);
        assert.equal(server.GetStats().Fallback.opus, 1);
        assert.equal(server.GetStats().Total, 1);

        const packet = Buffer.from([1, 2, 3]);
        provider.SendPacket(client, packet);
        assert.equal(socket.sent.length, 1);
        assert.deepEqual(socket.sent[0].data, packet);
        assert.equal(socket.sent[0].options.binary, true);

        select('mp3');
        assert.equal(primed, 2);
        assert.equal(server.FallbackClients.opus.size, 0);
        assert.equal(server.GetStats().Total, 1);
        select('opus');
        socket.close();
        assert.equal(server.Clients.size, 0);
        assert.equal(server.FallbackClients.opus.size, 0);
        assert.equal(server.GetStats().Total, 0);
    } finally {
        provider.Dispose();
    }
});
