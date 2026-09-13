import { randomUUID } from 'node:crypto';
import { StoreError } from './errors.mjs';

const json = value => JSON.stringify(value);
const parse = value => typeof value === 'string' ? JSON.parse(value) : value;
const decode = row => row && Object.fromEntries(Object.entries(row).map(([key, value]) => [key.replace(/_([a-z])/g, (_, c) => c.toUpperCase()), value]));

function required(value, max = 255) {
  if (typeof value !== 'string' || !value.length || value.length > max) throw new StoreError('invalid_store_input');
  return value;
}
function optional(value, max = 255) {
  if (value == null || value === '') return null;
  return required(value, max);
}
function scope(input) {
  return [required(input.connectionId, 128), required(input.conversationId), typeof input.executionScope === 'string' && input.executionScope.length <= 128 ? input.executionScope : (() => { throw new StoreError('invalid_store_input'); })()];
}
function pageLimit(value = 25) {
  if (!Number.isInteger(value) || value < 1 || value > 100) throw new StoreError('invalid_store_limit');
  return value;
}
function generation(value) {
  if (!Number.isSafeInteger(Number(value)) || Number(value) < 1) throw new StoreError('invalid_generation');
  return Number(value);
}
function projection(value, runId) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new StoreError('invalid_feedback_projection');
  const sourceEntries = Array.isArray(value.entries) ? value.entries : [];
  if (sourceEntries.length > 24 || sourceEntries.some(entry => !entry || typeof entry !== 'object' || !['commentary', 'tool'].includes(entry.kind))) throw new StoreError('invalid_feedback_projection');
  const entries = sourceEntries.map(entry => {
    const common = { kind: entry.kind, id: required(entry.id), at: Number.isFinite(Number(entry.at)) ? Number(entry.at) : 0 };
    if (entry.kind === 'commentary') return { ...common, text: String(entry.text ?? '').slice(0, 800) };
    if (!['running','completed','failed','interrupted'].includes(entry.status)) throw new StoreError('invalid_feedback_projection');
    return { ...common, title: String(entry.title ?? '').slice(0, 100), summary: String(entry.summary ?? '').slice(0, 500), status: entry.status };
  });
  const normalized = { status: value.status ?? 'running', entries, jobId: runId, omitted: value.omitted === true,
    ...(value.turnId ? { turnId: required(value.turnId) } : {}), ...(value.generation != null ? { generation: generation(value.generation) } : {}),
    stopAllowed: value.stopAllowed === true, delivery: value.delivery === 'fallback' ? 'fallback' : 'card' };
  if (!['running', 'completed', 'failed', 'interrupted', 'retrying', 'deferred'].includes(normalized.status)
      || Buffer.byteLength(json(normalized)) > 24 * 1024) throw new StoreError('invalid_feedback_projection');
  return normalized;
}
function publicRow(row) {
  if (!row) return null;
  const result = decode(row);
  result.projection = parse(result.projection);
  result.answer = result.answer ?? null;
  result.cardMessageId = result.cardMessageId ?? null;
  result.reactionId = result.reactionId ?? null;
  result.cardTailId = result.cardTailId ?? null;
  result.typingTailId = result.typingTailId ?? null;
  result.projectionVersion = Number(result.projectionVersion ?? 0);
  result.deliveredProjectionVersion = Number(result.deliveredProjectionVersion ?? 0);
  result.typingCompletion = result.typingCompletion ?? 'none';
  result.workPending = Boolean(result.workPending);
  result.nativeThreadId = result.nativeThreadId ?? null;
  result.nativeTurnId = result.nativeTurnId ?? null;
  result.requesterOpenId = result.requesterOpenId ?? null;
  result.inputMessageId = result.inputMessageId ?? null;
  if (Object.hasOwn(result, 'jobPayload')) result.jobPayload = parse(result.jobPayload);
  if (Object.hasOwn(result, 'jobResult')) result.jobResult = parse(result.jobResult);
  return result;
}

