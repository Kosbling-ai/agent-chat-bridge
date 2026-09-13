export function markdownToFeishuPost(markdown) {
  const content = [];
  let inCodeBlock = false;
  for (const rawLine of String(markdown || '').split(/\r?\n/)) {
    if (/^\s*```/.test(rawLine)) {
      inCodeBlock = !inCodeBlock;
      content.push([{ tag: 'text', text: rawLine || '```' }]);
      continue;
    }
    const line = inCodeBlock ? rawLine : normalizeMarkdownLine(rawLine);
    if (!line.trim()) {
      content.push([{ tag: 'text', text: ' ' }]);
      continue;
    }
    content.push(markdownInlineToFeishuElements(line));
  }
  return {
    zh_cn: {
      title: '',
      content: content.length ? content : [[{ tag: 'text', text: '' }]],
    },
  };
}

function normalizeMarkdownLine(line) {
  return String(line || '')
    .replace(/^\s{0,3}#{1,6}\s+/, '')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/__([^_]+)__/g, '$1')
    .replace(/`([^`]+)`/g, '$1');
}

function markdownInlineToFeishuElements(line) {
  const elements = [];
  const pattern = /\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g;
  let index = 0;
  let match;
  while ((match = pattern.exec(line))) {
    if (match.index > index) {
      elements.push({ tag: 'text', text: line.slice(index, match.index) });
    }
    elements.push({ tag: 'a', text: match[1], href: match[2] });
    index = pattern.lastIndex;
  }
  if (index < line.length) elements.push({ tag: 'text', text: line.slice(index) });
  return elements.length ? elements : [{ tag: 'text', text: line }];
}


// Preserve the source post structure without the old global answer truncation.
export function splitFallbackPosts(text) {
  const points = Array.from(String(text || '本次处理已结束。'));
  const parts = [];
  for (let offset = 0; offset < points.length;) {
    // A fragment can begin inside a fenced block or inline construct. Feishu's
    // post model has no cross-message Markdown state, so each fragment is parsed
    // independently. The original Unicode text is nevertheless preserved once,
    // in order, and every encoded post remains below the platform budget.
    let size = safeMarkdownBoundary(points, offset, Math.min(offset + 3000, points.length)) - offset;
    let post = markdownToFeishuPost(points.slice(offset, offset + size).join(''));
    while (Buffer.byteLength(JSON.stringify(post)) > 28000 && size > 1) {
      size = Math.floor(size / 2);
      post = markdownToFeishuPost(points.slice(offset, offset + size).join(''));
    }
    if (Buffer.byteLength(JSON.stringify(post)) > 28000) throw new Error('post_budget_exceeded');
    parts.push(post); offset += size;
  }
  return parts;
}

function safeMarkdownBoundary(points, start, proposedEnd) {
  if (proposedEnd >= points.length) return points.length;
  const before = points.slice(start, proposedEnd).join('');
  const linkStart = before.lastIndexOf('[');
  const close = before.lastIndexOf(')');
  if (linkStart > close && /^\[[^\]]*\]\(https?:\/\/[^)\s]*$/i.test(before.slice(linkStart))) {
    const absoluteStart = start + Array.from(before.slice(0, linkStart)).length;
    if (absoluteStart > start) return absoluteStart;
    const rest = points.slice(proposedEnd, Math.min(points.length, proposedEnd + 3000)).join('');
    const end = rest.indexOf(')');
    if (end >= 0) return proposedEnd + Array.from(rest.slice(0, end + 1)).length;
  }
  return proposedEnd;
}
