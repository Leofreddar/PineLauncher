const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { stage } = require('../src/main/sandbox/windows.cjs');

const windowsOnly = { skip: process.platform !== 'win32' };

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'pine-stage-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const source = path.join(root, 'Fixture & blå');
  const destination = path.join(root, 'payload');
  await Promise.all([fs.mkdir(source), fs.mkdir(destination)]);
  return { root, source, destination };
}

test('Windows staging copies only regular game files and keeps the originals unchanged', windowsOnly, async t => {
  const { source, destination } = await fixture(t);
  const nested = path.join(source, 'bin');
  await fs.mkdir(nested);
  await fs.writeFile(path.join(nested, 'game data.txt'), 'fixture');
  await stage(source, destination);
  const stagedFile = path.join(destination, 'game', 'bin', 'game data.txt');
  assert.equal(await fs.readFile(stagedFile, 'utf8'), 'fixture');
  await fs.writeFile(stagedFile, 'staged only');
  assert.equal(await fs.readFile(path.join(nested, 'game data.txt'), 'utf8'), 'fixture');
});

test('Windows staging blocks junctions without copying through the linked folder', windowsOnly, async t => {
  const { root, source, destination } = await fixture(t);
  const outside = path.join(root, 'outside');
  await fs.mkdir(outside);
  await fs.writeFile(path.join(outside, 'private.txt'), 'outside fixture');
  await fs.symlink(outside, path.join(source, 'linked'), 'junction');
  await assert.rejects(stage(source, destination), /contains a link/);
  await assert.rejects(fs.stat(path.join(destination, 'game', 'linked')), { code: 'ENOENT' });
});

