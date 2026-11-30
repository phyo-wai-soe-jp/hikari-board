'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { summarizePosts, validatePostSummary } = require('./post-summary');

const posts = [
  { id: 'a', subject: 'web', kind: 'lost', text: 'CSSが反映されません', status: 'open', lessonDate: '2026-11-30', bulbs: 3 },
  { id: 'b', subject: 'web', kind: 'question', text: 'キャッシュの消し方を知りたい', status: 'open', lessonDate: '2026-11-30', bulbs: 2 },
  { id: 'c', subject: 'design', kind: 'opinion', text: '色の説明を増やしてほしい', status: 'open', lessonDate: '2026-11-30', bulbs: 1 },
];

test('keeps sourced points and rejects invented or mixed-subject sources', () => {
  assert.deepEqual(validatePostSummary({ overview: '投稿の要約', themes: [
    { point: 'CSSの表示に関する質問', ids: ['a', 'b', 'missing'] },
    { point: '別科目を混ぜた点', ids: ['a', 'c'] },
  ] }, posts), { overview: '投稿の要約', themes: [
    { point: 'CSSの表示に関する質問', ids: ['a', 'b'] },
  ] });
});

test('sends only selected posts to Groq and parses the response', async () => {
  const fetchImpl = async (url, options) => {
    assert.equal(url, 'https://api.groq.com/openai/v1/chat/completions');
    const body = JSON.parse(options.body);
    assert.equal(body.response_format.json_schema.name, 'class_post_summary');
    assert.deepEqual(JSON.parse(body.messages[1].content), posts);
    return { ok: true, json: async () => ({ choices: [{ finish_reason: 'stop', message: {
      content: JSON.stringify({ overview: '質問が2件あります。', themes: [{ point: 'CSS表示の質問', ids: ['a', 'b'] }] }),
    } }] }) };
  };
  const result = await summarizePosts(posts, 'groq', 'test-key', fetchImpl);
  assert.equal(result.themes[0].ids.length, 2);
});
