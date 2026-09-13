import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { renderExecutionCard, updateExecutionProgress } from '../src/channels/feishu/execution-card.mjs';
import { createPublicProgressProjector, publicText } from '../src/channels/feishu/public-progress.mjs';
import { markdownToFeishuPost, splitFallbackPosts } from '../src/channels/feishu/fallback-post.mjs';
import { createControlledStop } from '../src/core/controlled-stop.mjs';
import { createExecutionFeedback } from '../src/core/execution-feedback.mjs';
import { createFeishuAdapter } from '../src/channels/feishu/adapter.mjs';
import { createFeishuChatClient } from '../src/channels/feishu/chat-client.mjs';
import { createRuntime } from '../src/core/runtime.mjs';
import { feedbackOperations } from '../src/storage/feedback.mjs';
import { boundedFeishuHttp } from '../src/service.mjs';

const require = createRequire(import.meta.url);
const feishuSdk = require('@larksuiteoapi/node-sdk');

test('public progress exposes only completed assistant commentary and safe tool summaries', () => {
  let clock = 10;
  const project = createPublicProgressProjector({ now: () => ++clock });
  assert.equal(project('item/completed', { item: { id: 'reasoning', type: 'reasoning', text: 'secret thought' } }), null);
  assert.equal(project('item/completed', { item: { id: 'user', type: 'message', role: 'user', phase: 'commentary', text: 'private input' } }), null);
  assert.equal(project('item/completed', { item: { id: 'agent-user', type: 'agentMessage', role: 'user', phase: 'commentary', text: 'private input' } }), null);
  assert.equal(project('item/started', { item: { id: 'command', type: 'commandExecution', command: 'TOKEN=secret curl https://example.test',
    commandActions: [{ type: 'read', path: '/Users/person/.ssh/id_ed25519' }], cwd: '/Users/person/project' } }).title, '读取文件');
  const completed = project('item/completed', { item: { id: 'command', type: 'commandExecution', status: 'completed',
    command: 'TOKEN=secret curl https://example.test', output: 'Bearer should-never-appear', arguments: { password: 'no' } } });
  assert.equal(completed.status, 'completed');
  assert.doesNotMatch(JSON.stringify(completed), /should-never-appear|password|id_ed25519/);
  assert.equal(project('item/completed', { item: { id: 'assistant', type: 'message', role: 'assistant', phase: 'commentary',
    content: [{ type: 'output_text', text: 'Bearer abc123' }] } }).text, '[已隐藏凭据]');
  assert.equal(publicText('mysql://person:secret@localhost/db'), '[已隐藏连接信息]');
});

test('execution projection is replayable, bounded and never regresses a completed tool', () => {
  let state = { status: 'running', entries: [], jobId: 'run', stopAllowed: true, generation: 2, turnId: 'turn' };
  state = updateExecutionProgress(state, { kind: 'tool', id: 'tool', title: '读取文件', summary: 'done', status: 'completed', at: 2 });
  state = updateExecutionProgress(state, { kind: 'tool', id: 'tool', title: '读取文件', summary: 'again', status: 'running', at: 1 });
  assert.equal(state.entries[0].status, 'completed');
  for (let index = 0; index < 30; index++) state = updateExecutionProgress(state, { kind: 'commentary', id: `c${index}`, text: `${index}`, at: index + 3 });
  assert.equal(state.entries.length, 24); assert.equal(state.omitted, true);
  const card = renderExecutionCard(state);
  assert.equal(card.body.elements.at(-1).behaviors[0].value.generation, 2);
  assert(Buffer.byteLength(JSON.stringify(card)) <= 28000);
});

test('card budget never trims terminal answer, status, or a running stop button', () => {
  const entries = Array.from({ length: 24 }, (_, index) => ({ kind: 'commentary', id: `${index}`, text: '进度'.repeat(500), at: index }));
  const answer = '最终答案'.repeat(500);
  const terminal = renderExecutionCard({ status: 'completed', entries }, answer);
  assert(terminal.body.elements.some(element => element.content === answer));
  assert.match(terminal.body.elements.at(-1).content, /已完成/);
  const running = renderExecutionCard({ status: 'running', entries, jobId: 'run', turnId: 'turn', generation: 1, stopAllowed: true });
  assert.equal(running.body.elements.at(-1).tag, 'button');
  assert.throws(() => renderExecutionCard({ status: 'completed', entries: [] }, '界'.repeat(30000)), /exceeds budget/);
});

