import { redact } from '../health.js';

type UnknownRecord = Record<string, unknown>;
type TimerHandle = unknown;
type TimerCallback = () => void;
export type GatewayStatus = {
  state: 'idle' | 'connecting' | 'ready' | 'stopped' | 'fatal';
  sessionId?: string;
  sequence: number | null;
  reconnects: number;
  lastError?: string;
};
export type GatewayOptions = {
  token: string;
  fetch?: typeof fetch;
  WebSocket?: typeof WebSocket;
  baseUrl?: string;
  now?: () => number;
  random?: () => number;
  setTimer?: (callback: TimerCallback, ms: number) => TimerHandle;
  clearTimer?: (handle: TimerHandle) => void;
  onDispatch: (event: string, data: unknown) => void | Promise<void>;
  log?: (line: string) => void;
  maxBackoffMs?: number;
};

type SocketEvent = { data?: unknown; code?: number; reason?: string; message?: unknown };
type SocketLike = {
  readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: string, listener: (event: never) => void): void;
  removeEventListener?(type: string, listener: (event: never) => void): void;
};
type SocketConstructor = new (url: string) => SocketLike;

const initialBackoffMs = 1000, identifySpacingMs = 5000;
const fatalCloseCodes = new Set([4004, 4010, 4011, 4012, 4013, 4014]);

function object(value: unknown): UnknownRecord | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as UnknownRecord : null;
}
function scrub(text: string, token: string): string {
  return redact(text.split(`Bot ${token}`).join('[redacted]').split(token).join('[redacted]')).slice(0, 240);
}
function detail(error: unknown): string {
  return error instanceof Error ? error.message : String(error ?? 'unknown error');
}
function normalizeBase(value: string | undefined): string {
  const base = new URL(value ?? 'https://discord.com/api/v10');
  if (!['http:', 'https:'].includes(base.protocol) || base.username || base.password || base.search || base.hash) throw new Error('Invalid Discord base URL');
  return `${base.origin}${base.pathname.replace(/\/+$/, '')}`;
}
function gatewayUrl(url: string): string {
  return `${url.replace(/\/+$/, '')}/?v=10&encoding=json`;
}

