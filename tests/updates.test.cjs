const test = require('node:test');
const assert = require('node:assert/strict');
const { Updates, newerVersion, scheduled } = require('../src/main/updates.cjs');

test('scheduled updates compare title releases numerically and skip unknown installed versions', async () => {
  assert.equal(newerVersion('1.9', '1.10'), true);
  assert.equal(newerVersion('1.9', '1.9.0'), false);
  assert.equal(newerVersion('1.10', '1.9'), false);
  assert.equal(newerVersion('', '1.9'), false);
  const date = new Date(2026, 11, 12, 2, 30);
  assert.equal(scheduled({ updates: 'scheduled', hour: 2 }, date), true);
  assert.equal(scheduled({ updates: 'scheduled', hour: 3 }, date), false);
  assert.equal(scheduled({ updates: 'manual' }, date), false);
  const entries = [
    { id: 'one', title: 'Versioned', catalogId: 'v1', catalogPage: 'https://catalog.example/one/', release: '1.9' },
    { id: 'two', title: 'Unknown', catalogId: 'v2', catalogPage: 'https://catalog.example/two/', release: '' },
    { id: 'three', title: 'Playing', catalogId: 'v3', catalogPage: 'https://catalog.example/three/', release: '1.9' }
  ];
  const requested = [];
  const queued = [];
  const provider = { config: { baseUrl: 'https://catalog.example' }, pageAddress: value => value,
    resolvePageAsync: async page => { requested.push(page); return '1.10'; }, release: html => html };
  const updates = new Updates({ games: () => entries, provider: () => provider, canUpdate: game => game.id !== 'three',
    manager: { record: () => null, enqueue: game => queued.push(game) } });
  assert.equal(await updates.check(), 1);
  assert.equal(await updates.check(), 0);
  assert.deepEqual(requested, [entries[0].catalogPage]);
  assert.equal(queued[0].release, '1.10');
  assert.equal(queued[0].previousRelease, '1.9');
  assert.equal(queued[0].update, true);
});