test('fallback post preserves Unicode order and keeps every encoded fragment in budget', () => {
  const source = `# 标题\n${'段落🙂 [链接](https://example.test) '.repeat(2000)}\n\`\`\`js\nconst x = 1;\n\`\`\``;
  const parts = splitFallbackPosts(source);
  assert(parts.length > 1);
  assert(parts.every(part => Buffer.byteLength(JSON.stringify(part)) <= 28000));
  const expected = markdownToFeishuPost(source).zh_cn.content.flat().map(item => item.text).join('');
  const actual = parts.flatMap(part => part.zh_cn.content).flat().map(item => item.text).join('');
  assert.equal(actual, expected);
});

test('controlled stop accepts only the original requester/card/app/scope and never repeats unknown RPC', async () => {
  const feedback = { runId: 'run', connectionId: 'connection', conversationId: 'chat', executionScope: 'scope', appId: 'app',
    requesterOpenId: 'owner', cardMessageId: 'card', generation: 3, nativeThreadId: 'thread', nativeTurnId: 'turn' };
  const registrations = [], settlements = [], calls = [];
  const store = {
    getFeedbackByRun: async () => feedback,
    registerStopIntent: async input => { registrations.push(input); return { status: 'registered' }; },
    claimStopIntents: async () => [],
    settleStopIntent: async input => settlements.push(input),
  };
  const codex = { interruptTurn: async input => { calls.push(input); throw Object.assign(new Error('lost'), { outcome: 'unknown' }); } };
  const controller = createControlledStop({ store, codex, connectionId: 'connection', appId: 'app',
    config: { routing: { privateUserIds: ['owner'], groups: [] } } });
  const action = { header: { app_id: 'app' }, operator: { open_id: 'owner' }, context: { open_chat_id: 'chat', open_message_id: 'card' },
    action: { value: { action: 'stop_execution', jobId: 'run', generation: 3, expectedTurnId: 'turn' } } };
  assert.equal((await controller.handleCardAction(action)).toast.content, '已登记停止请求');
  assert.equal(registrations[0].executionScope, 'scope');
  assert.match((await controller.handleCardAction({ ...action, operator: { open_id: 'outsider' } })).toast.content, /失效/);
  assert.match((await controller.handleCardAction({ ...action, header: { app_id: 'other' } })).toast.content, /无法识别/);
  const intent = { id: 'intent', leaseToken: 'lease', nativeThreadId: 'thread', nativeTurnId: 'turn' };
  await controller.execute(intent);
  assert.deepEqual(calls, [{ threadId: 'thread', turnId: 'turn' }]);
  assert.equal(settlements[0].status, 'unknown');
  // Expired running intents become unknown in storage and are never returned by
  // claimStopIntents, so the controller has no path that repeats this RPC.
});

