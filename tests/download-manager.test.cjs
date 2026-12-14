const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { DownloadManager, DownloadControl } = require('../src/main/download-manager.cjs');
const { transferPart } = require('../src/main/download.cjs');

const pending = () => {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
};
async function until(check) {
  for (let attempt = 0; attempt < 200; attempt++) {
    const result = check();
    if (result) return result;
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  assert.fail('Timed out waiting for download state');
}

test('mirror capacity is limited and queued games start in the order selected by the user', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'pine-mirror-queue-'));
  t.after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const source = { id: 'igg', displayName: 'IGG', simultaneousMirrors: ['GoFile'] };
  const entries = Array.from('abcdef', (digit, index) => ({ id: 'web-' + digit.repeat(64), title: digit,
    page: 'https://example.test/' + digit, mirror: index < 3 ? 'GoFile' : 'Bowfile' }));
  const gates = new Map(entries.map(game => [game.id, pending()]));
  const started = [];
  const manager = new DownloadManager(path.join(root, 'downloads.json'), {
    async download(game) { started.push(game.title); await gates.get(game.id).promise; return root; },
    async findSetup() { return null; },
    async prepare() {}
  });
  entries.forEach((game, index) => manager.enqueue(game, source, index > 3));
  await until(() => started.length === 3);
  assert.deepEqual(started, ['a', 'b', 'd']);
  manager.move(entries[5].id, entries[4].id, false);
  for (const index of [0, 1, 2, 3]) gates.get(entries[index].id).resolve();
  await until(() => started.length === 5);
  assert.deepEqual(started.slice(3), ['c', 'f']);
  gates.get(entries[5].id).resolve();
  await until(() => started.length === 6);
  assert.equal(started.at(-1), 'e');
  gates.get(entries[4].id).resolve();
  await until(() => manager.snapshot().every(record => record.phase === 'done'));
  await manager.flush();
});

test('moving an active transfer to the queue pauses it and reuses the same transfer on resume', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'pine-parked-transfer-'));
  t.after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const game = digit => ({ id: 'web-' + digit.repeat(64), title: digit, page: 'https://example.test/' + digit });
  const one = game('a'), two = game('b');
  const gates = new Map([[one.id, pending()], [two.id, pending()]]);
  const started = [];
  const manager = new DownloadManager(path.join(root, 'downloads.json'), {
    async download(item, _source, control, report) {
      started.push(item.id);
      report({ bytes: 42, overallBytes: 42, overallTotal: 100 });
      await gates.get(item.id).promise;
      await control.wait();
      return root;
    },
    async findSetup() { return null; },
    async prepare() {}
  });
  manager.enqueue(one, { id: 'a', displayName: 'First' });
  manager.enqueue(two, { id: 'b', displayName: 'Second' });
  await until(() => started.length === 2);
  manager.requeue(one.id);
  assert.equal(manager.record(one.id).phase, 'queued');
  assert.equal(manager.record(one.id).control.paused, true);
  manager.startNow(one.id);
  await until(() => manager.record(one.id).phase === 'connecting');
  assert.equal(manager.record(two.id).phase, 'downloading');
  assert.equal(manager.record(one.id).control.paused, false);
  assert.deepEqual(started, [one.id, two.id]);
  gates.get(one.id).resolve();
  gates.get(two.id).resolve();
  await until(() => manager.record(one.id).phase === 'done');
  await manager.flush();
});

