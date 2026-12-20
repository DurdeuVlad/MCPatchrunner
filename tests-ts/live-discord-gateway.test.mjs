import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createGateway } from '../dist/live/discord-gateway.js';

const token = 'gateway-secret-token-never-print';
const gatewayHttp = 'wss://gateway.example';
const resumeHttp = 'wss://resume.example';

class FakeTimers {
  constructor() { this.now = 0; this.next = 1; this.queue = []; }
  set = (callback, ms) => {
    const handle = { id: this.next++, at: this.now + ms, callback };
    this.queue.push(handle);
    return handle;
  };
  clear = handle => { this.queue = this.queue.filter(item => item !== handle); };
  advance(ms) {
    const target = this.now + ms;
    for (;;) {
      const item = this.queue.filter(entry => entry.at <= target).sort((a, b) => a.at - b.at || a.id - b.id)[0];
      if (!item) break;
      this.queue = this.queue.filter(entry => entry !== item);
      this.now = item.at;
      item.callback();
    }
    this.now = target;
  }
}
class FakeWebSocket {
  static instances = [];
  constructor(url) {
    this.url = url;
    this.readyState = 0;
    this.sent = [];
    this.closeCalls = [];
    this.listeners = new Map();
    FakeWebSocket.instances.push(this);
  }
  addEventListener(type, listener) {
    if (!this.listeners.has(type)) this.listeners.set(type, []);
    this.listeners.get(type).push(listener);
  }
  emit(type, event = {}) { for (const listener of this.listeners.get(type) ?? []) listener(event); }
  send(data) { this.sent.push(JSON.parse(data)); }
  open() { this.readyState = 1; this.emit('open'); }
  message(frame) { this.emit('message', { data: JSON.stringify(frame) }); }
  close(code = 1000, reason = '') {
    this.closeCalls.push({ code, reason });
    this.readyState = 3;
    queueMicrotask(() => this.emit('close', { code, reason }));
  }
  serverClose(code = 1006, reason = '') {
    this.readyState = 3;
    this.emit('close', { code, reason });
  }
}
async function flush(times = 8) {
  for (let index = 0; index < times; index++) await new Promise(resolve => setImmediate(resolve));
}
function jsonResponse(status, body = { url: gatewayHttp }) {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}
function harness(options = {}) {
  FakeWebSocket.instances = [];
  const timers = new FakeTimers(), fetches = [], logs = [], dispatches = [];
  const statuses = [...(options.statuses ?? [200])];
  const fetcher = async (url, init) => {
    fetches.push({ url, init });
    if (options.networkFirst && fetches.length === 1) throw new Error(`network failed near Bot ${token}`);
    if (options.hangFetch) return new Promise((resolve, reject) => init.signal.addEventListener('abort', () => reject(new Error('aborted'))));
    const status = statuses.length > 1 ? statuses.shift() : statuses[0];
    return jsonResponse(status);
  };
  const gateway = createGateway({
    token,
    fetch: fetcher,
    WebSocket: FakeWebSocket,
    baseUrl: 'http://discord.invalid/api',
    now: () => timers.now,
    random: () => 0.5,
    setTimer: timers.set,
    clearTimer: timers.clear,
    maxBackoffMs: options.maxBackoffMs ?? 2000,
    log: line => logs.push(line),
    onDispatch: options.onDispatch ?? ((event, data) => { dispatches.push([event, data]); })
  });
  return { gateway, timers, fetches, logs, dispatches };
}
async function startedSocket(options = {}) {
  const instance = harness(options);
  await instance.gateway.start();
  await flush();
  assert.equal(FakeWebSocket.instances.length, 1);
  const socket = FakeWebSocket.instances[0];
  socket.open();
  socket.message({ op: 10, d: { heartbeat_interval: options.heartbeatInterval ?? 1000 } });
  await flush();
  return { ...instance, socket };
}
function cleanText(instance) {
  return JSON.stringify([instance.logs, instance.gateway.status()]);
}

test('gateway lookup, IDENTIFY, heartbeat sequence, missed ACK and RESUME use the exact settled protocol', async () => {
  const instance = await startedSocket();
  const { gateway, timers, fetches, dispatches, socket } = instance;
  assert.equal(fetches[0].url, 'http://discord.invalid/api/gateway/bot');
  assert.equal(fetches[0].init.headers.Authorization, `Bot ${token}`);
  assert.equal(socket.url, `${gatewayHttp}/?v=10&encoding=json`);
  assert.deepEqual(socket.sent[0], {
    op: 2,
    d: { token, intents: 0, properties: { os: process.platform, browser: 'mcpatchrunner', device: 'mcpatchrunner' } }
  });
  timers.advance(500);
  await flush();
  assert.deepEqual(socket.sent[1], { op: 1, d: null });
  socket.message({ op: 0, t: 'READY', s: 42, d: { session_id: 'session-a', resume_gateway_url: resumeHttp } });
  await flush();
  assert.equal(gateway.status().state, 'ready');
  assert.equal(gateway.status().sequence, 42);
  assert.deepEqual(dispatches[0], ['READY', { session_id: 'session-a', resume_gateway_url: resumeHttp }]);
  socket.message({ op: 11 });
  await flush();
  timers.advance(1000);
  await flush();
  assert.deepEqual(socket.sent[2], { op: 1, d: 42 });
  timers.advance(1000);
  await flush();
  assert.equal(socket.closeCalls[0].code, 4000);
  assert.equal(FakeWebSocket.instances.length, 1);
  timers.advance(750);
  await flush();
  assert.equal(FakeWebSocket.instances.length, 2);
  const resumed = FakeWebSocket.instances[1];
  assert.equal(resumed.url, `${resumeHttp}/?v=10&encoding=json`);
  resumed.open();
  resumed.message({ op: 10, d: { heartbeat_interval: 1000 } });
  await flush();
  assert.deepEqual(resumed.sent[0], { op: 6, d: { token, session_id: 'session-a', seq: 42 } });
  assert.equal(cleanText(instance).includes(token), false);
  await gateway.stop();
});