function feedbackFixture() {
  let sequence = 0;
  const effects = new Map();
  const events = [];
  const row = { runId: 'run', connectionId: 'connection', conversationId: 'chat', executionScope: '', appId: 'app',
    inputMessageId: 'input', requesterOpenId: 'owner', generation: null, nativeThreadId: null, nativeTurnId: null,
    cursor: 0, version: 0, projection: { status: 'running', entries: [], jobId: 'run', omitted: false, stopAllowed: true, delivery: 'card' },
    desiredStatus: 'running', answer: null, cardMessageId: null, reactionId: null, cardTailId: null, typingTailId: null,
    projectionVersion: 0, deliveredProjectionVersion: 0, typingCompletion: 'none', workPending: true,
    delivery: 'card', completion: 'pending', jobStatus: 'running', jobPayload: { messageId: 'input' } };
  const clone = value => structuredClone(value);
  const store = {
    async ensureFeedback() { return clone(row); },
    async getFeedbackByRun() { return clone(row); },
    async bindFeedbackAttempt(input) { row.generation = input.generation; row.nativeThreadId = input.nativeThreadId; if (input.nativeTurnId) row.nativeTurnId = input.nativeTurnId; return clone(row); },
    async advanceFeedback(input) {
      assert.equal(input.expectedVersion, row.version);
      row.cursor = input.cursor; row.version++;
      if (JSON.stringify(row.projection) !== JSON.stringify(input.projection)
          || input.answer !== undefined && input.answer !== row.answer) row.projectionVersion++;
      row.projection = clone(input.projection); row.desiredStatus = input.desiredStatus ?? row.desiredStatus;
      row.answer = input.answer === undefined ? row.answer : input.answer; row.delivery = input.delivery ?? row.delivery;
      row.completion = input.completion ?? row.completion;
      row.workPending = input.workPending ?? row.workPending;
      const recorded = [];
      for (const effect of input.effects ?? []) {
        if (effect.requireUndeliveredProjection && row.projectionVersion <= row.deliveredProjectionVersion) continue;
        const id = `effect-${++sequence}`;
        const effectKey = effect.projectionBound ? `${effect.effectKey}:v${row.projectionVersion}` : effect.effectKey;
        effects.set(id, { id, kind: effect.kind, status: 'pending', effectKey, platformUuid: `00000000-0000-4000-8000-${String(sequence).padStart(12,'0')}`,
          payload: { ...clone(effect.payload), feedbackRunId: 'run', executionScope: '',
            ...(effect.lane === 'card' ? { feedbackProjectionVersion: row.projectionVersion } : {}) } });
        if (effect.lane === 'card') row.cardTailId = id; else row.typingTailId = id;
        recorded.push(clone(effects.get(id)));
        if (effect.kind === 'feedback_reaction_add') row.typingCompletion = 'pending';
      }
      return { ...clone(row), effects: recorded };
    },
    async getOutbox({ id }) { return clone(effects.get(id)); },
    async reconcileFeedback() {
      for (const [lane, id] of [['card', row.cardTailId], ['typing', row.typingTailId]]) {
        const effect = effects.get(id); if (!effect) continue;
        if (effect.status === 'sent' && effect.kind === 'feedback_create') row.cardMessageId = effect.result.message_id;
        if (effect.status === 'sent' && ['feedback_create','feedback_patch','feedback_post'].includes(effect.kind)) row.deliveredProjectionVersion = Math.max(row.deliveredProjectionVersion, effect.payload.feedbackProjectionVersion ?? 0);
        if (effect.status === 'sent' && effect.kind === 'feedback_reaction_add') { row.reactionId = effect.result.reaction_id; row.typingCompletion = 'pending'; }
        if (effect.status === 'sent' && effect.kind === 'feedback_reaction_remove') { row.reactionId = null; row.typingCompletion = 'removed'; }
        if (effect.kind.startsWith('feedback_reaction_') && ['failed','unknown'].includes(effect.status)) row.typingCompletion = effect.status;
        if (lane === 'card' && effect.payload.feedbackTerminalStatus === row.desiredStatus) row.completion = { sent: 'delivered', failed: 'failed', unknown: 'unknown' }[effect.status] ?? row.completion;
      }
      const card = effects.get(row.cardTailId), typing = effects.get(row.typingTailId);
      const terminalTail = card?.payload?.feedbackTerminalStatus === row.desiredStatus;
      let cardActionable = false;
      if (row.desiredStatus === 'running') cardActionable = !row.cardTailId ? row.workPending : card?.status !== 'unknown';
      else if (terminalTail) cardActionable = ['pending','running'].includes(card.status) || card.status === 'failed' && card.kind !== 'feedback_post';
      else if (card?.status === 'unknown') row.completion = 'unknown';
      else cardActionable = !row.cardTailId || ['sent','failed'].includes(card?.status);
      if (card?.status === 'sent' && row.projectionVersion > row.deliveredProjectionVersion) cardActionable = true;
      row.workPending = cardActionable || ['pending','running'].includes(typing?.status) || row.typingCompletion === 'pending';
      return clone(row);
    },
    async readNativeEvents({ afterSequence }) { return events.filter(event => event.sequence > afterSequence); },
    async listFeedback() { return { items: [clone(row)], nextCursor: null }; },
  };
  return { store, row, effects, events, settle(id, status, result = {}) { Object.assign(effects.get(id), { status, result }); } };
}

