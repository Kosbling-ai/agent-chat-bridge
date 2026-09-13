const toast = (content, type = 'info') => ({ toast: { type, content } });

function callbackValue(data) {
  const value = data?.action?.value;
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

/** Persist callback intent before acknowledging it; execute each exact turn once. */
export function createControlledStop({ store, codex, config, connectionId, appId, log = () => {} }) {
  if (!store?.registerStopIntent || !store?.claimStopIntents || !store?.settleStopIntent || !codex?.interruptTurn
      || !connectionId || !appId) throw new Error('invalid_controlled_stop_dependencies');

  function currentlyAllowed(conversationId, requesterOpenId) {
    const group = config.routing.groups.find(item => item.conversationId === conversationId);
    return group ? group.userIds === undefined || group.userIds.includes(requesterOpenId)
      : config.routing.privateUserIds.includes(requesterOpenId);
  }

  async function handleCardAction(data) {
    const value = callbackValue(data);
    if (value.action !== 'stop_execution') return {};
    const runId = value.jobId;
    const generation = Number(value.generation);
    const expectedTurnId = value.expectedTurnId;
    const requesterOpenId = data?.operator?.open_id;
    const conversationId = data?.context?.open_chat_id;
    const cardMessageId = data?.context?.open_message_id;
    const callbackAppId = data?.header?.app_id || data?.app_id || data?.context?.app_id || appId;
    if (typeof runId !== 'string' || !runId || runId.length > 36 || !Number.isSafeInteger(generation) || generation < 1
        || typeof expectedTurnId !== 'string' || !expectedTurnId || !requesterOpenId || !conversationId || !cardMessageId
        || callbackAppId !== appId) return toast('无法识别该执行记录', 'error');
    try {
      const feedback = await store.getFeedbackByRun({ runId });
      if (!feedback || feedback.connectionId !== connectionId || feedback.conversationId !== conversationId
          || feedback.appId !== appId || feedback.requesterOpenId !== requesterOpenId
          || feedback.cardMessageId !== cardMessageId || Number(feedback.generation) !== generation
          || feedback.nativeTurnId !== expectedTurnId || !feedback.nativeThreadId) return toast('该卡片已失效');
      if (!currentlyAllowed(conversationId, requesterOpenId)) return toast('没有停止该任务的权限', 'error');
      const result = await store.registerStopIntent({ runId, generation, nativeThreadId: feedback.nativeThreadId,
        nativeTurnId: expectedTurnId, requesterOpenId, cardMessageId, connectionId, conversationId,
        executionScope: feedback.executionScope, appId });
      if (result.status === 'ended' || result.status === 'rejected') return toast('该任务已结束，不会影响新的任务');
      if (result.status === 'unknown') return toast('停止请求结果待确认，请查看卡片');
      return toast('已登记停止请求');
    } catch {
      log('warning', 'controlled_stop', 'pending', { code: 'stop_registration_failed' });
      return toast('暂未登记停止，请稍后重试', 'error');
    }
  }

  async function execute(intent) {
    try {
      // claimStopIntents revalidated the exact durable attempt immediately
      // before this call. Never substitute a currently active/newer turn.
      await codex.interruptTurn({ threadId: intent.nativeThreadId, turnId: intent.nativeTurnId });
      try {
        await store.settleStopIntent({ id: intent.id, leaseToken: intent.leaseToken, status: 'requested' });
      } catch {
        log('warning', 'controlled_stop', 'pending', { code: 'stop_settlement_unconfirmed' });
      }
      log('info', 'controlled_stop', 'requested');
    } catch (error) {
      const status = error?.outcome === 'rejected' ? 'rejected' : 'unknown';
      try {
        await store.settleStopIntent({ id: intent.id, leaseToken: intent.leaseToken, status,
          errorCode: status === 'rejected' ? 'interrupt_rejected' : 'interrupt_unconfirmed' });
      } catch {
        log('warning', 'controlled_stop', 'pending', { code: 'stop_settlement_unconfirmed' });
      }
      log(status === 'rejected' ? 'warning' : 'error', 'controlled_stop', status,
        { code: status === 'rejected' ? 'interrupt_rejected' : 'interrupt_unconfirmed' });
    }
  }

  return { handleCardAction, execute };
}
