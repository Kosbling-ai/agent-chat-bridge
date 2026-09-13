import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createCodexAdapter } from '../src/agents/codex/adapter.mjs';
import { createCodexLifecycle } from '../src/agents/codex/lifecycle.mjs';

const eventually = async (predicate, milliseconds = 2000) => {
  const end = Date.now() + milliseconds;
  while (Date.now() < end) {
    if (predicate()) return;
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  assert.fail('condition did not become true');
};
const deferred = () => {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
};

async function nodeFixture(t, { stubborn = false, silent = false } = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'codex-lifecycle-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const bin = join(directory, 'codex-fixture');
  const source = `#!/usr/bin/env node
import readline from 'node:readline';
${stubborn ? "process.on('SIGTERM', () => {});" : ''}
const input = readline.createInterface({ input: process.stdin });
input.on('line', line => {
  const message = JSON.parse(line);
  if (!Object.hasOwn(message, 'id') || ${silent}) return;
  const result = message.method === 'initialize' ? { capabilities: {} }
    : message.method === 'thread/read' ? { thread: { id: message.params.threadId, turns: [] } }
      : { method: message.method, child: process.pid };
  process.stdout.write(JSON.stringify({ id: message.id, result }) + '\\n');
});
`;
  await writeFile(bin, source, { mode: 0o700 });
  return { bin, directory };
}

test('real Node stdio child is single-flight, idles, wakes, and closes', async t => {
  const fixture = await nodeFixture(t);
  let spawned = 0;
  const children = new Set();
  const lifecycle = createCodexLifecycle({ bin: fixture.bin, cwd: fixture.directory, env: { PATH: process.env.PATH }, idleMs: 30,
    closeGraceMs: 30, rebuildDelaysMs: [1, 1, 1, 1, 1] }, {
    adapterFactory: (options, dependencies) => createCodexAdapter(options, { ...dependencies, spawnProcess(...args) {
      spawned++;
      const child = spawn(...args);
      children.add(child);
      child.once('close', () => children.delete(child));
      return child;
    } }),
  });
  t.after(() => lifecycle.close().catch(() => {}));
  const replies = await Promise.all(Array.from({ length: 12 }, () => lifecycle.startThread()));
  assert.equal(spawned, 1);
  assert.equal(new Set(replies.map(reply => reply.child)).size, 1);
  await eventually(() => lifecycle.status().state === 'idle');
  assert.equal(children.size, 0);
  assert.equal((await lifecycle.readThread({ threadId: 'known' })).thread.id, 'known');
  assert.equal(spawned, 2);
  await lifecycle.close();
  assert.equal(lifecycle.status().state, 'stopped');
  assert.equal(children.size, 0);
});

test('real stubborn child escalates from TERM and confirms close before idle', async t => {
  const fixture = await nodeFixture(t, { stubborn: true });
  const lifecycle = createCodexLifecycle({ bin: fixture.bin, cwd: fixture.directory, env: { PATH: process.env.PATH }, idleMs: 20,
    closeGraceMs: 20, rebuildDelaysMs: [1, 1, 1, 1, 1] });
  await lifecycle.startThread();
  await eventually(() => lifecycle.status().state === 'idle');
  await lifecycle.close();
  assert.equal(lifecycle.status().state, 'stopped');
});

function fakeFactory(plans, callbacks, counters) {
  return (_options, dependencies) => {
    const plan = plans.shift() ?? {};
    const id = ++counters.created;
    callbacks.push(dependencies);
    let state = 'idle';
    return {
      async start() { state = 'starting'; if (plan.startError) { state = 'failed'; throw plan.startError; } state = 'ready'; },
      status: () => ({ state, pendingRequests: plan.pending ?? 0, queuedNotifications: 0 }),
      async close() { counters.closed++; if (plan.closeError) throw plan.closeError; state = 'stopped'; },
      startThread: async () => ({ id }), resumeThread: async () => ({ id }), readThread: async () => ({ id }),
      startTurn: async () => ({ id }), steerTurn: async () => ({ id }), interruptTurn: async () => ({ id }),
    };
  };
}

test('generation fences late callbacks and a fault rebuild never replays an RPC', async () => {
  const callbacks = []; const counters = { created: 0, closed: 0 }; const events = [];
  const lifecycle = createCodexLifecycle({ idleMs: 10000, rebuildDelaysMs: [0, 0, 0, 0, 0] }, {
    adapterFactory: fakeFactory([{}, {}], callbacks, counters), eventSink: event => events.push(event), sleep: async () => {},
  });
  assert.deepEqual(await lifecycle.startTurn({ threadId: 't', input: [{}] }), { id: 1 });
  await callbacks[0].onFault({ code: 'broken' });
  await eventually(() => lifecycle.status().state === 'ready' && lifecycle.status().generation === 2);
  await callbacks[0].onNotification({ method: 'late' });
  await callbacks[0].onFault({ code: 'late-fault' });
  assert.equal(events.filter(event => event.kind === 'notification').length, 0);
  assert.equal(events.filter(event => event.kind === 'fault').length, 1);
  assert.equal(counters.created, 2, 'fault recovery creates one replacement and does not replay startTurn');
  await lifecycle.close();
});

test('current generation sink rejection propagates to the adapter without exposing its error', async () => {
  const callbacks = []; const counters = { created: 0, closed: 0 };
  const lifecycle = createCodexLifecycle({ idleMs: 10000, rebuildDelaysMs: [0, 0, 0, 0, 0] }, {
    adapterFactory: fakeFactory([{}], callbacks, counters),
    eventSink: async () => { throw new Error('sensitive persistence detail'); },
  });
  await lifecycle.initialize();
  await assert.rejects(callbacks[0].onNotification({ method: 'turn/completed' }), error =>
    error.code === 'codex_lifecycle_sink_failed' && !error.message.includes('sensitive'));
  await lifecycle.close();
});

test('unconfirmed old close blocks replacement and five failed starts exhaust the budget', async () => {
  {
    const callbacks = []; const counters = { created: 0, closed: 0 };
    const lifecycle = createCodexLifecycle({ idleMs: 10000, rebuildDelaysMs: [0, 0, 0, 0, 0] }, {
      adapterFactory: fakeFactory([{ closeError: new Error('unconfirmed') }, {}], callbacks, counters), sleep: async () => {},
    });
    await lifecycle.initialize();
    await callbacks[0].onFault({ code: 'broken' });
    await eventually(() => lifecycle.status().state === 'failed');
    assert.equal(counters.created, 1);
    await assert.rejects(lifecycle.ensureReady(), { code: 'codex_lifecycle_failed' });
    await lifecycle.close().catch(() => {});
  }
  {
    const callbacks = []; const counters = { created: 0, closed: 0 };
    const plans = Array.from({ length: 5 }, () => ({ startError: new Error('synthetic') }));
    const lifecycle = createCodexLifecycle({ idleMs: 10000, rebuildDelaysMs: [0, 0, 0, 0, 0] }, {
      adapterFactory: fakeFactory(plans, callbacks, counters), sleep: async () => {},
    });
    await assert.rejects(lifecycle.initialize(), { code: 'codex_rebuild_exhausted' });
    assert.equal(counters.created, 5);
    assert.equal(lifecycle.status().state, 'failed');
    await lifecycle.close();
  }
});

test('reservation and durable activity prevent idle; shutdown cancels rebuild sleep', async () => {
  const callbacks = []; const counters = { created: 0, closed: 0 }; let durableBusy = true;
  const lifecycle = createCodexLifecycle({ idleMs: 10, rebuildDelaysMs: [10000, 10000, 10000, 10000, 10000] }, {
    adapterFactory: fakeFactory([{}, { startError: new Error('fail') }], callbacks, counters),
    isDurablyBusy: async () => durableBusy,
  });
  await lifecycle.initialize();
  const release = lifecycle.reserve('prepare-media');
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.equal(lifecycle.status().state, 'ready');
  release();
  await new Promise(resolve => setTimeout(resolve, 25));
  assert.equal(lifecycle.status().state, 'ready');
  durableBusy = false;
  lifecycle.noteActivity();
  await eventually(() => lifecycle.status().state === 'idle');
  const wake = lifecycle.ensureReady();
  await eventually(() => lifecycle.status().state === 'rebuilding');
  const closing = lifecycle.close();
  await assert.rejects(wake, { code: 'codex_lifecycle_stopping' });
  await closing;
  assert.equal(lifecycle.status().state, 'stopped');
});

test('a reservation cancels an in-flight idle query without closing or replacing its ready child', async () => {
  const callbacks = []; const counters = { created: 0, closed: 0 };
  let queryEntered; const entered = new Promise(resolve => { queryEntered = resolve; });
  let finishQuery;
  const lifecycle = createCodexLifecycle({ idleMs: 10, rebuildDelaysMs: [0, 0, 0, 0, 0] }, {
    adapterFactory: fakeFactory([{}, {}], callbacks, counters),
    isDurablyBusy: () => { queryEntered(); return new Promise(resolve => { finishQuery = resolve; }); },
    sleep: async () => {},
  });
  await lifecycle.initialize();
  await entered;
  assert.equal(lifecycle.status().state, 'ready');
  assert.equal(lifecycle.status().transition, 'idle_check');
  const release = lifecycle.reserve('receipt-before-claim');
  await lifecycle.ensureReady();
  finishQuery(true);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(counters.closed, 0);
  assert.equal(counters.created, 1);
  assert.equal(lifecycle.status().state, 'ready');
  release();
  await lifecycle.close();
});

test('R1 real child stays alive when reservation cancels unresolved durable idle check', async t => {
  const fixture = await nodeFixture(t);
  const entered = deferred(); const query = deferred();
  let created = 0; let closed = 0;
  const lifecycle = createCodexLifecycle({ bin: fixture.bin, cwd: fixture.directory, env: { PATH: process.env.PATH },
    idleMs: 20, closeGraceMs: 20, idleCheckTimeoutMs: 500, rebuildDelaysMs: [0, 0, 0, 0, 0] }, {
    isDurablyBusy: () => { entered.resolve(); return query.promise; },
    adapterFactory: (options, dependencies) => createCodexAdapter(options, { ...dependencies, spawnProcess(...args) {
      created++; const child = spawn(...args); child.once('close', () => { closed++; }); return child;
    } }),
  });
  try {
    await lifecycle.initialize();
    await entered.promise;
    const release = lifecycle.reserve('known-stop-or-reconcile');
    await lifecycle.ensureReady();
    await new Promise(resolve => setTimeout(resolve, 40));
    assert.equal(created, 1);
    assert.equal(closed, 0);
    assert.equal(lifecycle.status().state, 'ready');
    release();
  } finally { query.resolve(true); await lifecycle.close(); }
});

test('new work waits once idle close owns the real child, then wakes one replacement', async t => {
  const fixture = await nodeFixture(t, { stubborn: true });
  let created = 0;
  const lifecycle = createCodexLifecycle({ bin: fixture.bin, cwd: fixture.directory, env: { PATH: process.env.PATH }, idleMs: 15,
    closeGraceMs: 80, rebuildDelaysMs: [0, 0, 0, 0, 0] }, {
    adapterFactory: (options, dependencies) => createCodexAdapter(options, { ...dependencies, spawnProcess(...args) {
      created++; return spawn(...args);
    } }),
  });
  await lifecycle.initialize();
  await eventually(() => lifecycle.status().state === 'idle_closing');
  const release = lifecycle.reserve('wake-during-confirmed-close');
  const wake = lifecycle.ensureReady();
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.equal(created, 1, 'replacement cannot spawn while old close is unconfirmed');
  await wake;
  assert.equal(created, 2);
  assert.equal(lifecycle.status().state, 'ready');
  release();
  await lifecycle.close();
});

test('R2 durable busy and errors use bounded independent recheck intervals', async t => {
  const fixture = await nodeFixture(t);
  const busyQueries = [];
  const busy = createCodexLifecycle({ bin: fixture.bin, cwd: fixture.directory, env: { PATH: process.env.PATH }, idleMs: 20,
    idleBusyRecheckMs: 40, closeGraceMs: 20, rebuildDelaysMs: [0, 0, 0, 0, 0] }, {
    isDurablyBusy: async () => { busyQueries.push(Date.now()); return true; },
  });
  await busy.initialize();
  const busyLastActivity = busy.status().lastActivity;
  await eventually(() => busyQueries.length >= 3);
  assert.ok(busyQueries.slice(1).every((time, index) => time - busyQueries[index] >= 30), JSON.stringify(busyQueries));
  assert.equal(busy.status().lastActivity, busyLastActivity, 'durable busy does not fake native activity');
  await busy.close();

  const errorQueries = []; let warnings = 0;
  const failing = createCodexLifecycle({ bin: fixture.bin, cwd: fixture.directory, env: { PATH: process.env.PATH }, idleMs: 20,
    idleErrorRecheckMs: 50, closeGraceMs: 20, rebuildDelaysMs: [0, 0, 0, 0, 0] }, {
    isDurablyBusy: async () => { errorQueries.push(Date.now()); throw new Error('fixture'); },
    log: (level, operation) => { if (level === 'warning' && operation === 'codex_idle_check') warnings++; },
  });
  await failing.initialize();
  const errorLastActivity = failing.status().lastActivity;
  await eventually(() => errorQueries.length >= 3);
  assert.ok(errorQueries.slice(1).every((time, index) => time - errorQueries[index] >= 40), JSON.stringify(errorQueries));
  assert.equal(warnings, 1, 'one degraded episode is logged across bounded retries');
  assert.equal(failing.status().lastActivity, errorLastActivity, 'durable errors do not fake native activity');
  await failing.close();
});

test('R3 close actively cancels a spawned child blocked in initialize', async t => {
  const fixture = await nodeFixture(t, { silent: true });
  let child; let firstSignalAt;
  const lifecycle = createCodexLifecycle({ bin: fixture.bin, cwd: fixture.directory, env: { PATH: process.env.PATH }, idleMs: 1000,
    rpcTimeoutMs: 800, closeGraceMs: 20, rebuildDelaysMs: [0, 0, 0, 0, 0] }, {
    adapterFactory: (options, dependencies) => createCodexAdapter(options, { ...dependencies, spawnProcess(...args) {
      child = spawn(...args);
      const kill = child.kill.bind(child);
      child.kill = signal => { firstSignalAt ??= Date.now(); return kill(signal); };
      return child;
    } }),
  });
  const initialization = lifecycle.initialize().catch(error => error.code);
  await eventually(() => Boolean(child));
  await new Promise(resolve => setTimeout(resolve, 50));
  const closeAt = Date.now();
  await lifecycle.close();
  assert.ok(firstSignalAt - closeAt < 150, `first signal delay: ${firstSignalAt - closeAt}ms`);
  assert.ok(Date.now() - closeAt < 250, `close duration: ${Date.now() - closeAt}ms`);
  assert.equal(await initialization, 'codex_lifecycle_stopping');
});

test('R4 each generation fault during idle check counts once and exhausts the budget', async t => {
  const fixture = await nodeFixture(t);
  let activeChild; let queryCount = 0;
  const pendingQueries = [];
  const lifecycle = createCodexLifecycle({ bin: fixture.bin, cwd: fixture.directory, env: { PATH: process.env.PATH }, idleMs: 15,
    closeGraceMs: 20, stableResetMs: 1000, rebuildDelaysMs: [0, 0, 0, 0, 0] }, {
    isDurablyBusy: () => { queryCount++; const query = deferred(); pendingQueries.push(query); return query.promise; },
    adapterFactory: (options, dependencies) => createCodexAdapter(options, { ...dependencies, spawnProcess(...args) {
      activeChild = spawn(...args); return activeChild;
    } }),
  });
  try {
    await lifecycle.initialize();
    for (let failure = 1; failure <= 5; failure++) {
      await eventually(() => queryCount === failure);
      activeChild.kill('SIGKILL');
      if (failure < 5) {
        await eventually(() => lifecycle.status().generation === failure + 1 && lifecycle.status().state === 'ready');
        assert.equal(lifecycle.status().retryAttempt, failure);
      } else await eventually(() => lifecycle.status().state === 'failed');
    }
    assert.equal(lifecycle.status().generation, 5);
    assert.equal(lifecycle.status().retryAttempt, 5);
  } finally { pendingQueries.forEach(query => query.resolve(true)); await lifecycle.close().catch(() => {}); }
});

test('stable ready window resets the generation failure budget', async t => {
  const fixture = await nodeFixture(t);
  let activeChild;
  const lifecycle = createCodexLifecycle({ bin: fixture.bin, cwd: fixture.directory, env: { PATH: process.env.PATH }, idleMs: 1000,
    closeGraceMs: 20, stableResetMs: 40, rebuildDelaysMs: [0, 0, 0, 0, 0] }, {
    adapterFactory: (options, dependencies) => createCodexAdapter(options, { ...dependencies, spawnProcess(...args) {
      activeChild = spawn(...args); return activeChild;
    } }),
  });
  try {
    await lifecycle.initialize();
    activeChild.kill('SIGKILL');
    await eventually(() => lifecycle.status().generation === 2 && lifecycle.status().state === 'ready');
    assert.equal(lifecycle.status().retryAttempt, 1);
    await eventually(() => lifecycle.status().retryAttempt === 0);
    activeChild.kill('SIGKILL');
    await eventually(() => lifecycle.status().generation === 3 && lifecycle.status().state === 'ready');
    assert.equal(lifecycle.status().retryAttempt, 1);
  } finally { await lifecycle.close(); }
});