test('op7 reconnects with RESUME and op9 honors true and false jittered reauthentication', async () => {
  const instance = await startedSocket();
  const { gateway, timers, socket } = instance;
  socket.message({ op: 0, t: 'READY', s: 7, d: { session_id: 'session-op7', resume_gateway_url: resumeHttp } });
  await flush();
  socket.message({ op: 7 });
  await flush();
  assert.equal(socket.closeCalls.at(-1).code, 4000);
  timers.advance(750);
  await flush();
  const resumed = FakeWebSocket.instances[1];
  resumed.open();
  resumed.message({ op: 10, d: { heartbeat_interval: 1000 } });
  await flush();
  assert.deepEqual(resumed.sent[0], { op: 6, d: { token, session_id: 'session-op7', seq: 7 } });
  await gateway.stop();

  const invalidTrue = await startedSocket({ heartbeatInterval: 10000 });
  invalidTrue.socket.message({ op: 0, t: 'READY', s: 8, d: { session_id: 'session-true', resume_gateway_url: resumeHttp } });
  invalidTrue.socket.message({ op: 9, d: true });
  await flush();
  invalidTrue.timers.advance(3000);
  await flush();
  assert.equal(invalidTrue.socket.sent.some(frame => frame.op === 6 && frame.d?.session_id === 'session-true' && frame.d?.seq === 8), true);
  await invalidTrue.gateway.stop();

  const invalidFalse = await startedSocket({ heartbeatInterval: 10000 });
  invalidFalse.socket.message({ op: 0, t: 'READY', s: 9, d: { session_id: 'session-false', resume_gateway_url: resumeHttp } });
  invalidFalse.socket.message({ op: 9, d: false });
  await flush();
  assert.equal(invalidFalse.gateway.status().sessionId, undefined);
  invalidFalse.timers.advance(3000);
  await flush();
  assert.equal(invalidFalse.socket.sent.filter(frame => frame.op === 2).length, 1);
  invalidFalse.timers.advance(2000);
  await flush();
  assert.equal(invalidFalse.socket.sent.filter(frame => frame.op === 2).length, 2);
  assert.equal(invalidFalse.gateway.status().sessionId, undefined);
  await invalidFalse.gateway.stop();
});

test('every fatal close code stops without another connect attempt or token exposure', async () => {
  for (const code of [4004, 4010, 4011, 4012, 4013, 4014]) {
    const instance = await startedSocket();
    instance.socket.serverClose(code);
    await flush();
    assert.equal(instance.gateway.status().state, 'fatal');
    assert.match(instance.gateway.status().lastError, new RegExp(String(code)));
    instance.timers.advance(10000);
    await flush();
    assert.equal(FakeWebSocket.instances.length, 1);
    assert.equal(cleanText(instance).includes(token), false);
  }
});

test('every resumable close code reconnects, while invalid-session close codes clear resumability', async () => {
  for (const code of [4000, 4001, 4002, 4003, 4005, 4007, 4008, 4009]) {
    const instance = await startedSocket({ heartbeatInterval: 10000 });
    instance.socket.message({ op: 0, t: 'READY', s: 20, d: { session_id: `session-${code}`, resume_gateway_url: resumeHttp } });
    await flush();
    instance.socket.serverClose(code);
    await flush();
    instance.timers.advance(750);
    await flush();
    assert.equal(FakeWebSocket.instances.length, 2);
    const next = FakeWebSocket.instances[1];
    next.open();
    next.message({ op: 10, d: { heartbeat_interval: 10000 } });
    await flush();
    if (code === 4007 || code === 4009) {
      assert.equal(next.sent.length, 0);
      instance.timers.advance(4250);
      await flush();
      assert.equal(next.sent[0].op, 2);
      assert.equal(instance.gateway.status().sequence, null);
    } else {
      assert.deepEqual(next.sent[0], { op: 6, d: { token, session_id: `session-${code}`, seq: 20 } });
    }
    assert.equal(cleanText(instance).includes(token), false);
    await instance.gateway.stop();
  }
});

