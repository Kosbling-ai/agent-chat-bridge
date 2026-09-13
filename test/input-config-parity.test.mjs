import test from 'node:test';
import assert from 'node:assert/strict';
import { validateConfig } from '../src/config.mjs';
import { normalizeFeishuEvent, feishuEventIdentity, RECEIVE, RECALL } from '../src/channels/feishu/normalize.mjs';
import { createRuntime } from '../src/core/runtime.mjs';

const NOW = 1_700_000_000_000;
const rawEvent = ({ messageId = 'trigger', chatId = 'group', chatType = 'group', createTime = String(NOW),
  text = '@_user_1 please keep @_user_10 and @Bot', mentions = [
    { key: '@_user_1', name: 'Bot', id: { open_id: 'bot' } },
    { key: '@_user_10', name: 'Bot', id: { open_id: 'other' } },
  ] } = {}) => ({
  event_id: `event-${messageId}`, create_time: createTime,
  sender: { sender_type: 'user', sender_id: { open_id: 'human' }, sender_name: { name: ' Alice ', display_name: 'Ignored' } },
  message: { message_id: messageId, chat_id: chatId, chat_type: chatType, message_type: 'text', create_time: createTime,
    content: JSON.stringify({ text }), mentions },
});

const baseConfig = () => ({
  feishu: { connectionId: 'fixture', botOpenId: 'bot', maxEventAgeMs: 10 * 60 * 1000 },
  codex: { steering: false, reasoningEffort: 'xhigh' },
  routing: { version: '1', privateUserIds: ['human'], groups: [{ conversationId: 'group', trigger: 'mention', passiveContext: true }] },
  hooks: [],
});

