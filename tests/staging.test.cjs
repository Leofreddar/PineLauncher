const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { stage, WindowsSandbox } = require('../src/main/sandbox/windows.cjs');
const { hashExecutable } = require('../src/main/platform.cjs');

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

test('managed Windows games can play without a copy and retain only isolated writable storage', windowsOnly, async t => {
  const { root } = await fixture(t);
  const install = path.join(root, 'Fixture - 0123abcd');
  await fs.mkdir(install);
  const target = path.join(install, 'Fixture.exe');
  const compiler = path.join(process.env.SystemRoot, 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe');
  await promisify(execFile)(compiler, ['/nologo', '/target:winexe', '/platform:x64', '/r:System.Windows.Forms.dll',
    '/out:' + target, path.join(__dirname, 'fixtures', 'read-only-game.cs')], { windowsHide: true });
  await fs.writeFile(path.join(install, 'asset.txt'), 'original');
  await fs.writeFile(path.join(root, 'host-private.txt'), 'outside');
  const game = { id: 'local-' + await hashExecutable(target), root: install, managedRoot: install, target,
    title: 'Fixture', installSession: 'dl-' + 'a'.repeat(32) };
  const sandbox = new WindowsSandbox(root);
  for (const count of [1, 2]) {
    assert.equal(await sandbox.launch(game, null, false, '', true), true);
    for (let checks = 0; sandbox.busy && checks < 100; checks++) await new Promise(resolve => setTimeout(resolve, 50));
    assert.equal(sandbox.busy, false);
    const snapshot = await sandbox.storage.latest(game);
    assert.equal(await fs.readFile(path.join(snapshot, 'profile', 'AppData', 'Roaming', 'PineReadOnly', 'count.txt'), 'utf8'), String(count));
    assert.equal(await fs.readFile(path.join(install, 'asset.txt'), 'utf8'), 'original');
    await assert.rejects(fs.stat(path.join(install, 'new.txt')), { code: 'ENOENT' });
  }
  await fs.link(path.join(root, 'host-private.txt'), path.join(install, 'linked.txt'));
  await assert.rejects(sandbox.launch(game, null, false, '', true), /linked or special file/);
  await fs.unlink(path.join(install, 'linked.txt'));
  await promisify(execFile)(path.join(process.env.SystemRoot, 'System32', 'icacls.exe'),
    [path.join(install, 'asset.txt'), '/setintegritylevel', 'L'], { windowsHide: true });
  await assert.rejects(sandbox.launch(game, null, false, '', true), /read-only integrity boundary/);
});

