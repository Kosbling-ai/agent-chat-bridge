import { createCodexAdapter } from './adapter.mjs';

export class CodexLifecycleError extends Error {
  constructor(code, { outcome = 'not_started' } = {}) {
    super(code);
    this.name = 'CodexLifecycleError';
    this.code = code;
    this.outcome = outcome;
  }
}

const lifecycleError = (code, options) => new CodexLifecycleError(code, options);
const wait = (milliseconds, signal) => new Promise((resolve, reject) => {
  if (signal?.aborted) { reject(lifecycleError('codex_lifecycle_stopping')); return; }
  const timer = setTimeout(resolve, milliseconds);
  signal?.addEventListener('abort', () => {
    clearTimeout(timer);
    reject(lifecycleError('codex_lifecycle_stopping'));
  }, { once: true });
});

function positive(value, fallback, maximum) {
  const result = value ?? fallback;
  if (!Number.isSafeInteger(result) || result < 1 || result > maximum) throw lifecycleError('invalid_codex_lifecycle_options');
  return result;
}

/**
 * Owns the sole physical Codex adapter. Runtime admission remains a D2 concern:
 * callers must synchronously reserve before their first await, then release in finally.
 */
export function createCodexLifecycle(options, dependencies = {}) {
  const adapterFactory = dependencies.adapterFactory ?? createCodexAdapter;
  const isDurablyBusy = dependencies.isDurablyBusy ?? (async () => false);
  const eventSink = dependencies.eventSink ?? (async () => {});
  const log = dependencies.log ?? (() => {});
  const now = dependencies.now ?? Date.now;
  const setTimer = dependencies.setTimeout ?? setTimeout;
  const clearTimer = dependencies.clearTimeout ?? clearTimeout;
  const sleep = dependencies.sleep ?? wait;
  if (typeof adapterFactory !== 'function' || typeof isDurablyBusy !== 'function'
      || typeof eventSink !== 'function' || typeof now !== 'function') {
    throw lifecycleError('invalid_codex_lifecycle_options');
  }
  const idleMs = positive(options?.idleMs, 60000, 24 * 60 * 60 * 1000);
  const stableResetMs = positive(options?.stableResetMs, 60000, 24 * 60 * 60 * 1000);
  const rebuildDelaysMs = options?.rebuildDelaysMs ?? [1000, 2000, 4000, 8000, 16000];
  if (!Array.isArray(rebuildDelaysMs) || rebuildDelaysMs.length !== 5
      || rebuildDelaysMs.some(value => !Number.isSafeInteger(value) || value < 0 || value > 300000)) {
    throw lifecycleError('invalid_codex_lifecycle_options');
  }
  const adapterOptions = {
    ...options,
    rpcTimeoutMs: options?.rpcTimeoutMs ?? 120000,
    shutdownGraceMs: options?.closeGraceMs ?? options?.shutdownGraceMs ?? 5000,
  };
  for (const key of ['idleMs', 'stableResetMs', 'rebuildDelaysMs', 'closeGraceMs']) delete adapterOptions[key];

  let state = 'idle';
  let adapter;
  let generation = 0;
  let failures = 0;
  let lastActivity = now();
  let startFlight;
  let adapterCloseFlight;
  let idleTimer;
  let stableTimer;
  let shutdownFlight;
  let stopping = false;
  const reservations = new Set();
  const rebuildAbort = new AbortController();

  function lifecycle(level, operation, status, code) {
    try { Promise.resolve(log(level, operation, status, code ? { code } : {})).catch(() => {}); } catch { /* observers cannot own lifecycle */ }
  }
  async function emit(kind, value, childGeneration) {
    if (childGeneration !== generation || stopping) return;
    try { await eventSink({ kind, generation: childGeneration, value }); }
    catch {
      lifecycle('error', 'codex_lifecycle_sink', 'failed', 'codex_lifecycle_sink_failed');
      throw lifecycleError('codex_lifecycle_sink_failed', { outcome: 'unknown' });
    }
  }
  function clearIdleTimer() { if (idleTimer) clearTimer(idleTimer); idleTimer = undefined; }
  function clearStableTimer() { if (stableTimer) clearTimer(stableTimer); stableTimer = undefined; }
  function scheduleStableReset(childGeneration) {
    clearStableTimer();
    stableTimer = setTimer(() => {
      stableTimer = undefined;
      if (!stopping && state === 'ready' && childGeneration === generation) failures = 0;
    }, stableResetMs);
    stableTimer?.unref?.();
  }
  function scheduleIdle() {
    clearIdleTimer();
    if (stopping || state !== 'ready' || reservations.size || !adapter) return;
    const delay = Math.max(1, idleMs - Math.max(0, now() - lastActivity));
    idleTimer = setTimer(() => { idleTimer = undefined; void retireIdle(); }, delay);
    idleTimer?.unref?.();
  }
  function noteActivity() {
    lastActivity = now();
    scheduleIdle();
  }
  function reserve(label = 'native') {
    if (stopping || state === 'stopping' || state === 'stopped') throw lifecycleError('codex_lifecycle_stopping');
    const token = { label, released: false };
    reservations.add(token);
    clearIdleTimer();
    return () => {
      if (token.released) return;
      token.released = true;
      reservations.delete(token);
      scheduleIdle();
    };
  }
  async function closeAdapter(target = adapter) {
    if (!target) return;
    if (target !== adapter) { await target.close(); return; }
    if (!adapterCloseFlight) {
      adapterCloseFlight = Promise.resolve().then(() => target.close()).then(() => {
        if (adapter === target) adapter = undefined;
      });
    }
    try { await adapterCloseFlight; } finally { adapterCloseFlight = undefined; }
  }
  function makeAdapter() {
    const childGeneration = ++generation;
    const instance = adapterFactory(adapterOptions, {
      onNotification: message => {
        if (childGeneration !== generation || instance !== adapter || stopping) return undefined;
        noteActivity();
        return emit('notification', message, childGeneration);
      },
      onFault: event => {
        if (childGeneration !== generation || instance !== adapter || stopping) return undefined;
        const wasReady = state === 'ready';
        clearIdleTimer();
        clearStableTimer();
        state = 'rebuilding';
        if (wasReady) failures++;
        const delivered = emit('fault', event, childGeneration);
        queueRebuild();
        return delivered;
      },
      log,
    });
    adapter = instance;
    return { instance, childGeneration };
  }
  async function recover() {
    while (!stopping) {
      if (adapter) {
        try { await closeAdapter(); }
        catch {
          state = 'failed';
          lifecycle('error', 'codex_rebuild', 'failed', 'codex_close_unconfirmed');
          throw lifecycleError('codex_close_unconfirmed', { outcome: 'unknown' });
        }
      }
      if (failures >= rebuildDelaysMs.length) {
        state = 'failed';
        lifecycle('error', 'codex_rebuild', 'failed', 'codex_rebuild_exhausted');
        throw lifecycleError('codex_rebuild_exhausted', { outcome: 'unknown' });
      }
      if (failures) {
        state = 'rebuilding';
        try { await sleep(rebuildDelaysMs[Math.min(failures - 1, rebuildDelaysMs.length - 1)], rebuildAbort.signal); }
        catch (reason) { if (stopping) throw lifecycleError('codex_lifecycle_stopping'); throw reason; }
      } else state = 'starting';
      if (stopping) throw lifecycleError('codex_lifecycle_stopping');
      const { instance, childGeneration } = makeAdapter();
      try {
        await instance.start();
        if (stopping || instance !== adapter || childGeneration !== generation) {
          await closeAdapter(instance);
          throw lifecycleError('codex_lifecycle_stopping');
        }
        state = 'ready';
        lastActivity = now();
        scheduleStableReset(childGeneration);
        scheduleIdle();
        lifecycle('info', 'codex_rebuild', 'succeeded');
        return;
      } catch (reason) {
        if (stopping) throw lifecycleError('codex_lifecycle_stopping');
        failures++;
        try { await closeAdapter(instance); }
        catch {
          state = 'failed';
          lifecycle('error', 'codex_rebuild', 'failed', 'codex_close_unconfirmed');
          throw lifecycleError('codex_close_unconfirmed', { outcome: 'unknown' });
        }
        if (failures >= rebuildDelaysMs.length) {
          state = 'failed';
          lifecycle('error', 'codex_rebuild', 'failed', 'codex_rebuild_exhausted');
          throw lifecycleError('codex_rebuild_exhausted', { outcome: reason?.outcome ?? 'unknown' });
        }
      }
    }
    throw lifecycleError('codex_lifecycle_stopping');
  }
  function queueRebuild() {
    if (stopping || state === 'failed') return startFlight;
    if (!startFlight) {
      startFlight = recover().finally(() => { startFlight = undefined; });
      startFlight.catch(() => {});
    }
    return startFlight;
  }
  async function ensureReady() {
    if (stopping || state === 'stopping' || state === 'stopped') throw lifecycleError('codex_lifecycle_stopping');
    if (state === 'failed') throw lifecycleError('codex_lifecycle_failed', { outcome: 'unknown' });
    if (state === 'ready' && adapter?.status().state === 'ready') return;
    await queueRebuild();
    if (state !== 'ready') throw lifecycleError('codex_lifecycle_failed', { outcome: 'unknown' });
  }
  async function retireIdle() {
    if (stopping || state !== 'ready' || reservations.size || !adapter) { scheduleIdle(); return; }
    const current = adapter;
    const childGeneration = generation;
    const facts = current.status();
    if (facts.pendingRequests || facts.queuedNotifications) { scheduleIdle(); return; }
    state = 'idle_closing';
    let busy = true;
    try { busy = await isDurablyBusy(); }
    catch {
      lifecycle('warning', 'codex_idle_check', 'degraded', 'codex_activity_unavailable');
    }
    if (stopping) return;
    if (busy || reservations.size || current !== adapter || childGeneration !== generation
        || current.status().pendingRequests || current.status().queuedNotifications) {
      state = 'ready';
      scheduleIdle();
      return;
    }
    clearStableTimer();
    try {
      await closeAdapter(current);
      state = 'idle';
      lifecycle('info', 'codex_idle_close', 'succeeded');
    } catch {
      state = 'failed';
      lifecycle('error', 'codex_idle_close', 'failed', 'codex_close_unconfirmed');
    }
  }
  async function invoke(method, params) {
    const release = reserve(`rpc:${method}`);
    try {
      await ensureReady();
      const current = adapter;
      const childGeneration = generation;
      const result = await current[method](params);
      if (current !== adapter || childGeneration !== generation) throw lifecycleError('codex_generation_changed', { outcome: 'unknown' });
      noteActivity();
      return result;
    } finally { release(); }
  }

  return Object.freeze({
    initialize: ensureReady,
    ensureReady,
    reserve,
    noteActivity,
    status: () => ({
      state,
      connected: state === 'ready' && adapter?.status().state === 'ready',
      acceptingNew: state === 'ready',
      generation,
      reservations: reservations.size,
      retryAttempt: failures,
      lastActivity,
      ...(adapter ? { adapter: adapter.status() } : {}),
    }),
    startThread(params = {}) { return invoke('startThread', params); },
    resumeThread(params) { return invoke('resumeThread', params); },
    readThread(params) { return invoke('readThread', params); },
    startTurn(params) { return invoke('startTurn', params); },
    steerTurn(params) { return invoke('steerTurn', params); },
    interruptTurn(params) { return invoke('interruptTurn', params); },
    close() {
      if (shutdownFlight) return shutdownFlight;
      stopping = true;
      state = 'stopping';
      clearIdleTimer();
      clearStableTimer();
      rebuildAbort.abort();
      shutdownFlight = (async () => {
        try { await startFlight; } catch { /* cancelled rebuild */ }
        await closeAdapter();
        state = 'stopped';
      })();
      return shutdownFlight;
    },
  });
}