async function eventually(read, predicate) {
  const deadline = Date.now() + 2000;
  while (Date.now() < deadline) {
    const value = read();
    if (predicate(value)) return value;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  throw new Error('fixture_timeout');
}

test('normalize preserves display name priority and canonical millisecond event time', () => {
  const normalized = normalizeFeishuEvent(RECEIVE, rawEvent({ createTime: '1700000000' }), { connectionId: 'fixture', botOpenId: 'bot', receivedAt: NOW + 1 });
  assert.equal(normalized.actor.name, 'Alice');
  assert.equal(normalized.occurredAt, NOW);
  assert.equal(normalized.occurredAtSource, 'platform');
  assert.equal(normalized.message.mentions[0].name, 'Bot', 'mention display name must not be overwritten by empty actor metadata');
  const fallback = normalizeFeishuEvent(RECEIVE, rawEvent({ createTime: 'invalid' }), { connectionId: 'fixture', receivedAt: 1234 });
  assert.equal(fallback.occurredAt, 1234);
  assert.equal(fallback.occurredAtSource, 'received_at');
  for (const [sender, expected] of [
    [{ sender_name: { display_name: 'Display' } }, 'Display'], [{ sender_name: { zh_cn: '中文名' } }, '中文名'],
    [{ sender_name: { en_us: 'English' } }, 'English'], [{ name: 'Name' }, 'Name'], [{ display_name: 'Last' }, 'Last'],
  ]) {
    const value = normalizeFeishuEvent(RECEIVE, { ...rawEvent(), sender: { sender_type: 'user', sender_id: { open_id: 'human' }, ...sender } }, { connectionId: 'fixture' });
    assert.equal(value.actor.name, expected);
  }
});

test('local receipt-time fallback never destabilizes receive or recall semantic identity', () => {
  const cases = [];
  const missing = rawEvent(); delete missing.create_time; delete missing.message.create_time;
  cases.push([RECEIVE, missing], [RECALL, missing], [RECEIVE, rawEvent({ createTime: 'invalid' })], [RECALL, rawEvent({ createTime: '0' })]);
  for (const [type, raw] of cases) {
    const first = normalizeFeishuEvent(type, raw, { connectionId: 'fixture', receivedAt: NOW });
    const retry = normalizeFeishuEvent(type, raw, { connectionId: 'fixture', receivedAt: NOW + 1000 });
    assert.equal(first.eventKey, retry.eventKey);
    assert.notEqual(first.occurredAt, retry.occurredAt);
    assert.deepEqual(feishuEventIdentity(first), feishuEventIdentity(retry));
  }
  const platform = normalizeFeishuEvent(RECEIVE, rawEvent({ createTime: String(NOW) }), { connectionId: 'fixture', receivedAt: NOW + 5000 });
  const changed = normalizeFeishuEvent(RECEIVE, rawEvent({ createTime: String(NOW + 1) }), { connectionId: 'fixture', receivedAt: NOW + 5000 });
  assert.notDeepEqual(feishuEventIdentity(platform), feishuEventIdentity(changed), 'real platform occurrence changes remain semantic');
});

test('validated Codex controls normalize effort while preserving omitted network and RPC defaults', () => {
  const raw = {
    schemaVersion: 1,
    storage: Object.fromEntries(['host', 'port', 'user', 'password', 'database'].map(key => [`${key}Env`, `TEST_${key.toUpperCase()}`])),
    codex: { bin: './codex', cwd: './workspace', envNames: [], reasoningEffort: ' XHIGH ', networkAccess: false, rpcTimeoutMs: 120000 },
    feishu: { connectionId: 'fixture', appIdEnv: 'TEST_APP', appSecretEnv: 'TEST_SECRET', botOpenId: 'bot' },
    routing: { version: '1', privateUserIds: [], groups: [] },
    auth: { clients: [{ id: 'client', tokenEnv: 'TEST_TOKEN', conversationIds: [], admin: false }] }, hooks: [],
  };
  const configured = validateConfig(raw);
  assert.equal(configured.codex.reasoningEffort, 'xhigh');
  assert.equal(configured.codex.networkAccess, false);
  assert.equal(configured.codex.rpcTimeoutMs, 120000);
  assert.equal(configured.feishu.maxEventAgeMs, 600000);
  const omitted = validateConfig({ ...raw, codex: { ...raw.codex, reasoningEffort: ' ', networkAccess: undefined, rpcTimeoutMs: undefined } });
  assert.equal(Object.hasOwn(omitted.codex, 'reasoningEffort'), false);
  assert.equal(Object.hasOwn(omitted.codex, 'networkAccess'), false);
  assert.equal(Object.hasOwn(omitted.codex, 'rpcTimeoutMs'), false);
  for (const reasoningEffort of ['invalid', 1, null]) assert.throws(() => validateConfig({ ...raw, codex: { ...raw.codex, reasoningEffort } }), { code: 'invalid_reasoning_effort' });
  for (const networkAccess of ['true', 1]) assert.throws(() => validateConfig({ ...raw, codex: { ...raw.codex, networkAccess } }), { code: 'invalid_network_access' });
  for (const rpcTimeoutMs of [0, 300001, 1.5]) assert.throws(() => validateConfig({ ...raw, codex: { ...raw.codex, rpcTimeoutMs } }), { code: 'invalid_rpc_timeout' });
  for (const maxEventAgeMs of [-1, 0, 8 * 24 * 60 * 60 * 1000]) assert.equal(validateConfig({ ...raw, feishu: { ...raw.feishu, maxEventAgeMs } }).feishu.maxEventAgeMs, maxEventAgeMs);
  for (const maxEventAgeMs of [Number.MAX_SAFE_INTEGER + 1, 1.5, '600000']) assert.throws(() => validateConfig({ ...raw, feishu: { ...raw.feishu, maxEventAgeMs } }), { code: 'invalid_event_age' });
});

test('normalized group input runs through the queue into bounded context prompt and Codex effort', async () => {
  const config = baseConfig();
  const input = normalizeFeishuEvent(RECEIVE, rawEvent(), { connectionId: 'fixture', botOpenId: 'bot', receivedAt: NOW });
  const context = [
    { sequence: 7, payload: normalizeFeishuEvent(RECEIVE, rawEvent({ messageId: 'context-a', text: 'earlier', mentions: [] }), { connectionId: 'fixture', receivedAt: NOW }) },
    { sequence: 8, payload: normalizeFeishuEvent(RECEIVE, { ...rawEvent({ messageId: 'context-empty', mentions: [] }), message: { ...rawEvent({ messageId: 'context-empty', mentions: [] }).message, content: '{"text":""}' } }, { connectionId: 'fixture', receivedAt: NOW }) },
    { sequence: 9, payload: normalizeFeishuEvent(RECEIVE, rawEvent({ messageId: 'context-b', text: 'later', mentions: [] }), { connectionId: 'fixture', receivedAt: NOW }) },
  ];
  const queued = [], finished = [], contextQueries = [];
  let consumed, threadCount = 0;
  const nativeRows = [];
  const store = {
    async acceptInbound(value) { queued.push({ id: 'job', leaseToken: 'lease', conversationId: value.conversationId, payload: value.agentJob.payload }); return { agentJobId: 'job' }; },
    async claimJobs({ kind }) { return kind === 'agent' && queued.length ? [queued.shift()] : []; },
    async claimOutbox() { return []; }, async getSteerAttempt() { return null; },
    async beginAgentAttempt() { return { generation: 1, recoveryRequired: false }; }, async bindAgentAttempt() {},
    async readPassiveContext(value) { contextQueries.push(value); return context; },
    async consumePassiveContext(value) { consumed = value; },
    async readNativeEvents({ afterSequence }) { return nativeRows.filter(row => row.sequence > afterSequence); },
    async appendRunEvent() {}, async finishJobWithOutbox(value) { finished.push(value); },
  };
  const turns = [];
  const codex = {
    status: () => ({ state: 'ready' }), async startThread() { return { thread: { id: `thread-${++threadCount}` } }; },
    async startTurn(value) {
      turns.push(value);
      const id = `turn-${turns.length}`;
      nativeRows.push({ sequence: turns.length, payload: { method: 'turn/completed', params: { threadId: value.threadId, turn: { id, status: 'completed', items: [{ type: 'agentMessage', phase: 'final_answer', text: 'done' }] } } } });
      return { turn: { id, status: 'inProgress' } };
    },
  };
  const runtime = createRuntime({ config, store, codex, chat: {}, now: () => NOW });
  await runtime.ingest(input);
  queued.push({ id: 'system', leaseToken: 'lease-system', conversationId: 'group', executionScope: 'system-scope', payload: { text: 'scheduled task' } });
  runtime.start();
  try { await eventually(() => finished.length, value => value === 2); } finally { await runtime.stop(); }
  assert.equal(turns[0].effort, 'xhigh'); assert.equal(turns[1].effort, 'xhigh');
  const prompt = turns.find(turn => turn.input[0].text.includes('chat_id：group')).input[0].text;
  assert.match(prompt, /chat_id：group/);
  assert.match(prompt, /提到你的消息 来自 Alice（open_id=human）/);
  assert.match(prompt, /群消息 来自 Alice（open_id=human）\】\nearlier/);
  assert.equal(/@_user_1(?![A-Za-z0-9_])/.test(prompt), false);
  assert.equal(prompt.includes('@_user_10'), true);
  assert.equal(prompt.includes('@Bot'), true, 'same display-name text is not an identity signal');
  assert.equal(contextQueries.length, 1, 'system execution scope must not read human passive context');
  assert.deepEqual(contextQueries[0], { connectionId: 'fixture', conversationId: 'group', fromOccurredAt: NOW - 2 * 60 * 60 * 1000,
    throughOccurredAt: NOW, excludeMessageId: 'trigger', limit: 10 });
  assert.deepEqual(consumed, { connectionId: 'fixture', conversationId: 'group', runId: 'job', sequences: [7, 9] });
});

test('stale admission preserves hooks, private catchup exception and canonical first receipt', async () => {
  const records = [], logs = [], canonical = new Set(); let jobs = 0;
  const config = { ...baseConfig(), hooks: [{ id: 'business', conversationIds: ['private', 'group'] }] };
  const store = { async acceptInbound(value) {
    records.push(value);
    const key = `${value.connectionId}:${value.conversationId}:${value.messageId}`;
    const duplicateCanonical = canonical.has(key); canonical.add(key);
    if (!duplicateCanonical && value.agentJob) jobs++;
    return { duplicateCanonical, hookJobIds: value.hooks.map(item => item.hookId), ...(duplicateCanonical || !value.agentJob ? {} : { agentJobId: `job-${jobs}` }) };
  } };
  const runtime = createRuntime({ config, store, codex: {}, chat: {}, now: () => NOW, log: (...args) => logs.push(args) });
  const old = NOW - 600001;
  const privateLive = normalizeFeishuEvent(RECEIVE, rawEvent({ messageId: 'same', chatId: 'private', chatType: 'p2p', createTime: String(old), mentions: [] }), { connectionId: 'fixture', receivedAt: NOW });
  const first = await runtime.ingest(privateLive);
  assert.equal(first.agentJobId, undefined); assert.equal(records.at(-1).passiveContext, false); assert.deepEqual(first.hookJobIds, ['business']);
  const replay = await runtime.ingest({ ...privateLive, source: 'history_catchup', eventKey: 'history-same' });
  assert.equal(replay.duplicateCanonical, true); assert.equal(jobs, 0, 'history replay cannot overturn the stale live canonical receipt');
  const historyFirst = { ...privateLive, source: 'history_catchup', messageId: 'history-first', eventKey: 'history-first' };
  assert.ok((await runtime.ingest(historyFirst)).agentJobId);
  const jobsAfterHistory = jobs;
  assert.equal((await runtime.ingest({ ...historyFirst, source: 'live', eventKey: 'live-second' })).duplicateCanonical, true);
  assert.equal(jobs, jobsAfterHistory, 'late live duplicate cannot create a second execution after history admission');
  const boundary = await runtime.ingest({ ...privateLive, messageId: 'boundary', eventKey: 'boundary', occurredAt: NOW - 600000 });
  assert.ok(boundary.agentJobId, 'exactly ten minutes is admitted');
  const groupHistory = normalizeFeishuEvent(RECEIVE, rawEvent({ messageId: 'old-group', createTime: String(old) }), { connectionId: 'fixture', botOpenId: 'bot', receivedAt: NOW });
  await runtime.ingest({ ...groupHistory, source: 'history_catchup' });
  assert.equal(records.at(-1).agentJob, undefined, 'group history has no stale exception');
  assert.equal(records.at(-1).passiveContext, false);
  assert.ok(logs.some(row => row[3]?.code === 'stale_codex_event'));
  assert.equal(JSON.stringify(logs).includes(privateLive.message.content), false);
});
