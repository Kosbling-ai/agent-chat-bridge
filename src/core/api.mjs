import { createHash, timingSafeEqual } from 'node:crypto';

export class ApiError extends Error {
  constructor(code, status = 400) { super(code); this.code = code; this.status = status; }
}
export function fields(value, allowed, required = []) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(key => !allowed.includes(key))
      || required.some(key => typeof value[key] !== 'string' || !value[key] || value[key].length > 2048)) throw new ApiError('invalid_payload');
  return value;
}
const digest = value => createHash('sha256').update(value).digest();
export function deriveExecutionScope(callerId, namespace) {
  identifier(callerId, 128);
  if (namespace === undefined) return '';
  if (typeof namespace !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/.test(namespace)) throw new ApiError('invalid_execution_namespace');
  return `system:${createHash('sha256').update(`${callerId}\0${namespace}`).digest('hex')}`;
}
function identifier(value, max = 512) {
  if (typeof value !== 'string' || !value.trim() || value.length > max) throw new ApiError('invalid_identifier');
  return value;
}
export function createApi({ config, store, chat, tokens }) {
  const connectionId = config.feishu.connectionId;
  const clients = config.auth.clients.map(client => {
    const token = tokens[client.id];
    if (typeof token !== 'string' || token.length < 24) throw new ApiError('invalid_auth_environment');
    return { ...client, digest: digest(token) };
  });
  if (new Set(Object.values(tokens)).size !== clients.length) throw new ApiError('duplicate_auth_tokens');
  function authenticate(header) {
    if (typeof header !== 'string' || !header.startsWith('Bearer ') || header.length > 8192) throw new ApiError('unauthorized', 401);
    const candidate = digest(header.slice(7));
    const client = clients.find(item => timingSafeEqual(candidate, item.digest));
    if (!client) throw new ApiError('unauthorized', 401);
    return client;
  }
  function authorize(client, conversationId) {
    identifier(conversationId, 255);
    if (!client.conversationIds.includes(conversationId)) throw new ApiError('forbidden', 403);
  }
  async function ownedMessage(client, messageId) {
    identifier(messageId);
    const result = await chat.getMessage({ messageId });
    const message = result.items?.find(item => item.message_id === messageId);
    if (!message?.chat_id) throw new ApiError('message_not_found', 404);
    authorize(client, message.chat_id);
    return { result, message };
  }
  async function body(request, maxBytes = 65536) {
    const chunks = []; let size = 0;
    for await (const chunk of request) { size += chunk.length; if (size > maxBytes) throw new ApiError('payload_too_large', 413); chunks.push(chunk); }
    try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { throw new ApiError('invalid_json'); }
  }
  function pagination(url) {
    const afterSequence = url.searchParams.get('after') ?? '0';
    const limit = Number(url.searchParams.get('limit') ?? 50);
    if (!/^\d{1,20}$/.test(afterSequence) || !Number.isInteger(limit) || limit < 1 || limit > 100) throw new ApiError('invalid_page');
    return { afterSequence, limit };
  }
  function publicJob(row) {
    return { id: row.id, conversationId: row.conversationId, status: row.status, result: row.result, errorCode: row.errorCode ?? null, createdAt: row.createdAt, updatedAt: row.updatedAt };
  }
  return async function handle(request) {
    const client = authenticate(request.headers.authorization);
    const url = new URL(request.url, 'http://bridge.local');
    const path = url.pathname;
    if (request.method === 'POST' && path === '/v1/runs') {
      const input = fields(await body(request, 512 * 1024), ['conversationId', 'idempotencyKey', 'text', 'executionNamespace'], ['conversationId', 'idempotencyKey']);
      if (typeof input.text !== 'string' || !input.text.trim()) throw new ApiError('invalid_text');
      if (Buffer.byteLength(input.text) > 64 * 1024) throw new ApiError('text_too_large', 413);
      authorize(client, input.conversationId);
      const executionScope = deriveExecutionScope(client.id, input.executionNamespace);
      const configuredGroup = config.routing.groups.some(group => group.conversationId === input.conversationId);
      const conversationType = configuredGroup ? 'group' : await store.getConversationType({ connectionId, conversationId: input.conversationId });
      if (!['p2p','group'].includes(conversationType)) throw new ApiError('conversation_type_unknown', 422);
      const idempotencyKey = identifier(`api:${client.id}:${input.idempotencyKey}`, 255);
      const result = await store.enqueueJob({ connectionId, conversationId: input.conversationId, executionScope, kind: 'agent', idempotencyKey, payload: { text: input.text, source: 'api', callerId: client.id, conversationType,
        ...(input.executionNamespace === undefined ? {} : { executionNamespace: input.executionNamespace }) } });
      return { status: 202, body: { id: result.id, duplicate: result.duplicate } };
    }
    const run = /^\/v1\/runs\/([\w-]+)(\/(?:events|attempt))?$/.exec(path);
    if (request.method === 'GET' && run) {
      const row = await store.getJob({ id: run[1] });
      if (!row || row.connectionId !== connectionId || row.kind !== 'agent') throw new ApiError('not_found', 404);
      authorize(client, row.conversationId);
      if (run[2] === '/attempt') {
        if (!client.admin) throw new ApiError('forbidden', 403);
        const [attempt, steering] = await Promise.all([store.getAgentAttempt({ id: row.id }), store.getSteerAttempt({ id: row.id })]);
        return { status: 200, body: { attempt, steering } };
      }
      return { status: 200, body: run[2] ? { events: await store.readRunEvents({ runId: row.id, ...pagination(url) }) } : publicJob(row) };
    }
    if (request.method === 'POST' && path === '/v1/recoveries') {
      if (!client.admin) throw new ApiError('forbidden', 403);
      const input = fields(await body(request), ['runId', 'idempotencyKey', 'generation', 'action', 'evidence', 'nativeThreadId', 'nativeTurnId'], ['runId', 'idempotencyKey', 'action']);
      identifier(input.runId, 36);
      if (!Number.isSafeInteger(input.generation) || input.generation < 1) throw new ApiError('invalid_generation');
      if (!['adopt_turn', 'abandon_verified', 'abandon_guidance_verified'].includes(input.action) || typeof input.evidence !== 'string' || !input.evidence.trim() || input.evidence.length > 4096) throw new ApiError('invalid_recovery');
      if (input.action === 'adopt_turn') { identifier(input.nativeThreadId, 255); identifier(input.nativeTurnId, 255); }
      else if (input.nativeThreadId !== undefined || input.nativeTurnId !== undefined) throw new ApiError('invalid_recovery');
      const job = await store.getJob({ id: input.runId });
      if (!job || job.connectionId !== connectionId || job.kind !== 'agent') throw new ApiError('not_found', 404);
      authorize(client, job.conversationId);
      const result = await store.enqueueRecovery({ runId: job.id, callerId: client.id, idempotencyKey: identifier(input.idempotencyKey, 255), expectedGeneration: input.generation, action: input.action, evidence: input.evidence,
        ...(input.action === 'adopt_turn' ? { nativeThreadId: input.nativeThreadId, nativeTurnId: input.nativeTurnId } : {}) });
      return { status: 202, body: result };
    }
    const recovery = /^\/v1\/recoveries\/([\w-]+)$/.exec(path);
    if (request.method === 'GET' && recovery) {
      if (!client.admin) throw new ApiError('forbidden', 403);
      const action = await store.getRecovery({ id: identifier(recovery[1], 36) });
      if (!action || action.connectionId !== connectionId) throw new ApiError('not_found', 404);
      authorize(client, action.conversationId);
      return { status: 200, body: action };
    }
    if (request.method === 'POST' && path === '/v1/deliveries') {
      const input = fields(await body(request, 3 * 1024 * 1024), ['conversationId', 'idempotencyKey', 'kind', 'messageId', 'content', 'messageKind', 'emojiType', 'reactionId', 'mediaType', 'base64', 'fileName'], ['conversationId', 'idempotencyKey', 'kind']);
      authorize(client, input.conversationId);
      const idempotencyKey = identifier(`api:${client.id}:${input.idempotencyKey}`, 255);
      if (!['create', 'reply', 'reaction', 'upload'].includes(input.kind)) throw new ApiError('unsupported_delivery_kind', 422);
      let effect;
      if (input.kind === 'reaction') {
        if (typeof input.messageId !== 'string' || (!input.reactionId && typeof input.emojiType !== 'string')) throw new ApiError('invalid_reaction');
        identifier(input.reactionId ?? input.emojiType);
        if (input.reactionId !== undefined && input.emojiType !== undefined) throw new ApiError('invalid_reaction');
        const { message } = await ownedMessage(client, input.messageId);
        if (message.chat_id !== input.conversationId) throw new ApiError('conversation_mismatch', 403);
        effect = { messageId: input.messageId, ...(input.reactionId ? { reactionId: input.reactionId } : { emojiType: input.emojiType }) };
      } else if (input.kind === 'upload') {
        if (!['image', 'file'].includes(input.mediaType) || typeof input.base64 !== 'string' || !/^[A-Za-z0-9+/]+={0,2}$/.test(input.base64) || input.base64.length % 4 !== 0) throw new ApiError('invalid_media');
        if (Buffer.from(input.base64, 'base64').length > 2 * 1024 * 1024) throw new ApiError('payload_too_large', 413);
        if (input.mediaType === 'file' && (typeof input.fileName !== 'string' || !input.fileName.trim() || input.fileName.length > 200 || /[\\/\x00-\x1f]/.test(input.fileName))) throw new ApiError('invalid_filename');
        effect = { mediaType: input.mediaType, base64: input.base64, ...(input.fileName ? { fileName: input.fileName } : {}) };
      } else {
      const kind = input.messageKind ?? 'text';
      if (!['text', 'post', 'interactive', 'image', 'file'].includes(kind)) throw new ApiError('invalid_message_kind');
      const content = kind === 'text' && typeof input.content === 'string' ? { text: input.content } : input.content;
      if (!content || typeof content !== 'object' || Array.isArray(content) || Buffer.byteLength(JSON.stringify(content)) > 20000) throw new ApiError('invalid_content');
      if (kind === 'text' && (typeof content.text !== 'string' || !content.text.trim())) throw new ApiError('invalid_content');
      if (kind === 'image') identifier(content.image_key);
      if (kind === 'file') identifier(content.file_key);
      if (input.kind === 'reply') {
        if (typeof input.messageId !== 'string') throw new ApiError('message_id_required');
        const { message } = await ownedMessage(client, input.messageId);
        if (message.chat_id !== input.conversationId) throw new ApiError('conversation_mismatch', 403);
      } else if (input.messageId !== undefined) throw new ApiError('invalid_payload');
      effect = { kind, content, ...(input.messageId ? { messageId: input.messageId } : {}) };
      }
      const result = await store.recordOutbox({ connectionId, conversationId: input.conversationId, idempotencyKey, kind: input.kind, payload: effect });
      return { status: 202, body: { id: result.id, duplicate: result.duplicate } };
    }
    const delivery = /^\/v1\/deliveries\/([\w-]+)$/.exec(path);
    if (request.method === 'GET' && delivery) {
      const row = await store.getOutbox({ id: delivery[1] });
      if (!row || row.connectionId !== connectionId) throw new ApiError('not_found', 404);
      authorize(client, row.conversationId);
      return { status: 200, body: { ...publicJob(row), blocked: row.blocked ?? false, predecessorStatus: row.predecessorStatus ?? null } };
    }
    if (request.method === 'POST' && path === '/v1/sessions/reset') {
      const input = fields(await body(request), ['conversationId', 'generation', 'executionNamespace'], ['conversationId']);
      authorize(client, input.conversationId);
      if (!client.admin) throw new ApiError('forbidden', 403);
      if (!Number.isInteger(input.generation) || input.generation < 1) throw new ApiError('invalid_generation');
      return { status: 200, body: await store.resetSession({ connectionId, conversationId: input.conversationId, executionScope: deriveExecutionScope(client.id,input.executionNamespace), agentId: 'codex', expectedGeneration: input.generation }) };
    }
    throw new ApiError('not_found', 404);
  };
}