test('resumable closes reconnect with growing capped backoff and READY resets it', async () => {
  const instance = await startedSocket({ maxBackoffMs: 2000 });
  const { gateway, timers, socket } = instance;
  socket.message({ op: 0, t: 'READY', s: 3, d: { session_id: 'session-backoff', resume_gateway_url: resumeHttp } });
  await flush();
  socket.serverClose(4008);
  await flush();
  timers.advance(749);
  await flush();
  assert.equal(FakeWebSocket.instances.length, 1);
  timers.advance(1);
  await flush();
  assert.equal(FakeWebSocket.instances.length, 2);
  const second = FakeWebSocket.instances[1];
  second.open();
  second.message({ op: 10, d: { heartbeat_interval: 1000 } });
  await flush();
  second.serverClose(4000);
  await flush();
  timers.advance(1500);
  await flush();
  assert.equal(FakeWebSocket.instances.length, 3);
  const third = FakeWebSocket.instances[2];
  third.open();
  third.message({ op: 10, d: { heartbeat_interval: 1000 } });
  await flush();
  third.serverClose(4000);
  await flush();
  timers.advance(1500);
  await flush();
  assert.equal(FakeWebSocket.instances.length, 4);
  const fourth = FakeWebSocket.instances[3];
  fourth.open();
  fourth.message({ op: 10, d: { heartbeat_interval: 1000 } });
  fourth.message({ op: 0, t: 'RESUMED', s: 4, d: {} });
  await flush();
  assert.equal(gateway.status().state, 'ready');
  fourth.serverClose(1000);
  await flush();
  timers.advance(750);
  await flush();
  assert.equal(FakeWebSocket.instances.length, 5);
  assert.equal(gateway.status().reconnects >= 4, true);
  await gateway.stop();
});

test('gateway lookup authentication failure is fatal while server, rate-limit and network failures retry after backoff', async () => {
  for (const status of [503, 429]) {
    const retry = harness({ statuses: [status, 200] });
    await retry.gateway.start();
    await flush();
    assert.equal(FakeWebSocket.instances.length, 0);
    retry.timers.advance(750);
    await flush();
    assert.equal(FakeWebSocket.instances.length, 1);
    assert.equal(retry.fetches.length, 2);
    await retry.gateway.stop();
  }

  const network = harness({ networkFirst: true });
  await network.gateway.start();
  await flush();
  assert.equal(FakeWebSocket.instances.length, 0);
  network.timers.advance(750);
  await flush();
  assert.equal(FakeWebSocket.instances.length, 1);
  assert.equal(cleanText(network).includes(token), false);
  await network.gateway.stop();

  const fatal = harness({ statuses: [401] });
  await fatal.gateway.start();
  await flush();
  assert.equal(fatal.gateway.status().state, 'fatal');
  fatal.timers.advance(10000);
  await flush();
  assert.equal(fatal.fetches.length, 1);
  assert.equal(FakeWebSocket.instances.length, 0);
  assert.equal(cleanText(fatal).includes(token), false);
});

test('dispatch sequence reaches onDispatch and handler failures are redacted without crashing', async () => {
  const instance = harness({
    onDispatch: () => { throw new Error(`handler leaked Bot ${token}`); }
  });
  await instance.gateway.start();
  await flush();
  const socket = FakeWebSocket.instances[0];
  socket.open();
  socket.message({ op: 10, d: { heartbeat_interval: 1000 } });
  socket.message({ op: 0, t: 'READY', s: 55, d: { session_id: `prefix-${token}-suffix`, resume_gateway_url: resumeHttp } });
  await flush();
  assert.equal(instance.gateway.status().state, 'ready');
  assert.equal(instance.gateway.status().sequence, 55);
  assert.equal(instance.gateway.status().sessionId.includes(token), false);
  assert.match(instance.logs.join('\n'), /dispatch handler failed/);
  assert.equal(instance.logs.join('\n').includes(token), false);
  assert.match(instance.logs.join('\n'), /\[redacted\]/);
  socket.message({ op: 0, t: 'RESUMED', s: 56, d: {} });
  await flush();
  assert.equal(instance.gateway.status().sequence, 56);
  await instance.gateway.stop();
});

test('stop closes cleanly, is idempotent and prevents further reconnects', async () => {
  const instance = await startedSocket();
  const { gateway, socket, timers } = instance;
  socket.message({ op: 0, t: 'READY', s: 1, d: { session_id: 'session-stop', resume_gateway_url: resumeHttp } });
  await flush();
  await Promise.all([gateway.stop(), gateway.stop()]);
  await gateway.stop();
  assert.equal(gateway.status().state, 'stopped');
  assert.equal(socket.closeCalls.at(-1).code, 1000);
  timers.advance(10000);
  await flush();
  assert.equal(FakeWebSocket.instances.length, 1);
  assert.equal(cleanText(instance).includes(token), false);

  const hanging = harness({ hangFetch: true });
  await hanging.gateway.start();
  await flush();
  await Promise.all([hanging.gateway.stop(), hanging.gateway.stop()]);
  assert.equal(hanging.gateway.status().state, 'stopped');
  assert.equal(FakeWebSocket.instances.length, 0);
});