test('one provider holds its lane while paused and other providers continue', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'pine-lanes-'));
  t.after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const gates = new Map();
  const starts = [];
  const queue = {
    async download(game, source, control, report) {
      starts.push([game.id, source.id, game.session]);
      report({ part: 1, parts: 1, bytes: 42, overallBytes: 42, overallTotal: 100 });
      await gates.get(game.id).promise;
      await control.wait();
      return root;
    },
    async findSetup() { return null; },
    async prepare() {}
  };
  const history = path.join(root, 'history.json');
  const manager = new DownloadManager(history, queue);
  const game = digit => ({ id: 'web-' + digit.repeat(64), title: 'Fixture ' + digit, page: 'https://example.test/games/' + digit });
  const record = id => manager.snapshot().find(item => item.game.id === id);
  const one = game('a'), two = game('b'), three = game('c');
  const first = { id: 'a', displayName: 'First' }, second = { id: 'b', displayName: 'Second' };
  for (const item of [one, two, three]) gates.set(item.id, pending());
  manager.enqueue(one, first);
  manager.enqueue(two, first);
  manager.enqueue(three, second);
  await until(() => starts.length === 2);
  assert.deepEqual(starts.map(([id]) => id), [one.id, three.id]);
  assert.equal(record(two.id).phase, 'queued');
  manager.setPaused(one.id, true);
  assert.equal(record(one.id).paused, true);
  gates.get(one.id).resolve();
  gates.get(three.id).resolve();
  await until(() => record(three.id).phase === 'done');
  assert.equal(record(two.id).phase, 'queued');
  manager.setPaused(one.id, false);
  await until(() => record(two.id).phase === 'downloading');
  gates.get(two.id).resolve();
  await until(() => record(two.id).phase === 'done');
  const previous = record(one.id).session;
  gates.set(one.id, pending());
  manager.enqueue(one, first);
  assert.equal(record(one.id).update, true);
  assert.notEqual(record(one.id).session, previous);
  gates.get(one.id).resolve();
  await until(() => record(one.id).phase === 'done');
  await manager.flush();
  const copied = new DownloadManager(history, queue);
  await copied.load();
  assert.equal(copied.snapshot().find(item => item.game.id === one.id)?.session, record(one.id).session);
  assert.ok(copied.snapshot().every(item => item.phase === 'done'));
});

test('pausing a direct download aborts the stream instance and resumes with a validated range', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'pine-pause-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const file = path.join(root, 'fixture.zip');
  const started = pending();
  const control = new DownloadControl();
  const calls = [];
  const source = {
    async downloadPartAsync(_part, _page, options) {
      calls.push(options.headers);
      if (calls.length > 1) {
        assert.deepEqual(options.headers, { 'Accept-Encoding': 'identity', Range: 'bytes=3-', 'If-Range': '"fixture"' });
        return new Response('def', { status: 206, headers: {
          ETag: '"fixture"', 'Content-Range': 'bytes 3-5/6', 'Content-Length': '3', 'Content-Type': 'application/zip'
        }});
      }
      const body = new ReadableStream({ start(controller) { controller.enqueue(Buffer.from('abc')); } });
      return new Response(body, { headers: { ETag: '"fixture"', 'Content-Length': '6', 'Content-Type': 'application/zip' } });
    }
  };
  const offered = transferPart(source, { name: 'fixture.zip', url: 'https://example.test/fixture.zip' },
    'https://example.test/', root, bytes => { if (bytes === 3) started.resolve(); }, control);
  await started.promise;
  for (let attempt = 0; attempt < 200; attempt++) {
    if ((await fs.stat(file + '.part').catch(() => null))?.size === 3) break;
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  control.setPaused(true);
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(calls.length, 1);
  control.setPaused(false);
  assert.equal(await offered, 6);
  assert.equal(await fs.readFile(file, 'utf8'), 'abcdef');
});

test('cancelling queued and active transfers releases the provider lane and allows clearing the rows', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'pine-cancel-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const history = path.join(root, 'history.json');
  const started = [];
  const discarded = [];
  const queue = {
    async download(game, _source, control, report) {
      started.push(game.id);
      report({ overallBytes: 15, overallTotal: 100 });
      await new Promise((_, reject) => {
        control.signal.addEventListener('abort', () => reject(control.signal.reason), { once: true });
      });
    },
    async discard(id) { discarded.push(id); }
  };
  const manager = new DownloadManager(history, queue);
  const game = digit => ({ id: 'web-' + digit.repeat(64), title: 'Fixture', page: 'https://example.test/games/' + digit });
  const source = { id: 'fixture', displayName: 'Fixture' };
  const [one, two, three] = ['a', 'b', 'c'].map(game);
  for (const entry of [one, two, three]) manager.enqueue(entry, source);
  await until(() => started.length === 1);
  manager.cancel(two.id);
  manager.setPaused(one.id, true);
  manager.cancel(one.id);
  await until(() => manager.record(one.id).phase === 'cancelled' && started.length === 2);
  assert.deepEqual(started, [one.id, three.id]);
  assert.deepEqual(discarded, [manager.record(one.id).session]);
  manager.cancel(three.id);
  await until(() => manager.record(three.id).phase === 'cancelled');
  for (const entry of [one, two, three]) await manager.clear(entry.id);
  const reopened = new DownloadManager(history, queue);
  await reopened.load();
  assert.deepEqual(reopened.snapshot(), []);
});
