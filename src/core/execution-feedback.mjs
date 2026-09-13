import { renderExecutionCard, updateExecutionProgress } from '../channels/feishu/execution-card.mjs';
import { createPublicProgressProjector } from '../channels/feishu/public-progress.mjs';
import { splitFallbackPosts } from '../channels/feishu/fallback-post.mjs';

const parse = value => typeof value === 'string' ? JSON.parse(value) : value;
const terminal = status => ['completed','failed','interrupted','deferred'].includes(status);

function feedbackIdentity(job, configuredAppId) {
  const payload = parse(job.payload) ?? {};
  const event = payload.event;
  const appId = configuredAppId || event?.platform?.feishu?.appId;
  if (!appId) return null;
  return {
    runId: job.id,
    connectionId: job.connectionId,
    conversationId: job.conversationId,
    executionScope: job.executionScope ?? '',
    appId,
    ...(event?.messageId ? { inputMessageId: event.messageId } : {}),
    ...(event?.actor?.type === 'user' && event.actor.openId ? { requesterOpenId: event.actor.openId } : {}),
  };
}

function effectStatus(store, id) {
  return id ? store.getOutbox({ id }) : Promise.resolve(null);
}

/** Durable execution feedback orchestration. Native notifications only enter the ledger. */
export function createExecutionFeedback({ store, connectionId, appId = '', now = Date.now, log = () => {} }) {
  if (!store?.ensureFeedback || !connectionId) throw new Error('invalid_execution_feedback_dependencies');

  async function ensure(job) {
    const identity = feedbackIdentity(job, appId);
    if (!identity) return null;
    return store.ensureFeedback(identity);
  }

  async function start(job) {
    let row = await ensure(job);
    if (!row) return null;
    if (!row.cardTailId) {
      const content = renderExecutionCard(row.projection);
      const effects = [{ lane: 'card', kind: 'feedback_create', effectKey: 'card:create',
        payload: { kind: 'interactive', content } }];
      if (row.inputMessageId) effects.push({ lane: 'typing', kind: 'feedback_reaction_add', effectKey: 'typing:add',
        payload: { messageId: row.inputMessageId, emojiType: 'Typing' } });
      try {
        row = await store.advanceFeedback({ runId: row.runId, expectedVersion: row.version, cursor: row.cursor,
          projection: row.projection, effects, workPending: true, nextPollAt: now() });
      } catch (error) {
        if (error.code !== 'feedback_version_conflict') throw error;
        row = await store.getFeedbackByRun({ runId: row.runId });
      }
    }
    return row;
  }

  async function bind(job, attempt) {
    const row = await ensure(job);
    if (!row || !attempt?.nativeThreadId) return row;
    const bound = await store.bindFeedbackAttempt({ runId: job.id, generation: attempt.generation,
      nativeThreadId: attempt.nativeThreadId, ...(attempt.nativeTurnId ? { nativeTurnId: attempt.nativeTurnId } : {}) });
    const projection = { ...bound.projection, generation: Number(attempt.generation),
      ...(attempt.nativeTurnId ? { turnId: attempt.nativeTurnId } : {}),
      stopAllowed: Boolean(bound.requesterOpenId && attempt.nativeTurnId) };
    if (JSON.stringify(projection) === JSON.stringify(bound.projection)) return bound;
    try {
      return await store.advanceFeedback({ runId: bound.runId, expectedVersion: bound.version, cursor: bound.cursor,
        projection, nextPollAt: now() });
    } catch (error) {
      if (error.code !== 'feedback_version_conflict') throw error;
      return store.getFeedbackByRun({ runId: bound.runId });
    }
  }

  async function projectNative(row) {
    if (!row.nativeThreadId || !row.nativeTurnId || terminal(row.desiredStatus)) return row;
    let cursor = Number(row.cursor), projection = row.projection, changed = false;
    const projector = createPublicProgressProjector({ now });
    for (let page = 0; page < 10; page++) {
      const events = await store.readNativeEvents({ connectionId: row.connectionId, nativeThreadId: row.nativeThreadId,
        nativeTurnId: row.nativeTurnId, afterSequence: cursor, limit: 100 });
      for (const native of events) {
        cursor = Number(native.sequence);
        const message = parse(native.payload);
        const ids = { threadId: message?.params?.threadId ?? message?.params?.thread?.id,
          turnId: message?.params?.turnId ?? message?.params?.turn?.id };
        if (ids.threadId !== row.nativeThreadId || ids.turnId !== row.nativeTurnId) continue;
        const event = projector(message.method, message.params);
        if (event) { projection = updateExecutionProgress(projection, event); changed = true; }
      }
      if (events.length < 100) break;
    }
    const tail = await effectStatus(store, row.cardTailId);
    const effects = [];
    const nextProjectionVersion = Number(row.projectionVersion) + (changed ? 1 : 0);
    if (row.cardMessageId && tail?.status === 'sent' && nextProjectionVersion > Number(row.deliveredProjectionVersion)) {
      effects.push({ lane: 'card', kind: 'feedback_patch', effectKey: 'progress', projectionBound: true,
        requireUndeliveredProjection: true,
        payload: { cardMessageId: row.cardMessageId, content: renderExecutionCard(projection) } });
    }
    return store.advanceFeedback({ runId: row.runId, expectedVersion: row.version, cursor, projection, effects,
      nextPollAt: now() + 1000 });
  }

  async function reconcileTyping(row) {
    if (!row.typingTailId) return row;
    const effect = await effectStatus(store, row.typingTailId);
    if (!effect) return row;
    if (effect.status === 'sent' || effect.status === 'failed' || effect.status === 'unknown') {
      row = await store.reconcileFeedback({ runId: row.runId });
    }
    if (effect.kind === 'feedback_reaction_add' && effect.status === 'failed') {
      return store.advanceFeedback({ runId: row.runId, expectedVersion: row.version, cursor: row.cursor,
        projection: row.projection, effects: [{ lane: 'typing', kind: 'feedback_post', effectKey: 'typing:fallback', afterFailedTail: true,
          payload: { kind: 'text', content: { text: '收到，正在查询。' } } }], nextPollAt: now() + 1000 });
    }
    if (terminal(row.desiredStatus) && row.reactionId && effect.kind === 'feedback_reaction_add' && effect.status === 'sent') {
      return store.advanceFeedback({ runId: row.runId, expectedVersion: row.version, cursor: row.cursor,
        projection: row.projection, effects: [{ lane: 'typing', kind: 'feedback_reaction_remove', effectKey: 'typing:remove',
          payload: { messageId: row.inputMessageId, reactionId: row.reactionId } }], nextPollAt: now() + 1000 });
    }
    return row;
  }

  async function prepareTerminal(job, attempt, answer, status = 'completed') {
    if (!terminal(status) || status === 'deferred' && answer) throw new Error('invalid_feedback_terminal');
    let row = await bind(job, attempt);
    if (!row) return { enabled: false, predecessorId: null };
    row = await store.reconcileFeedback({ runId: row.runId });
    row = await reconcileTyping(row);
    const existingTail = await effectStatus(store, row.cardTailId);
    const existingTailPayload = parse(existingTail?.payload);
    if (terminal(row.desiredStatus) && existingTailPayload?.feedbackTerminalStatus === row.desiredStatus
        && (existingTail.status !== 'failed' || existingTail.kind === 'feedback_post')) {
      return { enabled: true, predecessorId: row.cardTailId, pending: false };
    }
    const projection = { ...row.projection, status, delivery: row.delivery,
      entries: (row.projection.entries ?? []).map(entry => entry.kind === 'tool' && entry.status === 'running'
        ? { ...entry, status: status === 'completed' ? 'completed' : 'interrupted' } : entry) };
    const cardTail = existingTail;
    const typingTail = await effectStatus(store, row.typingTailId);
    const effects = [];
    if (row.reactionId && typingTail?.kind === 'feedback_reaction_add' && typingTail.status === 'sent') {
      effects.push({ lane: 'typing', kind: 'feedback_reaction_remove', effectKey: 'typing:remove',
        payload: { messageId: row.inputMessageId, reactionId: row.reactionId } });
    }
    let delivery = row.delivery;
    if (row.cardMessageId && cardTail?.status === 'sent') {
      try {
        effects.push({ lane: 'card', kind: 'feedback_patch', effectKey: `terminal:${status}:card`, projectionBound: true,
          payload: { cardMessageId: row.cardMessageId, content: renderExecutionCard(projection, answer), feedbackTerminalStatus: status } });
      } catch (error) {
        if (error.message !== 'card final answer exceeds budget') throw error;
        delivery = 'fallback'; projection.delivery = 'fallback';
        effects.push({ lane: 'card', kind: 'feedback_patch', effectKey: `terminal:${status}:fallback-card`, projectionBound: true,
          payload: { cardMessageId: row.cardMessageId, content: renderExecutionCard(projection), feedbackTerminalStatus: status } });
        for (const [index, content] of splitFallbackPosts(answer).entries()) effects.push({ lane: 'card', kind: 'feedback_post',
          effectKey: `terminal:${status}:post:${index}`, projectionBound: true, fromLaneBase: index === 0,
          payload: { kind: 'post', content, feedbackTerminalStatus: status } });
      }
    } else if (cardTail?.status === 'failed') {
      delivery = 'fallback'; projection.delivery = 'fallback';
      for (const [index, content] of splitFallbackPosts(answer).entries()) effects.push({ lane: 'card', kind: 'feedback_post',
        effectKey: `terminal:${status}:post:${index}`, projectionBound: true, afterFailedTail: index === 0,
        payload: { kind: 'post', content, feedbackTerminalStatus: status } });
    } else if (!row.cardTailId) {
      try {
        effects.push({ lane: 'card', kind: 'feedback_create', effectKey: `terminal:${status}:create`, projectionBound: true,
          payload: { kind: 'interactive', content: renderExecutionCard(projection, answer), feedbackTerminalStatus: status } });
      } catch (error) {
        if (error.message !== 'card final answer exceeds budget') throw error;
        delivery = 'fallback'; projection.delivery = 'fallback';
        for (const [index, content] of splitFallbackPosts(answer).entries()) effects.push({ lane: 'card', kind: 'feedback_post',
          effectKey: `terminal:${status}:post:${index}`, projectionBound: true,
          payload: { kind: 'post', content, feedbackTerminalStatus: status } });
      }
    }
    if (!effects.some(effect => effect.lane === 'card')) {
      const blockedUnknown = existingTail?.status === 'unknown';
      if (blockedUnknown) log('error', 'execution_feedback', 'unknown', { code: 'feedback_terminal_delivery_unknown' });
      await store.advanceFeedback({ runId: row.runId, expectedVersion: row.version, cursor: row.cursor, projection,
        desiredStatus: status, answer, delivery, completion: blockedUnknown ? 'unknown' : row.completion,
        effects, nextPollAt: now() + 100 });
      return { enabled: true, predecessorId: null, pending: !blockedUnknown };
    }
    const updated = await store.advanceFeedback({ runId: row.runId, expectedVersion: row.version, cursor: row.cursor,
      projection, desiredStatus: status, answer, delivery, effects, nextPollAt: now() + 1000 });
    return { enabled: true, predecessorId: updated.cardTailId, pending: false };
  }

  async function process(row) {
    try {
      const scheduledEpisode = row.workPending === true;
      row = await store.reconcileFeedback({ runId: row.runId });
      if (!row.cardTailId && row.desiredStatus === 'running') {
        await store.advanceFeedback({ runId: row.runId, expectedVersion: row.version, cursor: row.cursor,
          projection: row.projection, workPending: row.jobStatus !== 'succeeded' || row.jobResult?.status !== 'input_ignored',
          nextPollAt: now() + 1000 });
        return;
      }
      row = await reconcileTyping(row);
      row = await projectNative(row);
      const cardTail = await effectStatus(store, row.cardTailId);
      const cardTailPayload = parse(cardTail?.payload);
      const exhaustedTerminalPost = terminal(row.desiredStatus) && row.completion === 'failed'
        && cardTail?.kind === 'feedback_post' && cardTailPayload?.feedbackTerminalStatus === row.desiredStatus;
      const unknownTerminalTail = terminal(row.desiredStatus) && row.completion === 'unknown'
        && cardTail?.status === 'unknown' && cardTailPayload?.feedbackTerminalStatus === row.desiredStatus;
      if (exhaustedTerminalPost && scheduledEpisode) {
        log('error', 'execution_feedback', 'failed', { code: 'feedback_terminal_delivery_failed' });
      }
      if (unknownTerminalTail && scheduledEpisode) {
        log('error', 'execution_feedback', 'unknown', { code: 'feedback_terminal_delivery_unknown' });
      }
      if (row.jobStatus === 'failed' && !terminal(row.desiredStatus)) {
        const status = row.nativeTurnId && row.jobErrorCode === 'agent_turn_failed' ? 'failed' : 'failed';
        await prepareTerminal({ id: row.runId, connectionId: row.connectionId, conversationId: row.conversationId,
          executionScope: row.executionScope, payload: row.jobPayload }, row.nativeThreadId ? { generation: row.generation,
          nativeThreadId: row.nativeThreadId, nativeTurnId: row.nativeTurnId } : null, '本次执行失败，请稍后重试。', status);
      } else if (row.jobStatus === 'succeeded' && row.jobResult?.deferred === true && !terminal(row.desiredStatus)) {
        await prepareTerminal({ id: row.runId, connectionId: row.connectionId, conversationId: row.conversationId,
          executionScope: row.executionScope, payload: row.jobPayload }, null, '', 'deferred');
      } else if (!exhaustedTerminalPost && terminal(row.desiredStatus) && ['pending','failed'].includes(row.completion)) {
        await prepareTerminal({ id: row.runId, connectionId: row.connectionId, conversationId: row.conversationId,
          executionScope: row.executionScope, payload: row.jobPayload }, row.nativeThreadId ? { generation: row.generation,
          nativeThreadId: row.nativeThreadId, nativeTurnId: row.nativeTurnId } : null, row.answer ?? '', row.desiredStatus);
      }
    } catch (error) {
      if (error.code === 'feedback_version_conflict') return;
      log('warning', 'execution_feedback', 'pending', { code: 'feedback_projection_pending' });
    }
  }

  async function poll() {
    let cursor;
    for (let page = 0; page < 10; page++) {
      const result = await store.listFeedback({ connectionId, afterRunId: cursor?.runId,
        afterNextPollAt: cursor?.nextPollAt, limit: 25, actionable: true });
      for (const row of result.items) await process(row);
      if (!result.nextCursor) break;
      cursor = result.nextCursor;
    }
  }

  return { ensure, start, bind, prepareTerminal, poll, process };
}
