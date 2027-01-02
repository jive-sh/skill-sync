import { Array as EffectArray, Option, Predicate, String as EffectString } from 'effect';
import { AGENT_PREFIX } from '../agent-prefix';

type Inline = { type: 'text'; text: string; style?: { bold: true } | { code: true } }
  | { type: 'link'; text: string; url: string };
type Section = { type: 'rich_text_section'; elements: Inline[] };
type List = { type: 'rich_text_list'; style: 'bullet' | 'ordered'; indent: number; elements: Section[] };
type RichTextBlock = { readonly type: 'rich_text'; readonly elements: Array<Section | List> };

const capture = (match: RegExpMatchArray, index: number): Option.Option<string> =>
  EffectArray.get(match, index).pipe(
    Option.flatMap(Option.fromUndefinedOr),
    Option.filter((value) => value.length > 0),
  );

function label(url: URL) {
  const maybeLast = EffectArray.last(url.pathname.split('/').filter(Boolean));
  if (url.hostname === 'github.com' && Option.isSome(maybeLast)) {
    const last = maybeLast.value;
    if (/^\/[^/]+\/[^/]+\/(?:pull|issues)\/\d+$/.test(url.pathname)) return '#' + last;
    if (url.pathname.includes('/blob/')) return last + url.hash.replace(/^#L/, ':').replace('-L', '–');
  }
  return Option.match(maybeLast, {
    onNone: () => url.hostname,
    onSome: (last) => last.length <= 48 ? url.hostname + '/' + last : url.hostname,
  });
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
    const token = Option.getOrElse(capture(match, 0), () => '');
    const matchIndex = Option.getOrElse(Option.fromUndefinedOr(match.index), () => start);
    plain(line.slice(start, matchIndex));
    start = matchIndex + token.length;
    const maybeCode = capture(match, 1);
    const maybeStrong = capture(match, 2);
    const maybeTitle = capture(match, 3);
    const maybeTarget = capture(match, 4);
    const maybeBare = capture(match, 5);
    if (Option.isSome(maybeCode)) elements.push({ type: 'text', text: maybeCode.value, style: { code: true } });
    else if (Option.isSome(maybeStrong)) elements.push(...inline(maybeStrong.value, true, shortLinks));
    else {
      const maybeHref = Option.isSome(maybeTarget)
        ? maybeTarget
        : Option.map(maybeBare, (bare) => bare.replace(/[.,;:!?]+$/, ''));
      const maybeUrl = Option.flatMap(maybeHref, (href) => Option.fromNullOr(URL.parse(href)));
      if (Option.isNone(maybeHref) || Option.isNone(maybeUrl) || maybeUrl.value.protocol !== 'https:' || maybeUrl.value.username || maybeUrl.value.password) {
        plain(token);
      } else {
        const href = maybeHref.value;
        const url = maybeUrl.value;
        const linkText = Option.isSome(maybeTitle) && maybeTitle.value !== href ? maybeTitle.value : shortLinks ? label(url) : href;
        elements.push({ type: 'link', text: linkText, url: href });
        if (Option.isSome(maybeBare)) plain(maybeBare.value.slice(href.length));
      }
    }
  }
  plain(line.slice(start));
  return elements;
}

/** Native Slack lists and sections keep the reading order even when Slack folds plain text.
 * The fallback is also used by screen readers and by Comment Watch for later questions. */
function render(text: string, mode: 'brief' | 'reply'): { readonly text: string; readonly block: RichTextBlock } {
  const elements: Array<Section | List> = [];
  const fallback: string[] = [];
  let separator = '\n';
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) {
      separator = '\n\n';
      continue;
    }
    const maybeBullet = EffectString.match(trimmed, /^(?:[-*+•]|(\d+)[.)])\s+(.+)$/);
    const maybeHeading = EffectString.match(trimmed, /^#{1,6}\s+(.+)$/);
    const maybeBulletText = Option.flatMap(maybeBullet, (match) => capture(match, 2));
    const maybeHeadingText = Option.flatMap(maybeHeading, (match) => capture(match, 1));
    const content = Option.isSome(maybeBulletText)
      ? maybeBulletText.value
      : Option.isSome(maybeHeadingText)
        ? maybeHeadingText.value
        : trimmed;
    const section: Section = { type: 'rich_text_section', elements: inline(content, Option.isSome(maybeHeading), mode === 'brief') };
    const words = section.elements.map((e) => e.text).join('');
    const maybeLast = EffectArray.last(elements);
    if (Option.isSome(maybeBullet)) {
      const maybeOrdinal = capture(maybeBullet.value, 1);
      const style = Option.isSome(maybeOrdinal) ? 'ordered' : 'bullet';
      const indent = Math.min(8, Math.floor((line.length - line.trimStart().length) / 2));
      if (Option.isSome(maybeLast) && maybeLast.value.type === 'rich_text_list' && maybeLast.value.style === style && maybeLast.value.indent === indent) {
        maybeLast.value.elements.push(section);
      } else {
        elements.push({ type: 'rich_text_list', style, indent, elements: [section] });
      }
      fallback.push('  '.repeat(indent) + Option.match(maybeOrdinal, { onNone: () => '• ', onSome: (ordinal) => ordinal + '. ' }) + words);
    } else {
      if (Option.isSome(maybeLast) && maybeLast.value.type === 'rich_text_section') {
        maybeLast.value.elements.push({ type: 'text', text: separator }, ...section.elements);
      } else {
        // Lists and sections are already separated by one newline on readback. Keep
        // the extra line before a footer so plan IDs and retry comparisons still match.
        if (mode === 'reply' && Option.isSome(maybeLast) && separator === '\n\n') section.elements.unshift({ type: 'text', text: '\n' });
        elements.push(section);
      }
      fallback.push(words);
    }
    separator = '\n';
  }
  return { text: fallback.join('\n'), block: { type: 'rich_text', elements } };
}

