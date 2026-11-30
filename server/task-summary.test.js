'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { summarizeTasks, validateGroups } = require('./task-summary');

const tasks = [
  { id: 'a', subject: 'web', title: 'ワークフロー図', due: '2026-12-03', note: 'Teamsに提出' },
  { id: 'b', subject: 'web', title: '解決策のフロー図', due: '2026-12-04', note: '図を提出' },
  { id: 'c', subject: 'design', title: 'ワークフロー図', due: '2026-12-03', note: '' },
];

test('keeps only valid, nonoverlapping groups from the current task set', () => {
  const groups = validateGroups({ groups: [
    { ids: ['a', 'b', 'missing'], summary: '解決策の流れを図にする' },
    { ids: ['a', 'c'], summary: '別科目の課題' },
    { ids: ['b', 'c'], summary: '重複した投稿' },
  ] }, tasks);
  assert.deepEqual(groups, [{ ids: ['a', 'b'], summary: '解決策の流れを図にする' }]);
});

test('sends only task fields and parses a structured response', async () => {
  const fetchImpl = async (url, options) => {
    assert.equal(url, 'https://api.openai.com/v1/responses');
    assert.equal(options.headers.Authorization, 'Bearer test-key');
    const body = JSON.parse(options.body);
    assert.equal(body.store, false);
    assert.equal(body.text.format.type, 'json_schema');
    assert.deepEqual(JSON.parse(body.input), tasks);
    return { ok: true, json: async () => ({ status: 'completed', output: [{ content: [
      { type: 'output_text', text: JSON.stringify({ groups: [{ ids: ['a', 'b'], summary: '図を作成する' }] }) },
    ] }] }) };
  };
  assert.deepEqual(await summarizeTasks(tasks, 'openai', 'test-key', fetchImpl), [
    { ids: ['a', 'b'], summary: '図を作成する' },
  ]);
});

test('uses Groq chat completions with the same validated groups', async () => {
  const fetchImpl = async (url, options) => {
    assert.equal(url, 'https://api.groq.com/openai/v1/chat/completions');
    const body = JSON.parse(options.body);
    assert.equal(body.model, 'openai/gpt-oss-20b');
    assert.equal(body.response_format.json_schema.strict, true);
    assert.deepEqual(JSON.parse(body.messages[1].content), tasks);
    return { ok: true, json: async () => ({ choices: [{ finish_reason: 'stop', message: {
      content: JSON.stringify({ groups: [{ ids: ['a', 'b'], summary: '図を作成する' }] }),
    } }] }) };
  };
  assert.deepEqual(await summarizeTasks(tasks, 'groq', 'test-key', fetchImpl), [
    { ids: ['a', 'b'], summary: '図を作成する' },
  ]);
});