const feedbackColumns = `f.run_id,f.connection_id,f.conversation_id,f.execution_scope,f.app_id,
  f.input_message_id,f.requester_open_id,f.generation,f.native_thread_id,f.native_turn_id,
  f.\`cursor\` AS \`cursor\`,f.version,f.projection,f.projection_version,f.delivered_projection_version,
  f.desired_status,f.answer,f.card_message_id,f.reaction_id,f.card_tail_id,f.typing_tail_id,
  f.typing_completion,f.delivery,f.completion,f.work_pending,f.next_poll_at,f.created_at,f.updated_at`;

/** Feedback storage shares the Store writer fence and the existing bridge_outbox. */
export function feedbackOperations({ read, write, now = Date.now, insertOutbox }) {
  if (typeof read !== 'function' || typeof write !== 'function' || typeof insertOutbox !== 'function') throw new Error('invalid_feedback_store_dependencies');

  async function selectFeedback(c, runId, forUpdate = false) {
    const [[row]] = await c.execute(`SELECT ${feedbackColumns},j.kind AS job_kind,j.status AS job_status,
      j.payload AS job_payload,j.result AS job_result,j.error_code AS job_error_code
      FROM bridge_feedback f JOIN bridge_jobs j ON j.id=f.run_id
      WHERE f.run_id=?${forUpdate ? ' FOR UPDATE' : ''}`, [required(runId, 36)]);
    return publicRow(row);
  }

  return {
    ensureFeedback(input) {
      return write(async c => {
        const [connectionId, conversationId, executionScope] = scope(input);
        const runId = required(input.runId, 36);
        const appId = required(input.appId, 128);
        const inputMessageId = optional(input.inputMessageId);
        const requesterOpenId = optional(input.requesterOpenId);
        const [[job]] = await c.execute(`SELECT id,kind,connection_id,conversation_id,execution_scope FROM bridge_jobs
          WHERE id=? FOR UPDATE`, [runId]);
        if (!job || job.kind !== 'agent' || job.connection_id !== connectionId || job.conversation_id !== conversationId
            || job.execution_scope !== executionScope) throw new StoreError('feedback_scope_conflict');
        const initial = projection({ status: 'running', entries: [], jobId: runId, stopAllowed: Boolean(requesterOpenId) }, runId);
        await c.execute(`INSERT INTO bridge_feedback
          (run_id,connection_id,conversation_id,execution_scope,app_id,input_message_id,requester_open_id,
           projection,next_poll_at,created_at,updated_at)
          VALUES (?,?,?,?,?,?,?,?,?,?,?) ON DUPLICATE KEY UPDATE run_id=run_id`, [runId,connectionId,conversationId,
          executionScope,appId,inputMessageId,requesterOpenId,json(initial),now(),now(),now()]);
        const row = await selectFeedback(c, runId, true);
        if (row.connectionId !== connectionId || row.conversationId !== conversationId || row.executionScope !== executionScope
            || row.appId !== appId || row.inputMessageId !== inputMessageId || row.requesterOpenId !== requesterOpenId) {
          throw new StoreError('feedback_scope_conflict');
        }
        return row;
      });
    },

    bindFeedbackAttempt(input) {
      return write(async c => {
        const runId = required(input.runId, 36);
        const expectedGeneration = generation(input.generation);
        const nativeThreadId = required(input.nativeThreadId);
        const nativeTurnId = optional(input.nativeTurnId);
        const feedback = await selectFeedback(c, runId, true);
        const [[attempt]] = await c.execute(`SELECT generation,native_thread_id,native_turn_id FROM bridge_attempts
          WHERE job_id=? FOR UPDATE`, [runId]);
        if (!feedback || !attempt || Number(attempt.generation) !== expectedGeneration
            || attempt.native_thread_id !== nativeThreadId || (nativeTurnId && attempt.native_turn_id !== nativeTurnId)
            || (feedback.nativeTurnId && (Number(feedback.generation) !== expectedGeneration
              || feedback.nativeThreadId !== nativeThreadId || feedback.nativeTurnId !== nativeTurnId))) {
          throw new StoreError('feedback_attempt_conflict');
        }
        await c.execute(`UPDATE bridge_feedback SET generation=?,native_thread_id=?,native_turn_id=COALESCE(?,native_turn_id),
          updated_at=? WHERE run_id=?`, [expectedGeneration,nativeThreadId,nativeTurnId,now(),runId]);
        return selectFeedback(c, runId);
      });
    },

    getFeedback(input) {
      return read(async c => {
        const [connectionId, conversationId, executionScope] = scope(input);
        const row = await selectFeedback(c, input.runId);
        return row && row.connectionId === connectionId && row.conversationId === conversationId && row.executionScope === executionScope ? row : null;
      });
    },

    getFeedbackByRun(input) {
      return read(c => selectFeedback(c, input.runId));
    },

    listFeedback(input) {
      return read(async c => {
        const take = pageLimit(input.limit);
        const after = input.afterRunId == null ? '' : required(input.afterRunId, 36);
        const afterPollAt = input.afterNextPollAt == null ? -1 : Number(input.afterNextPollAt);
        if (!Number.isSafeInteger(afterPollAt) || afterPollAt < -1) throw new StoreError('invalid_feedback_poll');
        const [rows] = await c.execute(`SELECT ${feedbackColumns},j.kind AS job_kind,j.status AS job_status,
          j.payload AS job_payload,j.result AS job_result,j.error_code AS job_error_code
          FROM bridge_feedback f JOIN bridge_jobs j ON j.id=f.run_id
          WHERE f.connection_id=? ${input.actionable === true
            ? 'AND f.work_pending=1 AND f.next_poll_at<=? AND (f.next_poll_at>? OR (f.next_poll_at=? AND f.run_id>?))'
            : 'AND f.run_id>?'}
          ORDER BY ${input.actionable === true ? 'f.next_poll_at,' : ''}f.run_id LIMIT ${take + 1}`,
          input.actionable === true ? [required(input.connectionId,128),now(),afterPollAt,afterPollAt,after]
            : [required(input.connectionId,128),after]);
        const items = rows.slice(0,take).map(publicRow);
        return { items, nextCursor: rows.length > take ? { runId: items.at(-1).runId, nextPollAt: Number(items.at(-1).nextPollAt) } : null };
      });
    },

    advanceFeedback(input) {
      return write(async c => {
        const runId = required(input.runId, 36);
        const row = await selectFeedback(c, runId, true);
        if (!row) throw new StoreError('feedback_not_found');
        if (Number(row.version) !== Number(input.expectedVersion)) throw new StoreError('feedback_version_conflict');
        if (!Number.isSafeInteger(Number(input.cursor)) || Number(input.cursor) < Number(row.cursor)) throw new StoreError('invalid_feedback_cursor');
        const currentProjection = projection(row.projection, runId);
        const nextProjection = projection(input.projection ?? currentProjection, runId);
        const desiredStatus = input.desiredStatus ?? row.desiredStatus;
        if (!['running','completed','failed','interrupted','retrying','deferred'].includes(desiredStatus)) throw new StoreError('invalid_feedback_status');
        const answer = input.answer === undefined ? row.answer : input.answer == null ? null : String(input.answer);
        if (answer != null && Buffer.byteLength(answer) > 1024 * 1024) throw new StoreError('feedback_answer_too_large');
        // projectionVersion is the version of the complete public card snapshot,
        // including the terminal answer that is rendered outside projection JSON.
        const snapshotChanged = json(nextProjection) !== json(currentProjection) || answer !== row.answer;
        const projectionVersion = row.projectionVersion + (snapshotChanged ? 1 : 0);
        const completion = input.completion ?? row.completion;
        if (!['pending','delivered','failed','unknown'].includes(completion)) throw new StoreError('invalid_feedback_completion');
        const delivery = input.delivery ?? row.delivery;
        if (!['card','fallback'].includes(delivery)) throw new StoreError('invalid_feedback_delivery');
        let cardTailId = row.cardTailId;
        let typingTailId = row.typingTailId;
        const laneBase = { card: cardTailId, typing: typingTailId };
        const effects = [];
        for (const effect of input.effects ?? []) {
          if (!effect || !['card','typing'].includes(effect.lane)) throw new StoreError('invalid_feedback_effect');
          const allowed = effect.lane === 'card'
            ? ['feedback_create','feedback_patch','feedback_post'] : ['feedback_reaction_add','feedback_reaction_remove','feedback_post'];
          if (!allowed.includes(effect.kind)) throw new StoreError('invalid_feedback_effect');
          const baseEffectKey = required(effect.effectKey, 150);
          if (effect.projectionBound != null && effect.projectionBound !== true) throw new StoreError('invalid_feedback_effect');
          if (effect.requireUndeliveredProjection != null && effect.requireUndeliveredProjection !== true) throw new StoreError('invalid_feedback_effect');
          if (effect.requireUndeliveredProjection === true && effect.projectionBound !== true) throw new StoreError('invalid_feedback_effect');
          // A repeated/reordered native event may produce a projector event but
          // no normalized projection change. It advances the native cursor only;
          // it must not reserve the next real projection's idempotency key.
          if (effect.requireUndeliveredProjection === true && projectionVersion <= row.deliveredProjectionVersion) continue;
          const effectKey = effect.projectionBound === true ? `${baseEffectKey}:v${projectionVersion}` : baseEffectKey;
          let predecessorId = effect.lane === 'card' ? cardTailId : typingTailId;
          if (effect.fromLaneBase === true) predecessorId = laneBase[effect.lane];
          if (effect.afterFailedTail === true) {
            const [[failed]] = await c.execute(`SELECT status,predecessor_id,payload FROM bridge_outbox
              WHERE id=? FOR UPDATE`, [required(predecessorId,36)]);
            const failedPayload = parse(failed?.payload);
            if (!failed || failed.status !== 'failed' || failedPayload?.feedbackRunId !== runId
                || failedPayload?.executionScope !== row.executionScope) throw new StoreError('invalid_feedback_effect');
            predecessorId = failed.predecessor_id;
          }
          const payload = { ...effect.payload, feedbackRunId: runId, executionScope: row.executionScope,
            ...(effect.lane === 'card' ? { feedbackProjectionVersion: projectionVersion } : {}) };
          const recorded = await insertOutbox(c, { connectionId: row.connectionId, conversationId: row.conversationId,
            executionScope: row.executionScope, jobId: null, predecessorId, idempotencyKey: `feedback:${runId}:${effectKey}`,
            kind: effect.kind, payload, ...(effect.platformUuid ? { platformUuid: effect.platformUuid } : {}) });
          effects.push({ ...recorded, lane: effect.lane, kind: effect.kind });
          if (effect.lane === 'card') cardTailId = recorded.id; else typingTailId = recorded.id;
        }
        let typingCompletion = input.typingCompletion ?? row.typingCompletion;
        if ((input.effects ?? []).some(effect => effect.kind === 'feedback_reaction_add')) typingCompletion = 'pending';
        if (!['none','pending','removed','failed','unknown'].includes(typingCompletion)) throw new StoreError('invalid_typing_completion');
        const version = Number(row.version) + 1;
        const nextPollAt = input.nextPollAt ?? now() + 1000;
        if (!Number.isSafeInteger(Number(nextPollAt)) || Number(nextPollAt) < 0) throw new StoreError('invalid_feedback_poll');
        const workPending = input.workPending == null
          ? ((input.effects ?? []).length ? true : row.workPending) : input.workPending === true;
        const [updated] = await c.execute(`UPDATE bridge_feedback SET \`cursor\`=?,version=?,projection=?,projection_version=?,desired_status=?,answer=?,
          card_tail_id=?,typing_tail_id=?,typing_completion=?,delivery=?,completion=?,work_pending=?,next_poll_at=?,updated_at=?
          WHERE run_id=? AND version=?`, [Number(input.cursor),version,json(nextProjection),projectionVersion,desiredStatus,answer,cardTailId,
          typingTailId,typingCompletion,delivery,completion,workPending ? 1 : 0,Number(nextPollAt),now(),runId,Number(input.expectedVersion)]);
        if (updated.affectedRows !== 1) throw new StoreError('feedback_version_conflict');
        return { ...(await selectFeedback(c, runId)), effects };
      });
    },

    reconcileFeedback(input) {
      return write(async c => {
        const row = await selectFeedback(c, input.runId, true);
        if (!row) throw new StoreError('feedback_not_found');
        const ids = [row.cardTailId,row.typingTailId].filter(Boolean);
        const effects = new Map();
        if (ids.length) {
          const [rows] = await c.execute(`SELECT id,kind,status,result,error_code,payload FROM bridge_outbox WHERE id IN (${ids.map(() => '?').join(',')})`, ids);
          for (const effect of rows) effects.set(effect.id, effect);
        }
        let cardMessageId = row.cardMessageId, reactionId = row.reactionId, completion = row.completion;
        let deliveredProjectionVersion = row.deliveredProjectionVersion, typingCompletion = row.typingCompletion;
        let cardPending = false, typingPending = false;
        for (const effect of effects.values()) {
          const result = parse(effect.result);
          const payload = parse(effect.payload);
          if (payload?.feedbackRunId !== row.runId || payload?.executionScope !== row.executionScope) throw new StoreError('feedback_effect_conflict');
          if (effect.status === 'sent' && effect.kind === 'feedback_create') cardMessageId = result?.message_id ?? result?.messageId ?? cardMessageId;
          if (effect.status === 'sent' && ['feedback_create','feedback_patch','feedback_post'].includes(effect.kind)) {
            deliveredProjectionVersion = Math.max(deliveredProjectionVersion, Number(payload?.feedbackProjectionVersion ?? 0));
          }
          if (effect.status === 'sent' && effect.kind === 'feedback_reaction_add') {
            reactionId = result?.reaction_id ?? result?.reactionId ?? reactionId;
            typingCompletion = reactionId ? 'pending' : 'unknown';
          }
          if (effect.status === 'sent' && effect.kind === 'feedback_reaction_remove') { reactionId = null; typingCompletion = 'removed'; }
          if (effect.kind.startsWith('feedback_reaction_') && effect.status === 'failed') typingCompletion = 'failed';
          if (effect.kind.startsWith('feedback_reaction_') && effect.status === 'unknown') typingCompletion = 'unknown';
          if (effect.id === row.cardTailId && ['pending','running'].includes(effect.status)) cardPending = true;
          if (effect.id === row.typingTailId && ['pending','running'].includes(effect.status)) typingPending = true;
          if (row.desiredStatus !== 'running' && effect.id === row.cardTailId
              && payload?.feedbackTerminalStatus === row.desiredStatus) {
            if (effect.status === 'sent') completion = 'delivered';
            else if (effect.status === 'unknown') completion = 'unknown';
            else if (effect.status === 'failed') completion = 'failed';
          }
        }
        const cardTail = effects.get(row.cardTailId);
        const cardPayload = parse(cardTail?.payload);
        const terminalTail = terminalStatus => cardPayload?.feedbackTerminalStatus === terminalStatus;
        let cardActionable = false;
        if (row.desiredStatus === 'running') {
          cardActionable = !row.cardTailId ? row.workPending
            : cardTail?.status !== 'unknown';
        } else if (terminalTail(row.desiredStatus)) {
          if (['pending','running'].includes(cardTail?.status)) cardActionable = true;
          else if (cardTail?.status === 'failed') cardActionable = cardTail.kind !== 'feedback_post';
        } else if (cardTail?.status === 'unknown') {
          completion = 'unknown';
        } else if (cardTail?.status === 'failed') {
          cardActionable = true;
        } else if (!row.cardTailId || cardTail?.status === 'sent') {
          cardActionable = true;
        }
        if (cardTail?.status === 'sent' && row.projectionVersion > deliveredProjectionVersion) cardActionable = true;
        const workPending = Boolean(cardActionable || typingPending || typingCompletion === 'pending');
        await c.execute(`UPDATE bridge_feedback SET card_message_id=?,reaction_id=?,delivered_projection_version=?,typing_completion=?,
          completion=?,work_pending=?,next_poll_at=?,updated_at=? WHERE run_id=?`,
          [cardMessageId,reactionId,deliveredProjectionVersion,typingCompletion,completion,workPending ? 1 : 0,now(),now(),row.runId]);
        return selectFeedback(c, row.runId);
      });
    },

    registerStopIntent(input) {
      return write(async c => {
        const [connectionId, conversationId, executionScope] = scope(input);
        const runId = required(input.runId,36);
        const expectedGeneration = generation(input.generation);
        const nativeThreadId = required(input.nativeThreadId);
        const nativeTurnId = required(input.nativeTurnId);
        const requesterOpenId = required(input.requesterOpenId);
        const cardMessageId = required(input.cardMessageId);
        const appId = required(input.appId,128);
        const [[row]] = await c.execute(`SELECT f.run_id,f.connection_id,f.conversation_id,f.execution_scope,f.app_id,
          f.requester_open_id,f.card_message_id,f.generation,f.native_thread_id,f.native_turn_id,
          j.status AS job_status,j.connection_id AS job_connection_id,j.conversation_id AS job_conversation_id,j.execution_scope AS job_execution_scope,
          a.generation AS attempt_generation,a.connection_id AS attempt_connection_id,a.conversation_id AS attempt_conversation_id,
          a.execution_scope AS attempt_execution_scope,a.native_thread_id AS attempt_thread_id,a.native_turn_id AS attempt_turn_id
          FROM bridge_feedback f JOIN bridge_jobs j ON j.id=f.run_id JOIN bridge_attempts a ON a.job_id=f.run_id
          WHERE f.run_id=? FOR UPDATE`, [runId]);
        const active = ['pending','running','unknown'].includes(row?.job_status);
        if (!row || row.connection_id !== connectionId || row.conversation_id !== conversationId || row.execution_scope !== executionScope
            || row.app_id !== appId || row.requester_open_id !== requesterOpenId || row.card_message_id !== cardMessageId
            || Number(row.generation) !== expectedGeneration || row.native_thread_id !== nativeThreadId || row.native_turn_id !== nativeTurnId
            || row.job_connection_id !== connectionId || row.job_conversation_id !== conversationId || row.job_execution_scope !== executionScope
            || row.attempt_connection_id !== connectionId || row.attempt_conversation_id !== conversationId || row.attempt_execution_scope !== executionScope
            || Number(row.attempt_generation) !== expectedGeneration || row.attempt_thread_id !== nativeThreadId || row.attempt_turn_id !== nativeTurnId) {
          throw new StoreError('stop_scope_conflict');
        }
        if (!active) return { status: 'ended' };
        const id = randomUUID();
        await c.execute(`INSERT INTO bridge_stop_intents
          (id,run_id,generation,native_thread_id,native_turn_id,requester_open_id,card_message_id,source,reason,status,created_at,updated_at)
          VALUES (?,?,?,?,?,?,?,?,?,?,?,?) ON DUPLICATE KEY UPDATE id=id`, [id,runId,expectedGeneration,nativeThreadId,nativeTurnId,
          requesterOpenId,cardMessageId,'user_callback','user_requested','pending',now(),now()]);
        const [[intent]] = await c.execute(`SELECT id,status,error_code FROM bridge_stop_intents
          WHERE run_id=? AND generation=? AND native_turn_id=?`, [runId,expectedGeneration,nativeTurnId]);
        return { id: intent.id, status: intent.status === 'pending' ? 'registered' : intent.status, duplicate: intent.id !== id };
      });
    },

    claimStopIntents(input) {
      return write(async c => {
        required(input.owner,128);
        const take = pageLimit(input.limit);
        if (!Number.isInteger(input.leaseMs) || input.leaseMs < 100 || input.leaseMs > 300000) throw new StoreError('invalid_lease');
        await c.execute(`UPDATE bridge_stop_intents SET status='unknown',lease_token=NULL,lease_expires_at=NULL,updated_at=?
          WHERE status='running' AND lease_expires_at<=? ORDER BY lease_expires_at,id LIMIT 100`, [now(),now()]);
        const [rows] = await c.execute(`SELECT s.id,s.run_id,s.generation,s.native_thread_id,s.native_turn_id,s.source,s.reason,
          f.connection_id,f.conversation_id,f.execution_scope,j.status AS job_status,j.connection_id AS job_connection_id,
          j.conversation_id AS job_conversation_id,j.execution_scope AS job_execution_scope,a.generation AS attempt_generation,
          a.connection_id AS attempt_connection_id,a.conversation_id AS attempt_conversation_id,a.execution_scope AS attempt_execution_scope,
          a.native_thread_id AS attempt_thread_id,a.native_turn_id AS attempt_turn_id
          FROM bridge_stop_intents s JOIN bridge_feedback f ON f.run_id=s.run_id JOIN bridge_jobs j ON j.id=s.run_id
          JOIN bridge_attempts a ON a.job_id=s.run_id WHERE s.status='pending'
          ORDER BY s.created_at,s.id LIMIT ${take} FOR UPDATE SKIP LOCKED`);
        const claimed = [];
        for (const row of rows) {
          const exact = ['user_callback','trusted_deadline'].includes(row.source)
            && ['pending','running','unknown'].includes(row.job_status) && row.connection_id === row.job_connection_id
            && row.conversation_id === row.job_conversation_id && row.execution_scope === row.job_execution_scope
            && row.connection_id === row.attempt_connection_id && row.conversation_id === row.attempt_conversation_id
            && row.execution_scope === row.attempt_execution_scope && Number(row.generation) === Number(row.attempt_generation)
            && row.native_thread_id === row.attempt_thread_id && row.native_turn_id === row.attempt_turn_id;
          if (!exact) {
            await c.execute(`UPDATE bridge_stop_intents SET status='rejected',error_code='stale_turn',updated_at=? WHERE id=?`, [now(),row.id]);
            continue;
          }
          const leaseToken = randomUUID();
          await c.execute(`UPDATE bridge_stop_intents SET status='running',lease_token=?,lease_expires_at=?,updated_at=? WHERE id=?`,
            [leaseToken,now()+input.leaseMs,now(),row.id]);
          claimed.push({ ...decode(row), status: 'running', leaseToken, leaseExpiresAt: now()+input.leaseMs });
        }
        return claimed;
      });
    },

    settleStopIntent(input) {
      return write(async c => {
        const id = required(input.id,36), leaseToken = required(input.leaseToken,36);
        if (!['requested','rejected','unknown'].includes(input.status)) throw new StoreError('invalid_stop_status');
        const [[row]] = await c.execute(`SELECT status,lease_token,lease_expires_at FROM bridge_stop_intents WHERE id=? FOR UPDATE`, [id]);
        if (!row || row.status !== 'running' || row.lease_token !== leaseToken || Number(row.lease_expires_at) <= now()) throw new StoreError('stale_lease');
        const errorCode = input.errorCode == null ? null : required(input.errorCode,64);
        await c.execute(`UPDATE bridge_stop_intents SET status=?,error_code=?,lease_token=NULL,lease_expires_at=NULL,updated_at=? WHERE id=?`,
          [input.status,errorCode,now(),id]);
        return { status: input.status };
      });
    },
  };
}
