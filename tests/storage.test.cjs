const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { GameStorage } = require('../src/main/sandbox/storage.cjs');

test('only the first game session publishes storage while another session can read its prior save', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'pine-storage-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const storage = new GameStorage(root, async () => {});
  const game = { id: 'local-' + 'a'.repeat(64) };
  const initial = await storage.checkout(game);
  const capture = await fs.mkdtemp(path.join(root, 'first-'));
  await storage.publish(initial, capture);
  await storage.release(initial);
  const [writer, reader] = await Promise.all([storage.checkout(game), storage.checkout(game)]);
  assert.equal(writer.keep, true);
  assert.equal(reader.keep, false);
  assert.equal(reader.snapshot, writer.snapshot);
  await storage.publish(writer, await fs.mkdtemp(path.join(root, 'second-')));
  await storage.release(writer);
  assert.ok((await fs.stat(reader.snapshot)).isDirectory());
  await storage.release(reader);
  await assert.rejects(fs.stat(reader.snapshot), { code: 'ENOENT' });
});

test('storage starts at 1 GB, increases one step at a time, and requires an explicit unlimited choice', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'pine-limit-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const storage = new GameStorage(root, async () => {});
  const game = { id: 'local-' + 'b'.repeat(64) };
  const other = { id: 'local-' + 'c'.repeat(64) };
  assert.equal(await storage.limit(game), 1);
  assert.equal(await storage.expand(game, 1, false), 2);
  assert.equal(await storage.expand(game, 1, false), 2);
  assert.equal(await storage.expand(game, 2, false), 3);
  assert.equal(await storage.expand(game, 3, true), 0);
  assert.equal(await storage.limit(other), 1);
  await fs.writeFile(path.join(await storage.folder(game), 'limit'), '');
  await assert.rejects(storage.limit(game), /invalid/);
});
