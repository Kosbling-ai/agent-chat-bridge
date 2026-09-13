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

/** Owns the sole physical adapter. D2 callers reserve before their first await. */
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
      || typeof eventSink !== 'function' || typeof now !== 'function') throw lifecycleError('invalid_codex_lifecycle_options');
  const idleMs = positive(options?.idleMs, 60000, 24 * 60 * 60 * 1000);
  const idleBusyRecheckMs = positive(options?.idleBusyRecheckMs, 5000, 60 * 60 * 1000);
  const idleErrorRecheckMs = positive(options?.idleErrorRecheckMs, 15000, 60 * 60 * 1000);
  const idleCheckTimeoutMs = positive(options?.idleCheckTimeoutMs, 5000, 30000);
  const stableResetMs = positive(options?.stableResetMs, 60000, 24 * 60 * 60 * 1000);
  const rebuildDelaysMs = options?.rebuildDelaysMs ?? [1000, 2000, 4000, 8000, 16000];
  if (!Array.isArray(rebuildDelaysMs) || rebuildDelaysMs.length !== 5
      || rebuildDelaysMs.some(value => !Number.isSafeInteger(value) || value < 0 || value > 300000)) {
    throw lifecycleError('invalid_codex_lifecycle_options');
  }
  const adapterOptions = { ...options, rpcTimeoutMs: options?.rpcTimeoutMs ?? 120000,
    shutdownGraceMs: options?.closeGraceMs ?? options?.shutdownGraceMs ?? 5000 };
  for (const key of ['idleMs', 'idleBusyRecheckMs', 'idleErrorRecheckMs', 'idleCheckTimeoutMs',
    'stableResetMs', 'rebuildDelaysMs', 'closeGraceMs']) delete adapterOptions[key];

  let state = 'idle';
  let adapter;
  let generation = 0;
  let currentGeneration;
  let failures = 0;
  let lastActivity = now();
  let transitionTail = Promise.resolve();
  let transitionKind = 'none';
  let wakeFlight;
  let idleFlight;
  let idleOwner;
  let adapterCloseFlight;
  let idleTimer;
  let stableTimer;
  let shutdownFlight;
  let idleErrorEpisode = false;
  let stopping = false;
  const reservations = new Set();
  const transitionAbort = new AbortController();

  function lifecycle(level, operation, status, code) {
    try { Promise.resolve(log(level, operation, status, code ? { code } : {})).catch(() => {}); } catch { /* observers cannot own lifecycle */ }
  }
  async function emit(kind, value, record) {
    if (record !== currentGeneration || record.instance !== adapter || stopping) return;
    try { await eventSink({ kind, generation: record.id, value }); }
    catch {
      lifecycle('error', 'codex_lifecycle_sink', 'failed', 'codex_lifecycle_sink_failed');
      throw lifecycleError('codex_lifecycle_sink_failed', { outcome: 'unknown' });
    }
  }
  function enqueueTransition(kind, operation) {
    const execute = async () => {
      transitionKind = kind;
      try { return await operation(); }
      finally { if (transitionKind === kind) transitionKind = 'none'; }
    };
    const run = transitionTail.then(execute, execute);
    transitionTail = run.catch(() => {});
    return run;
  }
  function clearIdleTimer() { if (idleTimer) clearTimer(idleTimer); idleTimer = undefined; }
  function clearStableTimer() { if (stableTimer) clearTimer(stableTimer); stableTimer = undefined; }
  function cancelIdleCheck() {
    clearIdleTimer();
    if (idleOwner && idleOwner.phase !== 'closing') {
      idleOwner.cancelled = true;
      idleOwner.controller.abort();
    }
  }
  function scheduleStableReset(record) {
    clearStableTimer();
    stableTimer = setTimer(() => {
      stableTimer = undefined;
      if (!stopping && record === currentGeneration && record.readyEver && !record.failureCounted
          && record.instance === adapter && adapter?.status().state === 'ready') failures = 0;
    }, stableResetMs);
    stableTimer?.unref?.();
  }
  function scheduleIdle(explicitDelay) {
    clearIdleTimer();
    if (stopping || state !== 'ready' || reservations.size || !adapter || idleFlight) return;
    const delay = explicitDelay ?? Math.max(1, idleMs - Math.max(0, now() - lastActivity));
    idleTimer = setTimer(() => { idleTimer = undefined; startIdleTransition(); }, delay);
    idleTimer?.unref?.();
  }
  function noteActivity() { lastActivity = now(); scheduleIdle(); }
  function reserve(label = 'native') {
    if (stopping || state === 'stopping' || state === 'stopped') throw lifecycleError('codex_lifecycle_stopping');
    const token = { label, released: false };
    reservations.add(token);
    cancelIdleCheck();
    return () => {
      if (token.released) return;
      token.released = true;
      reservations.delete(token);
      scheduleIdle();
    };
  }
  function recordFailure(record) {
    if (record !== currentGeneration || record.failureCounted) return false;
    record.failureCounted = true;
    failures++;
    return true;
  }
  async function closeAdapter(target = adapter) {
    if (!target) return;
    if (!adapterCloseFlight || adapterCloseFlight.target !== target) {
      const flight = Promise.resolve().then(() => target.close()).then(() => {
        if (adapter === target) adapter = undefined;
        if (currentGeneration?.instance === target) currentGeneration = undefined;
      });
      adapterCloseFlight = { target, flight };
    }
    const owned = adapterCloseFlight;
    try { await owned.flight; }
    finally { if (adapterCloseFlight === owned) adapterCloseFlight = undefined; }
  }
  function makeAdapter() {
    const record = { id: ++generation, instance: undefined, readyEver: false, failureCounted: false };
    const instance = adapterFactory(adapterOptions, {
      onNotification: message => {
        if (record !== currentGeneration || record.instance !== adapter || stopping) return undefined;
        noteActivity();
        return emit('notification', message, record);
      },
      onFault: event => {
        if (record !== currentGeneration || record.instance !== adapter || stopping) return undefined;
        recordFailure(record);
        cancelIdleCheck();
        clearStableTimer();
        state = 'rebuilding';
        const delivered = emit('fault', event, record);
        queueRebuild();
        return delivered;
      },
      log,
    });
    record.instance = instance;
    currentGeneration = record;
    adapter = instance;
    return record;
  }
  async function closeForReplacement() {
    if (!adapter) return;
    try { await closeAdapter(); }
    catch {
      state = 'failed';
      lifecycle('error', 'codex_rebuild', 'failed', 'codex_close_unconfirmed');
      throw lifecycleError('codex_close_unconfirmed', { outcome: 'unknown' });
    }
  }
  async function recover() {
    cancelIdleCheck();
    if (stopping) throw lifecycleError('codex_lifecycle_stopping');
    if (state === 'failed') throw lifecycleError('codex_lifecycle_failed', { outcome: 'unknown' });
    if (currentGeneration?.readyEver && !currentGeneration.failureCounted && adapter?.status().state === 'ready') {
      state = 'ready';
      return;
    }
    await closeForReplacement();
    while (!stopping) {
      if (failures >= rebuildDelaysMs.length) {
        state = 'failed';
        lifecycle('error', 'codex_rebuild', 'failed', 'codex_rebuild_exhausted');
        throw lifecycleError('codex_rebuild_exhausted', { outcome: 'unknown' });
      }
      if (failures) {
        state = 'rebuilding';
        try { await sleep(rebuildDelaysMs[Math.min(failures - 1, rebuildDelaysMs.length - 1)], transitionAbort.signal); }
        catch (reason) { if (stopping) throw lifecycleError('codex_lifecycle_stopping'); throw reason; }
      } else state = 'starting';
      if (stopping) throw lifecycleError('codex_lifecycle_stopping');
      const record = makeAdapter();
      try {
        await record.instance.start();
        if (stopping || record !== currentGeneration || record.instance !== adapter) {
          await closeAdapter(record.instance);
          throw lifecycleError('codex_lifecycle_stopping');
        }
        record.readyEver = true;
        state = 'ready';
        lastActivity = now();
        scheduleStableReset(record);
        scheduleIdle();
        lifecycle('info', 'codex_rebuild', 'succeeded');
        return;
      } catch (reason) {
        recordFailure(record);
        if (stopping) throw lifecycleError('codex_lifecycle_stopping');
        await closeForReplacement();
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
    if (stopping || state === 'failed') return wakeFlight;
    if (!wakeFlight) {
      const operation = enqueueTransition('wake', recover);
      let wrapped;
      wrapped = operation.finally(() => { if (wakeFlight === wrapped) wakeFlight = undefined; });
      wakeFlight = wrapped;
      wrapped.catch(() => {});
    }
    return wakeFlight;
  }
  async function ensureReady() {
    if (stopping || state === 'stopping' || state === 'stopped') throw lifecycleError('codex_lifecycle_stopping');
    if (state === 'failed') throw lifecycleError('codex_lifecycle_failed', { outcome: 'unknown' });
    if (currentGeneration?.readyEver && !currentGeneration.failureCounted
        && adapter?.status().state === 'ready' && state === 'ready') {
      if (idleOwner && idleOwner.phase !== 'closing') cancelIdleCheck();
      return;
    }
    if (idleOwner?.phase === 'closing' && idleFlight) {
      await idleFlight;
      return ensureReady();
    }
    await queueRebuild();
    if (state !== 'ready') throw lifecycleError('codex_lifecycle_failed', { outcome: 'unknown' });
  }
  function boundedBusyCheck(signal) {
    return new Promise((resolve, reject) => {
      let settled = false;
      const finish = (callback, value) => {
        if (settled) return;
        settled = true;
        clearTimer(timer);
        transitionAbort.signal.removeEventListener('abort', aborted);
        signal.removeEventListener('abort', cancelled);
        callback(value);
      };
      const aborted = () => finish(reject, lifecycleError('codex_lifecycle_stopping'));
      const cancelled = () => finish(reject, lifecycleError('codex_idle_check_cancelled'));
      const timer = setTimer(() => finish(reject, lifecycleError('codex_idle_check_timeout', { outcome: 'unknown' })), idleCheckTimeoutMs);
      transitionAbort.signal.addEventListener('abort', aborted, { once: true });
      signal.addEventListener('abort', cancelled, { once: true });
      Promise.resolve().then(isDurablyBusy).then(
        value => typeof value === 'boolean' ? finish(resolve, value) : finish(reject, lifecycleError('codex_activity_invalid', { outcome: 'unknown' })),
        () => finish(reject, lifecycleError('codex_activity_unavailable', { outcome: 'unknown' })),
      );
    });
  }
  function startIdleTransition() {
    if (stopping || state !== 'ready' || reservations.size || !adapter || idleFlight) return;
    const owner = { phase: 'queued', cancelled: false, controller: new AbortController(), record: currentGeneration, instance: adapter };
    idleOwner = owner;
    let retryDelay;
    let shouldRetry = false;
    const operation = enqueueTransition('idle', async () => {
      if (stopping || state !== 'ready' || reservations.size || owner.cancelled
          || owner.record !== currentGeneration || owner.instance !== adapter) return;
      const initial = owner.instance.status();
      if (initial.state !== 'ready' || initial.pendingRequests || initial.queuedNotifications) {
        shouldRetry = true; retryDelay = idleBusyRecheckMs; return;
      }
      owner.phase = 'checking';
      let busy;
      try { busy = await boundedBusyCheck(owner.controller.signal); }
      catch {
        if (stopping) return;
        if (owner.cancelled) { shouldRetry = state === 'ready'; return; }
        if (!idleErrorEpisode) lifecycle('warning', 'codex_idle_check', 'degraded', 'codex_activity_unavailable');
        idleErrorEpisode = true;
        shouldRetry = true; retryDelay = idleErrorRecheckMs; return;
      }
      idleErrorEpisode = false;
      if (stopping || owner.cancelled || reservations.size || owner.record !== currentGeneration
          || owner.instance !== adapter || state !== 'ready') {
        shouldRetry = !stopping && state === 'ready';
        return;
      }
      const current = owner.instance.status();
      if (busy || current.state !== 'ready' || current.pendingRequests || current.queuedNotifications) {
        shouldRetry = true; retryDelay = idleBusyRecheckMs; return;
      }
      owner.phase = 'closing';
      state = 'idle_closing';
      clearStableTimer();
      try {
        await closeAdapter(owner.instance);
        if (!stopping && idleOwner === owner) {
          state = 'idle';
          lifecycle('info', 'codex_idle_close', 'succeeded');
        }
      } catch {
        if (!stopping && idleOwner === owner) {
          state = 'failed';
          lifecycle('error', 'codex_idle_close', 'failed', 'codex_close_unconfirmed');
        }
        throw lifecycleError('codex_close_unconfirmed', { outcome: 'unknown' });
      }
    });
    let wrapped;
    wrapped = operation.finally(() => {
      if (idleOwner === owner) idleOwner = undefined;
      if (idleFlight === wrapped) idleFlight = undefined;
      if (shouldRetry && !stopping) scheduleIdle(retryDelay);
    });
    idleFlight = wrapped;
    wrapped.catch(() => {});
  }
  async function invoke(method, params) {
    const release = reserve(`rpc:${method}`);
    try {
      await ensureReady();
      const record = currentGeneration;
      const current = adapter;
      const value = await current[method](params);
      if (record !== currentGeneration || current !== adapter) throw lifecycleError('codex_generation_changed', { outcome: 'unknown' });
      noteActivity();
      return value;
    } finally { release(); }
  }

  return Object.freeze({
    initialize: ensureReady,
    ensureReady,
    reserve,
    noteActivity,
    status: () => ({ state,
      connected: state === 'ready' && currentGeneration?.readyEver && !currentGeneration.failureCounted
        && adapter?.status().state === 'ready',
      acceptingNew: state === 'ready', generation, reservations: reservations.size,
      retryAttempt: failures, lastActivity,
      transition: idleOwner?.phase === 'checking' ? 'idle_check' : transitionKind,
      ...(adapter ? { adapter: adapter.status() } : {}) }),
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
      cancelIdleCheck();
      if (idleOwner) idleOwner.cancelled = true;
      clearStableTimer();
      transitionAbort.abort();
      const proactiveClose = adapter ? closeAdapter(adapter) : Promise.resolve();
      shutdownFlight = (async () => {
        const results = await Promise.allSettled([proactiveClose, transitionTail]);
        if (adapter) {
          try { await closeAdapter(); } catch (reason) { results.push({ status: 'rejected', reason }); }
        }
        if (results.some(result => result.status === 'rejected')) {
          state = 'failed';
          throw lifecycleError('codex_close_unconfirmed', { outcome: 'unknown' });
        }
        state = 'stopped';
      })();
      return shutdownFlight;
    },
  });
}