test('feedback uses one card from Typing through safe progress to same-card final and independent cleanup', async () => {
  const fixture = feedbackFixture();
  let clock = 100;
  const feedback = createExecutionFeedback({ store: fixture.store, connectionId: 'connection', appId: 'app', now: () => ++clock });
  const job = { id: 'run', connectionId: 'connection', conversationId: 'chat', executionScope: '', payload: { messageId: 'input' } };
  await feedback.start(job);
  const initial = [...fixture.effects.values()];
  assert.deepEqual(initial.map(effect => effect.kind), ['feedback_create', 'feedback_reaction_add']);
  fixture.settle(initial[0].id, 'sent', { message_id: 'card' }); fixture.settle(initial[1].id, 'sent', { reaction_id: 'reaction' });
  await fixture.store.reconcileFeedback({ runId: 'run' });
  await feedback.bind(job, { generation: 1, nativeThreadId: 'thread', nativeTurnId: 'turn' });
  fixture.events.push({ sequence: 1, payload: { method: 'item/completed', params: { threadId: 'thread', turnId: 'turn',
    item: { id: 'comment', type: 'message', role: 'assistant', phase: 'commentary', content: [{ type: 'output_text', text: '已找到资料' }] } } } },
  { sequence: 2, payload: { method: 'item/completed', params: { threadId: 'thread', turnId: 'turn',
    item: { id: 'tool', type: 'webSearch', status: 'completed', query: 'must stay hidden' } } } });
  await feedback.process(await fixture.store.getFeedbackByRun({ runId: 'run' }));
  const progress = [...fixture.effects.values()].at(-1);
  assert.equal(progress.kind, 'feedback_patch'); assert.equal(progress.payload.cardMessageId, 'card');
  assert.doesNotMatch(JSON.stringify(progress), /must stay hidden/);
  fixture.settle(progress.id, 'sent');
  const terminal = await feedback.prepareTerminal(job, { generation: 1, nativeThreadId: 'thread', nativeTurnId: 'turn' }, '最终答案', 'completed');
  assert.equal(terminal.pending, false);
  const finalEffects = [...fixture.effects.values()].slice(-2);
  assert.deepEqual(new Set(finalEffects.map(effect => effect.kind)), new Set(['feedback_patch', 'feedback_reaction_remove']));
  const finalCard = finalEffects.find(effect => effect.kind === 'feedback_patch');
  assert.equal(finalCard.payload.cardMessageId, 'card');
  assert.match(JSON.stringify(finalCard.payload.content), /最终答案/);
  assert.equal(terminal.predecessorId, finalCard.id);
});

test('unknown card creation records unknown completion and never creates a fallback duplicate', async () => {
  const fixture = feedbackFixture();
  const feedback = createExecutionFeedback({ store: fixture.store, connectionId: 'connection', appId: 'app' });
  const job = { id: 'run', connectionId: 'connection', conversationId: 'chat', executionScope: '', payload: {} };
  await feedback.start(job);
  const create = [...fixture.effects.values()][0];
  fixture.settle(create.id, 'unknown');
  const terminal = await feedback.prepareTerminal(job, null, '结果', 'completed');
  assert.equal(terminal.pending, false);
  assert.deepEqual([...fixture.effects.values()].map(effect => effect.kind), ['feedback_create', 'feedback_reaction_add']);
  assert.equal(fixture.row.delivery, 'card');
  assert.equal(fixture.row.desiredStatus, 'completed');
  assert.equal(fixture.row.completion, 'unknown');
});

test('explicit card failure chooses durable post fallback while preserving the complete answer', async () => {
  const fixture = feedbackFixture();
  const feedback = createExecutionFeedback({ store: fixture.store, connectionId: 'connection', appId: 'app' });
  const job = { id: 'run', connectionId: 'connection', conversationId: 'chat', executionScope: '', payload: {} };
  await feedback.start(job);
  const create = [...fixture.effects.values()][0]; fixture.settle(create.id, 'failed');
  const answer = '回答🙂'.repeat(5000);
  const terminal = await feedback.prepareTerminal(job, null, answer, 'completed');
  assert.equal(terminal.pending, false); assert.equal(fixture.row.delivery, 'fallback');
  const posts = [...fixture.effects.values()].filter(effect => effect.kind === 'feedback_post' && effect.payload.feedbackTerminalStatus === 'completed');
  assert(posts.length > 1); assert.equal(terminal.predecessorId, posts.at(-1).id);
  assert(posts.every(post => Buffer.byteLength(JSON.stringify(post.payload.content)) <= 28000));
});

test('Feishu callback awaits durable handling within its budget and card patch is one bounded SDK write', async () => {
  class Dispatcher { register(handlers) { this.handlers = handlers; return this; } }
  let release, handled = false;
  const adapter = createFeishuAdapter({ sdk: { EventDispatcher: Dispatcher }, wsClient: { start: async () => {}, close() {} },
    connectionId: 'connection', onEvent: async () => {}, onCardAction: () => new Promise(resolve => { release = () => { handled = true; resolve({ toast: { content: 'durable' } }); }; }) });
  const pending = adapter.dispatcher.handlers['card.action.trigger']({});
  await new Promise(setImmediate); assert.equal(handled, false); release();
  assert.equal((await pending).toast.content, 'durable');

  const calls = [];
  const message = new Proxy({}, { get: (_, method) => async request => { calls.push({ method, request }); return { code: 0, data: {} }; } });
  const chat = createFeishuChatClient({ client: { im: { v1: { message } } } });
  await chat.patchMessage({ cardMessageId: 'card', content: { schema: '2.0', body: { elements: [] } } });
  assert.equal(calls.length, 1); assert.equal(calls[0].method, 'patch');
  assert.equal(calls[0].request.path.message_id, 'card');
});