export const slackBrief = (brief: string) => {
  const rendered = render(brief, 'brief');
  return { text: rendered.text, blocks: [rendered.block] };
};

// Claude Tag's notification text collapses line breaks. Use its rich text so the marker
// must still occupy a line of its own, and exclude the session footer and buttons.
export function richText(value: unknown, options: { readonly markdown?: boolean; readonly bullet?: string; readonly linksAsUrls?: boolean } = {}): string {
  const markdown = Option.getOrElse(Option.fromUndefinedOr(options.markdown), () => false);
  const bullet = Option.getOrElse(Option.fromUndefinedOr(options.bullet), () => '• ');
  const linksAsUrls = Option.getOrElse(Option.fromUndefinedOr(options.linksAsUrls), () => false);
  const renderItem = (item: unknown) => richText(item, options);
  if (!Predicate.isObject(value) || !('type' in value)) return '';
  const rawElements = value['elements'];
  const children: unknown[] = Array.isArray(rawElements) ? rawElements : [];
  const rawText = value['text'];
  const text = typeof rawText === 'string' ? rawText : '';
  switch (value['type']) {
    case 'rich_text': return children.map(renderItem).join('\n');
    case 'rich_text_list': {
      const ordered = value['style'] === 'ordered';
      const rawIndent = value['indent'];
      const depth = typeof rawIndent === 'number' ? rawIndent : 0;
      const indent = '  '.repeat(Math.max(0, Math.min(8, depth)));
      return children.map((item, i) => indent + (ordered ? (i + 1) + '. ' : bullet) + renderItem(item)).join('\n');
    }
    case 'rich_text_section':
    case 'rich_text_quote':
    case 'rich_text_preformatted': return children.map(renderItem).join('');
    case 'text': {
      const style = value['style'];
      if (!markdown || !Predicate.isObject(style)) return text;
      if (style['code'] && !text.includes('`')) return '`' + text + '`';
      return style['bold'] ? '**' + text + '**' : text;
    }
    case 'link': {
      const url = value['url'];
      if (typeof url !== 'string') return text;
      if (linksAsUrls) return url;
      if (markdown && text && text !== url) return '[' + text + '](' + url + ')';
      return text && text !== url ? text + ' (' + url + ')' : url;
    }
    case 'emoji': return 'name' in value ? ':' + value['name'] + ':' : '';
    case 'user': return 'user_id' in value ? '@' + value['user_id'] : '';
    case 'channel': return 'channel_id' in value ? '#' + value['channel_id'] : '';
    default: return '';
  }
}

// Slack may collapse the notification text into a single line. Recover the watch's
// actual wording from its native lists for approval binding and lost-send checks.
export function commentText(block: unknown): Option.Option<string> {
  if (!Predicate.isObject(block) || block['type'] !== 'rich_text') return Option.none();
  const text = richText(block, { markdown: true, bullet: '- ' }).replace(/^:robot(?:_face)?:/, '🤖');
  if (!text.startsWith(AGENT_PREFIX)) return Option.none();
  return Option.some(text.replace(/^🤖:\n/, AGENT_PREFIX + ' '));
}

export function commentBlock(text: string, planId?: string): Option.Option<RichTextBlock & { readonly block_id?: string }> {
  if (!text.startsWith(AGENT_PREFIX + ' ')) return Option.none();
  // Put the prefix above an ordinary list. A plan keeps the prefix next to its heading.
  const body = text.replace(/^🤖: (?=(?:[-*+]|\d+[.)]) )/, AGENT_PREFIX + '\n');
  const { block } = render(body, 'reply');
  // Keep the lossless section path for syntax that cannot be represented exactly.
  if (!block.elements.some((e) => e.type === 'rich_text_list') || !Option.contains(commentText(block), text)) return Option.none();
  const maybePlanId = Option.fromUndefinedOr(planId).pipe(Option.filter((id) => id.length > 0));
  return Option.some(Option.match(maybePlanId, {
    onNone: () => block,
    onSome: (block_id) => ({ ...block, block_id }),
  }));
}
