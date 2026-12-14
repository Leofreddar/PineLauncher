const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { randomUUID } = require('node:crypto');
const { stage, WindowsSandbox } = require('../src/main/sandbox/windows.cjs');
const { hashExecutable, inspectTarget } = require('../src/main/platform.cjs');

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

test('executable-only staging copies one file and refuses hard links', windowsOnly, async t => {
  const { root, source, destination } = await fixture(t);
  const executable = path.join(source, 'game.exe');
  const unrelated = path.join(source, 'unrelated.txt');
  await fs.writeFile(executable, 'fixture executable');
  await fs.writeFile(unrelated, 'private');
  await stage(executable, destination, undefined, undefined, undefined, true);
  assert.deepEqual(await fs.readdir(path.join(destination, 'game')), ['game.exe']);
  const linked = path.join(source, 'linked.exe');
  await fs.link(unrelated, linked);
  const secondSession = path.join(root, 'second');
  await fs.mkdir(secondSession);
  await assert.rejects(stage(linked, secondSession, undefined, undefined, undefined, true), /linked or special file/);
});

test('managed Windows games retain private files and Unity preferences without access to the host settings', windowsOnly, async t => {
  const { root } = await fixture(t);
  const install = path.join(root, 'Fixture - 0123abcd');
  await fs.mkdir(install);
  const target = path.join(install, 'Fixture.exe');
  const compiler = path.join(process.env.SystemRoot, 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe');
  await promisify(execFile)(compiler, ['/nologo', '/target:winexe', '/platform:x64', '/r:System.Windows.Forms.dll',
    '/out:' + target, path.join(__dirname, 'fixtures', 'read-only-game.cs')], { windowsHide: true });
  assert.equal((await inspectTarget(target, true)).embeddedIcon, false);
  await fs.writeFile(path.join(install, 'asset.txt'), 'original');
  await Promise.all(['steam_api64.dll', 'unsteam.ini', 'unsteam64.dll', 'unsteam_loader64.exe']
    .map(name => fs.writeFile(path.join(install, name), 'fixture')));
  await fs.writeFile(path.join(root, 'host-private.txt'), 'outside');
  const company = 'PineFixture-' + randomUUID();
  const preferenceParent = 'HKCU\\Software\\AppDataLow\\Software\\' + company;
  const reg = (args) => promisify(execFile)(path.join(process.env.SystemRoot, 'System32', 'reg.exe'), args, { windowsHide: true });
  await reg(['add', preferenceParent + '\\Protected', '/v', 'Canary', '/t', 'REG_SZ', '/d', 'outside', '/f']);
  t.after(() => reg(['delete', preferenceParent, '/f']));
  const unity = path.join(install, 'Fixture_Data');
  await fs.mkdir(unity);
  await Promise.all([
    fs.writeFile(path.join(unity, 'app.info'), company + '\nFixture'),
    fs.writeFile(path.join(unity, 'globalgamemanagers'), ''),
    fs.writeFile(path.join(install, 'UnityPlayer.dll'), '')
  ]);
  const game = { id: 'local-' + await hashExecutable(target), root: install, managedRoot: install, target,
    title: 'Fixture', installSession: 'dl-' + 'a'.repeat(32) };
  const launchErrors = [];
  const sandbox = new WindowsSandbox(root, undefined, ({ message, notice }) => { if (!notice) launchErrors.push(message); });
  for (const count of [1, 2]) {
    assert.equal(await sandbox.launch(game, null, false, '', true), true);
    for (let checks = 0; sandbox.busy && checks < 100; checks++) await new Promise(resolve => setTimeout(resolve, 50));
    assert.equal(sandbox.busy, false);
    const snapshot = await sandbox.storage.latest(game);
    assert.equal(await fs.readFile(path.join(snapshot, 'profile', 'AppData', 'Roaming', 'PineReadOnly', 'count.txt'), 'utf8'), String(count));
    assert.equal(await fs.readFile(path.join(snapshot, 'package', 'AC', 'PineReadOnly', 'progress.txt'), 'utf8'), String(count));
    await assert.rejects(fs.stat(path.join(snapshot, 'profile', 'AppData', 'Local', 'NVIDIA', 'DXCache', 'fixture.cache')), { code: 'ENOENT' });
    assert.ok((await fs.stat(path.join(snapshot, 'unity-preferences.bin'))).size > 0);
    await assert.rejects(reg(['query', preferenceParent + '\\Fixture']));
    assert.match((await reg(['query', preferenceParent + '\\Protected', '/v', 'Canary'])).stdout, /outside/);
    assert.equal(await fs.readFile(path.join(install, 'asset.txt'), 'utf8'), 'original');
    await assert.rejects(fs.stat(path.join(install, 'new.txt')), { code: 'ENOENT' });
  }
  const previous = await sandbox.storage.latest(game);
  await fs.writeFile(path.join(install, 'force-stop.txt'), 'fixture');
  try {
    assert.equal(await sandbox.launch(game, null, false, '', true), true);
    const [session] = await fs.readdir(sandbox.sessions);
    await fs.link(path.join(root, 'host-private.txt'), path.join(sandbox.sessions, session, 'scratch', 'linked-save.txt'));
    assert.equal(await sandbox.stopAndWait(game.id), true);
    assert.equal(sandbox.busy, false);
    assert.deepEqual(launchErrors, []);
    const restored = await sandbox.storage.latest(game);
    const save = path.join('package', 'AC', 'PineReadOnly', 'progress.txt');
    assert.equal(await fs.readFile(path.join(restored, save), 'utf8'), '3');
    assert.equal(await fs.readFile(path.join(previous, save), 'utf8'), '2');
    await assert.rejects(fs.stat(path.join(restored, 'profile', 'linked-save.txt')), { code: 'ENOENT' });
    assert.equal(await fs.readFile(path.join(path.dirname(previous), 'recovery'), 'utf8'), path.basename(previous));
  } finally { await fs.unlink(path.join(install, 'force-stop.txt')); }
  await fs.writeFile(path.join(install, 'relative-save.txt'), 'fixture');
  try {
    for (const count of [4, 5]) {
      assert.equal(await sandbox.launch(game), true);
      for (let checks = 0; sandbox.busy && checks < 100; checks++) await new Promise(resolve => setTimeout(resolve, 50));
      assert.equal(sandbox.busy, false);
      const current = await sandbox.storage.latest(game);
      assert.equal(await fs.readFile(path.join(current, 'changes', 'saves', 'deep', 'checkpoint.bin'), 'utf8'), String(count));
      await assert.rejects(fs.stat(path.join(install, 'saves')), { code: 'ENOENT' });
    }
  } finally { await fs.unlink(path.join(install, 'relative-save.txt')); }
  const beforeCrash = await sandbox.storage.latest(game);
  await fs.writeFile(path.join(install, 'crash-dialog.txt'), 'fixture');
  await assert.rejects(sandbox.launch(game, null, false, '', true), /unhandled exception during startup/);
  for (let checks = 0; sandbox.busy && checks < 100; checks++) await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(await sandbox.storage.latest(game), beforeCrash);
  await fs.unlink(path.join(install, 'crash-dialog.txt'));
  await fs.link(path.join(root, 'host-private.txt'), path.join(install, 'linked.txt'));
  await assert.rejects(sandbox.launch(game, null, false, '', true), /linked or special file/);
  await fs.unlink(path.join(install, 'linked.txt'));
  await promisify(execFile)(path.join(process.env.SystemRoot, 'System32', 'icacls.exe'),
    [path.join(install, 'asset.txt'), '/setintegritylevel', 'L'], { windowsHide: true });
  await assert.rejects(sandbox.launch(game, null, false, '', true), /read-only integrity boundary/);
});