test('feedback SQL quotes cursor and an unbound archived attempt may roll over exactly once', async () => {
  const sql = [];
  const row = { run_id: 'run', connection_id: 'connection', conversation_id: 'chat', execution_scope: '', app_id: 'app',
    input_message_id: null, requester_open_id: null, generation: 1, native_thread_id: 'old-thread', native_turn_id: null,
    cursor: 0, version: 0, projection: '{}', projection_version: 0, delivered_projection_version: 0,
    desired_status: 'running', answer: null, card_message_id: null, reaction_id: null, card_tail_id: null, typing_tail_id: null,
    typing_completion: 'none', delivery: 'card', completion: 'pending', work_pending: 0, next_poll_at: 0 };
  const db = { async execute(statement) {
    sql.push(statement);
    if (statement.includes('FROM bridge_feedback f JOIN')) return [[row]];
    if (statement.includes('FROM bridge_attempts')) return [[{ generation: 2, native_thread_id: 'new-thread', native_turn_id: null }]];
    if (statement.includes('UPDATE bridge_feedback SET generation')) { row.generation = 2; row.native_thread_id = 'new-thread'; return [{ affectedRows: 1 }]; }
    throw new Error(`unexpected SQL: ${statement}`);
  } };
  const store = feedbackOperations({ read: fn => fn(db), write: fn => fn(db), insertOutbox: async () => {} });
  const rolled = await store.bindFeedbackAttempt({ runId: 'run', generation: 2, nativeThreadId: 'new-thread' });
  assert.equal(rolled.nativeThreadId, 'new-thread');
  assert(sql.some(statement => statement.includes('f.`cursor` AS `cursor`')));
  row.native_turn_id = 'bound-turn';
  await assert.rejects(store.bindFeedbackAttempt({ runId: 'run', generation: 3, nativeThreadId: 'other-thread' }),
    error => error.code === 'feedback_attempt_conflict');
});

test('pending card tail retains dirty progress and publishes it after the tail is sent', async () => {
  const fixture = feedbackFixture();
  const feedback = createExecutionFeedback({ store: fixture.store, connectionId: 'connection', appId: 'app', now: () => 1000 });
  const job = { id: 'run', connectionId: 'connection', conversationId: 'chat', executionScope: '', payload: { messageId: 'input' } };
  await feedback.start(job);
  await feedback.bind(job, { generation: 1, nativeThreadId: 'thread', nativeTurnId: 'turn' });
  fixture.events.push({ sequence: 1, payload: { method: 'item/completed', params: { threadId: 'thread', turnId: 'turn',
    item: { id: 'c', type: 'agentMessage', phase: 'commentary', text: '最新进度' } } } });
  await feedback.process(await fixture.store.getFeedbackByRun({ runId: 'run' }));
  assert.equal([...fixture.effects.values()].filter(effect => effect.kind === 'feedback_patch').length, 0);
  fixture.settle(fixture.row.cardTailId, 'sent', { message_id: 'card' });
  await fixture.store.reconcileFeedback({ runId: 'run' });
  await feedback.process(await fixture.store.getFeedbackByRun({ runId: 'run' }));
  const patches = [...fixture.effects.values()].filter(effect => effect.kind === 'feedback_patch');
  assert.equal(patches.length, 1); assert.match(JSON.stringify(patches[0].payload.content), /最新进度/);
});

