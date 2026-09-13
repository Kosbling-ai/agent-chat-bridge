import { publicText } from './public-progress.mjs';

const statuses = { running: '执行中', completed: '已完成', failed: '执行失败', interrupted: '已中断', retrying: '连接恢复中', deferred: '补充已转达' };
const panel = (id, title, elements) => ({ tag: 'collapsible_panel', element_id: id, expanded: false, header: { title: { tag: 'plain_text', content: title }, icon: { tag: 'standard_icon', token: 'down-small-ccm_outlined', size: '16px 16px' }, icon_position: 'follow_text', icon_expanded_angle: -180 }, elements });
const md = (content) => ({ tag: 'markdown', content });
export function renderExecutionCard(state, answer = '') {
  const entries = (state.entries || []).slice(-24);
  const elements = [];
  let group = [];
  const flush = () => {
    if (!group.length) return;
    const running = group.filter((x) => x.status === 'running').length;
    elements.push(panel(`group_${elements.length}`, `${group.length} 个工具调用 · ${running ? `${running} 个执行中` : '已结束'}`, group.map((x, i) => panel(`tool_${elements.length}_${i}`, `${x.title} · ${statuses[x.status] || '已结束'}`, [md(x.summary || statuses[x.status] || '已结束')]))));
    group = [];
  };
  for (const entry of entries) {
    if (entry.kind === 'tool') group.push(entry);
    else { flush(); elements.push(md(publicText(entry.text, 800))); }
  }
  flush();
  if (state.omitted) elements.unshift(md('较早的执行过程已收起，仅展示最近进度。'));
  const progressCount = elements.length;
  if (answer) elements.push(md(answer));
  if (!elements.length) elements.push(md('已收到，正在处理你的请求。'));
  elements.push(md(`**${statuses[state.status] || '执行中'}**${state.delivery === 'fallback' ? ' · 结果将通过普通消息送达' : ''}`));
  if (state.status === 'running' && state.turnId && state.jobId && state.generation != null && state.stopAllowed) elements.push({ tag: 'button', text: { tag: 'plain_text', content: '停止执行' }, type: 'danger', behaviors: [{ type: 'callback', value: { action: 'stop_execution', jobId: state.jobId, expectedTurnId: state.turnId, generation: state.generation } }] });
  const template = state.status === 'failed' ? 'red' : state.status === 'completed' ? 'green' : state.status === 'interrupted' ? 'orange' : 'blue';
  const card = { schema: '2.0', config: { update_multi: true, summary: { content: `Agent · ${statuses[state.status] || '执行中'}` } }, header: { template, title: { tag: 'plain_text', content: 'Agent' } }, body: { elements } };
  // IM cards are limited to 30 KB, including UTF-8 and JSON scaffolding.
  // Only progress is expendable. Never silently trim the final answer, status,
  // or stop button; an oversized answer must take the explicit post fallback.
  let removable = progressCount;
  while (Buffer.byteLength(JSON.stringify(card)) > 28000 && removable > 0) {
    card.body.elements.shift();
    removable--;
  }
  if (Buffer.byteLength(JSON.stringify(card)) > 28000) throw new Error('card final answer exceeds budget');
  return card;
}

// Apply replayed, already persisted public events. Never regress a completed tool.
export function updateExecutionProgress(state, event) {
  const next = structuredClone(state);
  next.entries ??= [];
  if (!event || !['commentary', 'tool'].includes(event.kind)) return next;
  const index = next.entries.findIndex(item => item.id === event.id);
  const previous = next.entries[index];
  if (previous?.kind === 'tool' && previous.status !== 'running' && event.status === 'running') return next;
  const value = event.kind === 'commentary'
    ? { kind: event.kind, id: event.id, text: publicText(event.text, 800), at: event.at }
    : { kind: event.kind, id: event.id, title: publicText(event.title, 100), summary: publicText(event.summary, 500), status: event.status, at: event.at };
  if (previous) { value.at = Math.min(previous.at ?? value.at, value.at ?? previous.at); next.entries[index] = value; }
  else next.entries.push(value);
  next.entries.sort((a,b) => (a.at ?? 0) - (b.at ?? 0));
  if (next.entries.length > 24) { next.entries = next.entries.slice(-24); next.omitted = true; }
  return next;
}