/** Create the Discord Gateway transport. It owns connection lifecycle only; application dispatches are delegated to onDispatch. */
export function createGateway(options: GatewayOptions): {
  start(): Promise<void>;
  stop(): Promise<void>;
  status(): GatewayStatus;
} {
  const token = options.token;
  if (typeof token !== 'string' || !token || /\s/.test(token) || /[\x00-\x1f\x7f]/.test(token)) throw new Error('Invalid Discord bot token');
  const fetcher = options.fetch ?? fetch;
  const Socket = (options.WebSocket ?? WebSocket) as unknown as SocketConstructor;
  const base = normalizeBase(options.baseUrl);
  const now = options.now ?? (() => Date.now());
  const random = options.random ?? Math.random;
  const setTimer = options.setTimer ?? ((callback: TimerCallback, ms: number) => setTimeout(callback, ms));
  const clearTimer = options.clearTimer ?? ((handle: TimerHandle) => clearTimeout(handle as NodeJS.Timeout));
  const maxBackoffMs = options.maxBackoffMs ?? 60000;
  if (!Number.isFinite(maxBackoffMs) || maxBackoffMs <= 0) throw new Error('Invalid Discord gateway maximum backoff');
  const baseBackoffMs = Math.min(initialBackoffMs, maxBackoffMs);
  const logLine = (line: string) => options.log?.(scrub(line, token));

  let state: GatewayStatus['state'] = 'idle', sessionId: string | undefined, resumeUrl: string | undefined;
  let sequence: number | null = null, reconnects = 0, lastError: string | undefined;
  let stopping = false, started = false, socket: SocketLike | undefined, heartbeat: TimerHandle | undefined;
  let heartbeatAcked = true, backoffMs = baseBackoffMs, lastIdentifyAt: number | null = null;
  let identifyChain = Promise.resolve();
  const pendingTimers = new Set<TimerHandle>(), stopWaiters = new Set<() => void>();
  let closeWaiter: (() => void) | undefined, runPromise: Promise<void> | undefined, stopPromise: Promise<void> | undefined, activeFetchAbort: AbortController | undefined;

  function schedule(callback: TimerCallback, ms: number): TimerHandle {
    let handle: TimerHandle;
    handle = setTimer(() => {
      pendingTimers.delete(handle);
      callback();
    }, Math.max(0, ms));
    pendingTimers.add(handle);
    return handle;
  }
  function cancel(handle: TimerHandle | undefined): void {
    if (handle !== undefined && pendingTimers.delete(handle)) clearTimer(handle);
  }
  function sleep(ms: number): Promise<void> {
    if (stopping) return Promise.resolve();
    return new Promise(resolve => {
      let finished = false;
      const finish = () => {
        if (finished) return;
        finished = true;
        cancel(handle);
        stopWaiters.delete(finish);
        resolve();
      };
      const handle = schedule(finish, ms);
      stopWaiters.add(finish);
    });
  }
  function clearHeartbeat(): void {
    cancel(heartbeat);
    heartbeat = undefined;
    heartbeatAcked = true;
  }
  function send(frame: UnknownRecord): void {
    socket?.send(JSON.stringify(frame));
  }
  function identifyFrame(): UnknownRecord {
    return { op: 2, d: { token, intents: 0, properties: { os: process.platform, browser: 'mcpatchrunner', device: 'mcpatchrunner' } } };
  }
  function resumeFrame(): UnknownRecord | null {
    return sessionId && sequence !== null ? { op: 6, d: { token, session_id: sessionId, seq: sequence } } : null;
  }
  async function sendIdentify(expectedSocket: SocketLike): Promise<void> {
    const wait = lastIdentifyAt === null ? 0 : identifySpacingMs - (now() - lastIdentifyAt);
    if (wait > 0) await sleep(wait);
    if (stopping || socket !== expectedSocket || expectedSocket.readyState !== 1) return;
    lastIdentifyAt = now();
    send(identifyFrame());
  }
  function queueIdentify(expectedSocket: SocketLike): void {
    identifyChain = identifyChain.then(() => sendIdentify(expectedSocket)).catch(error => logLine(`Discord gateway identify failed: ${detail(error)}`));
  }
  function clearSession(): void {
    sessionId = undefined;
    resumeUrl = undefined;
    sequence = null;
  }
  function authenticate(expectedSocket: SocketLike): void {
    const resume = resumeFrame();
    if (resume) send(resume);
    else queueIdentify(expectedSocket);
  }
  function scheduleAuthentication(expectedSocket: SocketLike, resumable: boolean): void {
    const jitterMs = 1000 + random() * 4000;
    void sleep(jitterMs).then(() => {
      if (stopping || socket !== expectedSocket || expectedSocket.readyState !== 1) return;
      if (resumable) {
        const resume = resumeFrame();
        if (resume) send(resume);
        else queueIdentify(expectedSocket);
      } else {
        queueIdentify(expectedSocket);
      }
    });
  }
  function startHeartbeat(intervalMs: number, expectedSocket: SocketLike): void {
    clearHeartbeat();
    heartbeatAcked = true;
    const beat = () => {
      if (socket !== expectedSocket || stopping) return;
      if (!heartbeatAcked) {
        expectedSocket.close(4000, 'heartbeat acknowledgement missed');
        return;
      }
      send({ op: 1, d: sequence });
      heartbeatAcked = false;
      heartbeat = schedule(beat, intervalMs);
    };
    heartbeat = schedule(beat, intervalMs * random());
  }
  async function fetchGateway(): Promise<string> {
    const abort = new AbortController();
    activeFetchAbort = abort;
    const timeout = schedule(() => abort.abort(), 15000);
    try {
      let response: Response;
      try {
        response = await fetcher(`${base}/gateway/bot`, { headers: { Authorization: `Bot ${token}` }, redirect: 'error', signal: abort.signal });
      } catch (error) {
        throw Object.assign(new Error(`Discord gateway lookup failed: ${detail(error)}`), { retryable: true });
      }
      if (response.status === 401) throw Object.assign(new Error('Discord gateway authentication failed (401)'), { fatal: true });
      if (!response.ok) throw Object.assign(new Error(`Discord gateway lookup failed with status ${response.status}`), { retryable: true });
      let body: unknown;
      try { body = await response.json(); } catch (error) { throw Object.assign(new Error(`Discord gateway lookup returned malformed JSON: ${detail(error)}`), { retryable: true }); }
      const url = object(body)?.url;
      if (typeof url !== 'string' || !url) throw Object.assign(new Error('Discord gateway lookup returned no URL'), { retryable: true });
      return url;
    } finally {
      cancel(timeout);
      if (activeFetchAbort === abort) activeFetchAbort = undefined;
    }
  }

  function connectOnce(url: string): Promise<number> {
    return new Promise(resolve => {
      const current = new Socket(url);
      socket = current;
      let closed = false;
      const finish = (code: number) => {
        if (closed) return;
        closed = true;
        clearHeartbeat();
        if (socket === current) socket = undefined;
        resolve(code);
      };
      const onOpen = () => logLine('Discord gateway socket opened');
      const onError = (event: SocketEvent) => logLine(`Discord gateway socket error: ${detail(event?.message ?? 'socket error')}`);
      const onClose = (event: SocketEvent) => finish(typeof event?.code === 'number' ? event.code : 1006);
      const onMessage = (event: SocketEvent) => {
        let frame: UnknownRecord;
        try { frame = object(JSON.parse(String(event.data))) ?? {}; }
        catch { logLine('Discord gateway sent malformed JSON'); return; }
        const op = frame.op, data = frame.d;
        if (typeof frame.s === 'number') sequence = frame.s;
        if (op === 10) {
          const interval = object(data)?.heartbeat_interval;
          if (typeof interval === 'number' && Number.isFinite(interval) && interval > 0) startHeartbeat(interval, current);
          authenticate(current);
        } else if (op === 11) {
          heartbeatAcked = true;
        } else if (op === 1) {
          send({ op: 1, d: sequence });
        } else if (op === 7) {
          current.close(4000, 'reconnect requested');
        } else if (op === 9) {
          if (data !== true) clearSession();
          scheduleAuthentication(current, data === true);
        } else if (op === 0 && typeof frame.t === 'string') {
          const name = frame.t;
          if (name === 'READY') {
            const ready = object(data);
            if (typeof ready?.session_id === 'string') sessionId = ready.session_id;
            if (typeof ready?.resume_gateway_url === 'string') resumeUrl = ready.resume_gateway_url;
            state = 'ready';
            backoffMs = baseBackoffMs;
          } else if (name === 'RESUMED') {
            state = 'ready';
            backoffMs = baseBackoffMs;
          }
          void Promise.resolve()
            .then(() => options.onDispatch(name, data))
            .catch(error => logLine(`Discord dispatch handler failed for ${name}: ${detail(error)}`));
        }
      };
      current.addEventListener('open', onOpen as never);
      current.addEventListener('error', onError as never);
      current.addEventListener('close', onClose as never);
      current.addEventListener('message', onMessage as never);
      closeWaiter = () => {
        if (!closed && socket === current) {
          try { current.close(1000, 'worker shutdown'); } catch { /* close errors are irrelevant during shutdown */ }
        }
      };
    });
  }

  async function reconnectDelay(): Promise<void> {
    reconnects += 1;
    const wait = backoffMs * (0.5 + random() * 0.5);
    backoffMs = Math.min(backoffMs * 2, maxBackoffMs);
    await sleep(wait);
  }
  async function run(): Promise<void> {
    let first = true;
    while (!stopping && state !== 'fatal') {
      state = 'connecting';
      if (!first) await reconnectDelay();
      first = false;
      if (stopping) break;
      let url: string;
      try { url = await fetchGateway(); }
      catch (error) {
        const flagged = error as { fatal?: boolean };
        lastError = scrub(detail(error), token);
        logLine(`Discord gateway lookup failed: ${lastError}`);
        if (flagged.fatal) {
          state = 'fatal';
          break;
        }
        continue;
      }
      if (stopping) break;
      const useUrl = sessionId && resumeUrl ? resumeUrl : url;
      let code: number;
      try { code = await connectOnce(gatewayUrl(useUrl)); }
      catch (error) {
        lastError = scrub(`Discord gateway connection failed: ${detail(error)}`, token);
        logLine(lastError);
        continue;
      }
      if (stopping) break;
      if (code === 4007 || code === 4009) clearSession();
      if (fatalCloseCodes.has(code)) {
        state = 'fatal';
        lastError = `Discord gateway closed fatally with code ${code}`;
        logLine(lastError);
        break;
      }
      lastError = `Discord gateway closed with code ${code}`;
      logLine(`Discord gateway closed with code ${code}; reconnecting`);
    }
    if (stopping && state !== 'fatal') state = 'stopped';
  }

  return {
    async start() {
      if (started && state !== 'stopped' && state !== 'fatal') return;
      started = true;
      stopping = false;
      stopPromise = undefined;
      state = 'connecting';
      runPromise = run();
      await Promise.resolve();
    },
    stop() {
      if (!stopPromise) {
        stopPromise = (async () => {
          if (started && !stopping) {
            stopping = true;
            clearHeartbeat();
            for (const handle of [...pendingTimers]) cancel(handle);
            for (const finish of [...stopWaiters]) finish();
            closeWaiter?.();
            activeFetchAbort?.abort();
          }
          if (runPromise) await runPromise;
          if (state !== 'fatal') state = 'stopped';
        })();
      }
      return stopPromise;
    },
    status() {
      const result: GatewayStatus = { state, sequence, reconnects };
      if (sessionId) result.sessionId = scrub(sessionId, token);
      if (lastError) result.lastError = scrub(lastError, token);
      return result;
    }
  };
}