test('duplicate and regressive native events only advance cursor before the next real projection version', async () => {
  const fixture = feedbackFixture();
  const feedback = createExecutionFeedback({ store: fixture.store, connectionId: 'connection', appId: 'app', now: () => 1000 });
  const job = { id: 'run', connectionId: 'connection', conversationId: 'chat', executionScope: '', payload: { messageId: 'input' } };
  await feedback.start(job); fixture.settle(fixture.row.cardTailId, 'sent', { message_id: 'card' });
  await fixture.store.reconcileFeedback(); await feedback.bind(job, { generation: 1, nativeThreadId: 'thread', nativeTurnId: 'turn' });
  await feedback.process(await fixture.store.getFeedbackByRun());
  fixture.settle(fixture.row.cardTailId, 'sent'); await fixture.store.reconcileFeedback();
  const commentary = (sequence, text) => ({ sequence, payload: { method: 'item/completed', params: { threadId: 'thread', turnId: 'turn',
    item: { id: 'comment', type: 'agentMessage', phase: 'commentary', text } } } });
  fixture.events.push(commentary(1, 'same'));
  await feedback.process(await fixture.store.getFeedbackByRun()); fixture.settle(fixture.row.cardTailId, 'sent');
  await fixture.store.reconcileFeedback();
  const deliveredVersion = fixture.row.deliveredProjectionVersion, before = fixture.effects.size;
  fixture.events.push(commentary(2, 'same'), { sequence: 3, payload: { method: 'item/started', params: { threadId: 'thread', turnId: 'turn',
    item: { id: 'tool', type: 'webSearch', status: 'running' } } } }, { sequence: 4, payload: { method: 'item/completed', params: {
    threadId: 'thread', turnId: 'turn', item: { id: 'tool', type: 'webSearch', status: 'completed' } } } },
  { sequence: 5, payload: { method: 'item/started', params: { threadId: 'thread', turnId: 'turn', item: { id: 'tool', type: 'webSearch', status: 'running' } } } });
  await feedback.process(await fixture.store.getFeedbackByRun());
  assert.equal(fixture.row.cursor, 5); assert.equal(fixture.effects.size, before + 1);
  fixture.settle(fixture.row.cardTailId, 'sent'); await fixture.store.reconcileFeedback();
  const afterToolVersion = fixture.row.deliveredProjectionVersion;
  fixture.events.push(commentary(6, 'real change'));
  await feedback.process(await fixture.store.getFeedbackByRun());
  const last = [...fixture.effects.values()].at(-1);
  assert.equal(last.effectKey, `progress:v${afterToolVersion + 1}`);
  assert.equal(last.payload.feedbackProjectionVersion, afterToolVersion + 1);
  assert(afterToolVersion > deliveredVersion);
});

test('a pre-start recovery scan cannot prevent the executor from starting visible feedback', async () => {
  const fixture = feedbackFixture();
  const feedback = createExecutionFeedback({ store: fixture.store, connectionId: 'connection', appId: 'app', now: () => 1000 });
  const job = { id: 'run', connectionId: 'connection', conversationId: 'chat', executionScope: '', payload: { messageId: 'input' } };
  await feedback.process(await fixture.store.getFeedbackByRun({ runId: 'run' }));
  assert.equal(fixture.row.version, 1); assert.equal(fixture.effects.size, 0);
  await feedback.start(job);
  assert.deepEqual([...fixture.effects.values()].map(effect => effect.kind), ['feedback_create','feedback_reaction_add']);
});

test('late Typing confirmation is removed even after the final card was already prepared', async () => {
  const fixture = feedbackFixture();
  const feedback = createExecutionFeedback({ store: fixture.store, connectionId: 'connection', appId: 'app' });
  const job = { id: 'run', connectionId: 'connection', conversationId: 'chat', executionScope: '', payload: { messageId: 'input' } };
  await feedback.start(job);
  const typing = fixture.row.typingTailId;
  fixture.settle(fixture.row.cardTailId, 'sent', { message_id: 'card' });
  await feedback.prepareTerminal(job, null, '最终结果');
  fixture.settle(typing, 'sent', { reaction_id: 'reaction' });
  await feedback.prepareTerminal(job, null, '最终结果');
  assert([...fixture.effects.values()].some(effect => effect.kind === 'feedback_reaction_remove'));
});

test('failed terminal post is observed once and becomes cold without an unsafe retry', async () => {
  const fixture = feedbackFixture(); fixture.row.inputMessageId = null; fixture.row.requesterOpenId = null;
  const logs = [];
  const feedback = createExecutionFeedback({ store: fixture.store, connectionId: 'connection', appId: 'app',
    log: (...entry) => logs.push(entry) });
  const job = { id: 'run', connectionId: 'connection', conversationId: 'chat', executionScope: '', payload: {} };
  await feedback.start(job); fixture.settle(fixture.row.cardTailId, 'failed');
  await feedback.prepareTerminal(job, null, 'answer');
  const post = fixture.row.cardTailId; assert.equal(fixture.effects.get(post).kind, 'feedback_post');
  fixture.settle(post, 'failed'); fixture.row.jobStatus = 'succeeded';
  const before = fixture.effects.size; await feedback.process(await fixture.store.getFeedbackByRun());
  assert.equal(fixture.row.completion, 'failed'); assert.equal(fixture.row.workPending, false);
  assert.equal(fixture.effects.size, before);
  assert.equal(logs.filter(entry => entry[3]?.code === 'feedback_terminal_delivery_failed').length, 1);
});

