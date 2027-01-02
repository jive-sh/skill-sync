import { expect, test } from 'bun:test';
import { Array as EffectArray, Option } from 'effect';
import { AGENT_PREFIX } from '../agent-prefix';
import { commentBlock, commentText, richText, slackBrief } from './format';

test('slackBrief formats headings, nested lists, inline styles, and safe links', () => {
  const rendered = slackBrief([
    '## Summary',
    '- Check **bold** and `code` in [the PR](https://github.com/jive-sh/skill-sync/pull/9)',
    '  1. See https://github.com/jive-sh/skill-sync/blob/main/src/index.ts#L10-L20.',
    '- Keep https://user:pass@example.com/secret literal',
  ].join('\n'));

  expect(rendered.text).toBe([
    'Summary',
    '• Check bold and code in the PR',
    '  1. See index.ts:10–20.',
    '• Keep https://user:pass@example.com/secret literal',
  ].join('\n'));
  expect(rendered.blocks).toHaveLength(1);
  expect(Option.getOrThrow(EffectArray.head(rendered.blocks)).type).toBe('rich_text');
});

test('commentBlock and commentText round-trip agent lists via Option and attach optional planId', () => {
  const reply = `${AGENT_PREFIX} - First item\n- Second item`;
  const withPlan = commentBlock(reply, 'plan-123');
  expect(Option.isSome(withPlan)).toBe(true);
  const block = Option.getOrThrow(withPlan);
  expect(block.block_id).toBe('plan-123');
  expect(Option.getOrNull(commentText(block))).toBe(reply);

  const withoutPlan = commentBlock(reply);
  expect(Option.isSome(withoutPlan)).toBe(true);
  expect('block_id' in Option.getOrThrow(withoutPlan)).toBe(false);
});

test('commentBlock and commentText return Option.none for non-list or non-agent inputs', () => {
  expect(Option.isNone(commentBlock('plain message without prefix'))).toBe(true);
  expect(Option.isNone(commentBlock(`${AGENT_PREFIX} single paragraph without a list`))).toBe(true);
  expect(Option.isNone(commentText('not a block'))).toBe(true);
  expect(Option.isNone(commentText({ type: 'section', text: { type: 'plain_text', text: 'hi' } }))).toBe(true);
  expect(Option.isNone(commentText({ type: 'rich_text', elements: [{ type: 'rich_text_section', elements: [{ type: 'text', text: 'not agent' }] }] }))).toBe(true);
});

test('richText handles markdown links, linksAsUrls, mentions, and non-objects safely', () => {
  expect(richText('invalid')).toBe('');
  const block = {
    type: 'rich_text',
    elements: [
      {
        type: 'rich_text_section',
        elements: [
          { type: 'text', text: 'See ' },
          { type: 'link', text: 'issue', url: 'https://example.com/1' },
          { type: 'text', text: ' ' },
          { type: 'user', user_id: 'U123' },
          { type: 'text', text: ' ' },
          { type: 'channel', channel_id: 'C456' },
          { type: 'text', text: ' ' },
          { type: 'emoji', name: 'wave' },
        ],
      },
    ],
  };
  expect(richText(block, { markdown: true })).toBe('See [issue](https://example.com/1) @U123 #C456 :wave:');
  expect(richText(block, { linksAsUrls: true })).toBe('See https://example.com/1 @U123 #C456 :wave:');
});
