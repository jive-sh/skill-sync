import { AGENT_PREFIX } from '../agent-prefix';

type Inline = { type: 'text'; text: string; style?: { bold: true } | { code: true } }
  | { type: 'link'; text: string; url: string };
type Section = { type: 'rich_text_section'; elements: Inline[] };
type List = { type: 'rich_text_list'; style: 'bullet' | 'ordered'; indent: number; elements: Section[] };

function label(url: URL) {
  const last = url.pathname.split('/').filter(Boolean).at(-1);
  if (url.hostname === 'github.com') {
    if (/^\/[^/]+\/[^/]+\/(?:pull|issues)\/\d+$/.test(url.pathname)) return '#' + last;
    if (last && url.pathname.includes('/blob/')) return last + url.hash.replace(/^#L/, ':').replace('-L', '–');
  }
  return last && last.length <= 48 ? url.hostname + '/' + last : url.hostname;
}

// Parse only the formatting used in replies and review briefs. Mentions and Slack control sequences
// from a PR, a quoted comment or the model always remain literal text.
function inline(line: string, bold: boolean, shortLinks: boolean): Inline[] {
  const elements: Inline[] = [];
  const plain = (text: string) => {
    if (text) elements.push(bold ? { type: 'text', text, style: { bold: true } } : { type: 'text', text });
  };
  let start = 0;
  const tokens = /`([^`]+)`|\*\*(.+?)\*\*|(?:\[([^\[\]]+)\]\((https:\/\/[^\s<>|\\)]+)\))|(https:\/\/[^\s<>|\\)\]]+)/g;
  for (const match of line.matchAll(tokens)) {
    const [token, code, strong, title, target, bare] = match;
    plain(line.slice(start, match.index));
    start = match.index + token.length;
    if (code) elements.push({ type: 'text', text: code, style: { code: true } });
    else if (strong) elements.push(...inline(strong, true, shortLinks));
    else {
      const href = target ?? bare!.replace(/[.,;:!?]+$/, '');
      const url = URL.parse(href);
      if (!url || url.protocol !== 'https:' || url.username || url.password) plain(token);
      else {
        elements.push({ type: 'link', text: title && title !== href ? title : shortLinks ? label(url) : href, url: href });
        if (bare) plain(bare.slice(href.length));
      }
    }
  }
  plain(line.slice(start));
  return elements;
}

/** Native Slack lists and sections keep the reading order even when Slack folds plain text.
 * The fallback is also used by screen readers and by Comment Watch for later questions. */
function render(text: string, mode: 'brief' | 'reply') {
  const elements: Array<Section | List> = [];
  const fallback: string[] = [];
  let separator = '\n';
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) {
      separator = '\n\n';
      continue;
    }
    const bullet = /^(?:[-*+•]|(\d+)[.)])\s+(.+)$/.exec(trimmed);
    const heading = /^#{1,6}\s+(.+)$/.exec(trimmed);
    const section: Section = { type: 'rich_text_section', elements: inline(bullet?.[2] ?? heading?.[1] ?? trimmed, !!heading, mode === 'brief') };
    const words = section.elements.map(e => e.text).join('');
    if (bullet) {
      const style = bullet[1] ? 'ordered' : 'bullet';
      const indent = Math.min(8, Math.floor((line.length - line.trimStart().length) / 2));
      const last = elements.at(-1);
      if (last?.type === 'rich_text_list' && last.style === style && last.indent === indent) last.elements.push(section);
      else elements.push({ type: 'rich_text_list', style, indent, elements: [section] });
      fallback.push('  '.repeat(indent) + (bullet[1] ? bullet[1] + '. ' : '• ') + words);
    } else {
      const last = elements.at(-1);
      if (last?.type === 'rich_text_section') last.elements.push({ type: 'text', text: separator }, ...section.elements);
      else {
        // Lists and sections are already separated by one newline on readback. Keep
        // the extra line before a footer so plan IDs and retry comparisons still match.
        if (mode === 'reply' && last && separator === '\n\n') section.elements.unshift({ type: 'text', text: '\n' });
        elements.push(section);
      }
      fallback.push(words);
    }
    separator = '\n';
  }
  return { text: fallback.join('\n'), blocks: [{ type: 'rich_text' as const, elements }] };
}

export const slackBrief = (brief: string) => render(brief, 'brief');

// Claude Tag's notification text collapses line breaks. Use its rich text so the marker
// must still occupy a line of its own, and exclude the session footer and buttons.
export function richText(value: unknown, options: { readonly markdown?: boolean; readonly bullet?: string; readonly linksAsUrls?: boolean } = {}): string {
  const { markdown = false, bullet = '• ', linksAsUrls = false } = options;
  const render = (item: unknown) => richText(item, options);
  if (!value || typeof value !== 'object' || !('type' in value)) return '';
  const children: unknown[] = 'elements' in value && Array.isArray(value.elements) ? value.elements : [];
  const text = 'text' in value && typeof value.text === 'string' ? value.text : '';
  switch (value.type) {
    case 'rich_text': return children.map(render).join('\n');
    case 'rich_text_list': {
      const ordered = 'style' in value && value.style === 'ordered';
      const depth = 'indent' in value && typeof value.indent === 'number' ? value.indent : 0;
      const indent = '  '.repeat(Math.max(0, Math.min(8, depth)));
      return children.map((item, i) => indent + (ordered ? (i + 1) + '. ' : bullet) + render(item)).join('\n');
    }
    case 'rich_text_section':
    case 'rich_text_quote':
    case 'rich_text_preformatted': return children.map(render).join('');
    case 'text': {
      if (!markdown || !('style' in value) || !value.style || typeof value.style !== 'object') return text;
      if ('code' in value.style && value.style.code && !text.includes('`')) return '`' + text + '`';
      return 'bold' in value.style && value.style.bold ? '**' + text + '**' : text;
    }
    case 'link': {
      if (!('url' in value) || typeof value.url !== 'string') return text;
      if (linksAsUrls) return value.url;
      if (markdown && text && text !== value.url) return '[' + text + '](' + value.url + ')';
      return text && text !== value.url ? text + ' (' + value.url + ')' : value.url;
    }
    case 'emoji': return 'name' in value ? ':' + value.name + ':' : '';
    case 'user': return 'user_id' in value ? '@' + value.user_id : '';
    case 'channel': return 'channel_id' in value ? '#' + value.channel_id : '';
    default: return '';
  }
}

// Slack may collapse the notification text into a single line. Recover the watch's
// actual wording from its native lists for approval binding and lost-send checks.
export function commentText(block: unknown): string | undefined {
  if (!block || typeof block !== 'object' || !('type' in block) || block.type !== 'rich_text') return;
  const text = richText(block, { markdown: true, bullet: '- ' }).replace(/^:robot(?:_face)?:/, '🤖');
  if (!text.startsWith(AGENT_PREFIX)) return;
  return text.replace(/^🤖:\n/, AGENT_PREFIX + ' ');
}

export function commentBlock(text: string, planId?: string) {
  if (!text.startsWith(AGENT_PREFIX + ' ')) return;
  // Put the prefix above an ordinary list. A plan keeps the prefix next to its heading.
  const body = text.replace(/^🤖: (?=(?:[-*+]|\d+[.)]) )/, AGENT_PREFIX + '\n');
  const block = render(body, 'reply').blocks[0]!;
  // Keep the lossless section path for syntax that cannot be represented exactly.
  if (!block.elements.some(e => e.type === 'rich_text_list') || commentText(block) !== text) return;
  return { ...block, ...(planId ? { block_id: planId } : {}) };
}