test('unknown progress blocks late terminal as unknown while Typing converges independently', async () => {
  for (const typing of ['none','unknown','late_sent']) {
    const fixture = feedbackFixture();
    if (typing === 'none') { fixture.row.inputMessageId = null; fixture.row.requesterOpenId = null; }
    const feedback = createExecutionFeedback({ store: fixture.store, connectionId: 'connection', appId: 'app' });
    const job = { id: 'run', connectionId: 'connection', conversationId: 'chat', executionScope: '', payload: {} };
    await feedback.start(job);
    const add = fixture.row.typingTailId;
    fixture.settle(fixture.row.cardTailId, 'sent', { message_id: 'card' });
    if (typing === 'unknown') fixture.settle(add, 'unknown');
    await fixture.store.reconcileFeedback();
    await feedback.bind(job, { generation: 1, nativeThreadId: 'thread', nativeTurnId: 'turn' });
    fixture.events.push({ sequence: 1, payload: { method: 'item/completed', params: { threadId: 'thread', turnId: 'turn',
      item: { id: 'comment', type: 'agentMessage', phase: 'commentary', text: 'progress' } } } });
    await feedback.process(await fixture.store.getFeedbackByRun()); fixture.settle(fixture.row.cardTailId, 'unknown');
    await fixture.store.reconcileFeedback();
    const result = await feedback.prepareTerminal(job, { generation: 1, nativeThreadId: 'thread', nativeTurnId: 'turn' }, 'answer');
    assert.equal(result.pending, false); assert.equal(fixture.row.completion, 'unknown');
    if (typing === 'late_sent') {
      assert.equal(fixture.row.workPending, true);
      fixture.settle(add, 'sent', { reaction_id: 'reaction' }); await feedback.process(await fixture.store.getFeedbackByRun());
      const remove = fixture.row.typingTailId; assert.equal(fixture.effects.get(remove).kind, 'feedback_reaction_remove');
      fixture.settle(remove, 'sent'); await feedback.process(await fixture.store.getFeedbackByRun());
      assert.equal(fixture.row.typingCompletion, 'removed'); assert.equal(fixture.row.workPending, false);
    } else {
      await fixture.store.reconcileFeedback(); assert.equal(fixture.row.workPending, false);
      assert.equal(fixture.row.typingCompletion, typing);
    }
  }
});

test('terminal projection waits behind pending create then uses its persisted version when sent', async () => {
  const fixture = feedbackFixture(); fixture.row.inputMessageId = null; fixture.row.requesterOpenId = null;
  const feedback = createExecutionFeedback({ store: fixture.store, connectionId: 'connection', appId: 'app' });
  const job = { id: 'run', connectionId: 'connection', conversationId: 'chat', executionScope: '', payload: {} };
  await feedback.start(job); const create = fixture.row.cardTailId;
  const first = await feedback.prepareTerminal(job, null, 'answer-one');
  assert.equal(first.pending, true);
  const second = await feedback.prepareTerminal(job, null, 'answer-two');
  assert.equal(second.pending, true); const terminalVersion = fixture.row.projectionVersion;
  fixture.settle(create, 'sent', { message_id: 'card' }); await feedback.process(await fixture.store.getFeedbackByRun());
  const terminalEffect = fixture.effects.get(fixture.row.cardTailId);
  assert.equal(terminalEffect.effectKey, `terminal:completed:card:v${terminalVersion}`);
  assert.equal(terminalEffect.payload.feedbackProjectionVersion, terminalVersion);
  assert.match(JSON.stringify(terminalEffect.payload.content), /answer-two/);
});

