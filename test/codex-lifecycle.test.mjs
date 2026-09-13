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

async function nodeFixture(t, { stubborn = false } = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'codex-lifecycle-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const bin = join(directory, 'codex-fixture');
  const source = `#!/usr/bin/env node
import readline from 'node:readline';
${stubborn ? "process.on('SIGTERM', () => {});" : ''}
const input = readline.createInterface({ input: process.stdin });
input.on('line', line => {
  const message = JSON.parse(line);
  if (!Object.hasOwn(message, 'id')) return;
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

test('a receipt reservation racing the durable idle query waits for close then wakes one child', async () => {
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
  assert.equal(lifecycle.status().state, 'idle_closing');
  const release = lifecycle.reserve('receipt-before-claim');
  const wake = lifecycle.ensureReady();
  finishQuery(false);
  await wake;
  assert.equal(counters.closed, 1);
  assert.equal(counters.created, 2);
  assert.equal(lifecycle.status().state, 'ready');
  release();
  await lifecycle.close();
});