test('ignored media finishes through the real runtime without making feedback visible', async () => {
  const fixture = feedbackFixture(); let claimed = false, finished;
  const job = { id: 'run', leaseToken: 'lease', connectionId: 'connection', conversationId: 'chat', executionScope: '',
    payload: { messageId: 'input', event: { conversationType: 'group' } } };
  Object.assign(fixture.store, {
    claimJobs: async ({ kind }) => kind === 'agent' && !claimed ? (claimed = true, [job]) : [], claimOutbox: async () => [],
    getSteerAttempt: async () => null, getAgentAttempt: async () => null, renewJob: async () => {},
    listRetirableResources: async () => ({ items: [] }), finishJobWithOutbox: async input => { finished = input; },
  });
  const runtime = createRuntime({ config: { feishu: { connectionId: 'connection' }, codex: { steering: false }, routing: { groups: [] }, hooks: [] },
    store: fixture.store, appId: 'app', codex: { status: () => ({ state: 'ready' }) }, chat: {},
    media: { prepare: async () => ({ status: 'ignored', reason: 'group_media_ignored' }) } });
  runtime.start();
  try { for (let i = 0; i < 200 && !finished; i++) await new Promise(resolve => setTimeout(resolve, 5)); }
  finally { await runtime.stop(); }
  assert.equal(finished.result.status, 'input_ignored');
  assert.equal(fixture.effects.size, 0);
  fixture.row.jobStatus = 'succeeded'; fixture.row.jobResult = finished.result;
  const feedback = createExecutionFeedback({ store: fixture.store, connectionId: 'connection', appId: 'app', now: () => 1000 });
  await feedback.process(await fixture.store.getFeedbackByRun({ runId: 'run' }));
  assert.equal(fixture.row.workPending, false);
});

test('documented SDK rejection settles the runtime outbox failed and enables durable fallback', async () => {
  let platformStatus = 400, platformCode = 230001, sdkCalls = 0;
  const server = createServer((request, response) => {
    if (request.url.includes('/auth/')) {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ code: 0, tenant_access_token: 'offline-token', expire: 7200 }));
      return;
    }
    sdkCalls++;
    request.resume(); response.writeHead(platformStatus, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ code: platformCode, msg: 'offline rejection' }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const baseHttp = boundedFeishuHttp(feishuSdk.defaultHttpInstance);
  const http = { ...baseHttp, request: options => baseHttp.request({ ...options,
    url: options.url.replace('https://open.feishu.cn', `http://127.0.0.1:${server.address().port}`) }) };
  const originalSetInterval = globalThis.setInterval;
  let client;
  try {
    globalThis.setInterval = (...args) => { const timer = originalSetInterval(...args); timer.unref(); return timer; };
    client = new feishuSdk.Client({ appId: 'offline-feedback', appSecret: 'offline-value', httpInstance: http,
      logger: { error() {}, warn() {}, info() {}, debug() {}, trace() {} }, loggerLevel: feishuSdk.LoggerLevel.fatal });
  } finally { globalThis.setInterval = originalSetInterval; }
  const chat = createFeishuChatClient({ client });
  const fixture = feedbackFixture();
  const feedback = createExecutionFeedback({ store: fixture.store, connectionId: 'connection', appId: 'app' });
  const job = { id: 'run', connectionId: 'connection', conversationId: 'chat', executionScope: '', payload: {} };
  await feedback.start(job);
  const create = [...fixture.effects.values()][0]; let claimed = false, settled;
  Object.assign(fixture.store, {
    claimJobs: async () => [], claimOutbox: async () => !claimed ? (claimed = true, [{ ...create, leaseToken: 'lease', conversationId: 'chat' }]) : [],
    settleOutbox: async input => { settled = input; fixture.settle(input.id, input.status); }, getOutbox: async ({ id }) => structuredClone(fixture.effects.get(id)),
  });
  const runtime = createRuntime({ config: { feishu: { connectionId: 'connection' }, codex: { steering: false }, routing: { groups: [] }, hooks: [] },
    store: fixture.store, codex: { status: () => ({ state: 'ready' }) }, chat });
  try {
    runtime.start();
    try { for (let i = 0; i < 200 && !settled; i++) await new Promise(resolve => setTimeout(resolve, 5)); }
    finally { await runtime.stop(); }
    assert.equal(sdkCalls, 1); assert.equal(settled.status, 'failed');
    await feedback.prepareTerminal(job, null, '结果');
    assert([...fixture.effects.values()].some(effect => effect.kind === 'feedback_post'));
    for (const code of [230099, 999999]) {
      platformCode = code;
      let error; try { await chat.patchMessage({ cardMessageId: 'card', content: {} }); } catch (caught) { error = caught; }
      assert.equal(error.outcome, code === 230099 ? 'failed' : 'unknown');
    }
    platformStatus = 500; platformCode = 230001;
    await assert.rejects(chat.patchMessage({ cardMessageId: 'card', content: {} }), error => error.outcome === 'unknown');
  } finally { await new Promise(resolve => server.close(resolve)); }
});
