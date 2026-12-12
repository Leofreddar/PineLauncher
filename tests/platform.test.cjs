const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { inspectTarget, selectSandbox, relativeTarget, localWindowsPath, launcherTarget, requireGameTarget } = require('../src/main/platform.cjs');

const { WindowsSandbox } = require('../src/main/sandbox/windows.cjs');
const { findTargets } = require('../src/main/installation.cjs');

const windowsHost = { platform: 'win32', architecture: 'x64', build: 26100 };
const windowsGame = { platform: 'windows', architecture: 'x64' };

function pe(machine, flags = 2, subsystem = 2) {
  const data = Buffer.alloc(512);
  data.writeUInt16LE(0x5a4d, 0);
  data.writeUInt32LE(64, 0x3c);
  data.writeUInt32LE(0x4550, 64);
  data.writeUInt16LE(machine, 68);
  data.writeUInt16LE(0xf0, 84);
  data.writeUInt16LE(flags, 86);
  data.writeUInt16LE(machine === 0x014c ? 0x10b : 0x20b, 88);
  data.writeUInt16LE(subsystem, 156);
  return data;
}

test('finds the main Windows game and ignores bundled launch helpers', async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'pine-install-target-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  await fs.mkdir(path.join(directory, 'Example_Data'));
  await fs.mkdir(path.join(directory, '_CommonRedist'));
  for (const [file, binary] of [
    ['Example.exe', pe(0x8664)], ['UnityCrashHandler64.exe', pe(0x8664)],
    ['setup.exe', pe(0x8664)], ['Alternative.exe', pe(0x014c)],
    ['ArmOnly.exe', pe(0xaa64)], [path.join('_CommonRedist', 'Other.exe'), pe(0x8664)],
  ]) await fs.writeFile(path.join(directory, file), binary);
  const choices = await findTargets(directory, 'Example (v1.0)', windowsHost);
  assert.deepEqual(choices.map(choice => choice.relative), ['Example.exe', 'Alternative.exe']);
  assert.ok(choices[0].score - choices[1].score >= 4);
});

test('detects native PE executables and foreign binary signatures without executing files', async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'pine-platform-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const cases = [
    ['game x64.exe', pe(0x8664), 'windows', 'x64'],
    ['game x86.exe', pe(0x014c, 2, 3), 'windows', 'x86'],
    ['game arm.exe', pe(0xaa64), 'windows', 'arm64'],
    ['game linux.exe', Buffer.from('7f454c46', 'hex'), 'linux', undefined],
    ['game mac.exe', Buffer.from('feedfacf', 'hex'), 'macos', undefined]
  ];
  for (const [file, bytes, platform, architecture] of cases) {
    const target = path.join(directory, file);
    await fs.writeFile(target, bytes);
    const actual = await inspectTarget(target);
    assert.equal(actual.platform, platform);
    assert.equal(actual.architecture, architecture);
  }
  for (const [file, bytes] of [
    ['library.exe', pe(0x8664, 0x2002)], ['driver.exe', pe(0x8664, 2, 1)],
    ['truncated.exe', pe(0x8664).subarray(0, 95)], ['game.lnk', pe(0x8664)],
    ['fake.exe', Buffer.from('echo hello')], ['invalid.exe', Buffer.alloc(100)]
  ]) {
    const target = path.join(directory, file);
    await fs.writeFile(target, bytes);
    await assert.rejects(inspectTarget(target));
  }
  await assert.rejects(inspectTarget(path.join(directory, 'missing.exe')), /missing/);
});

test('selects one exact adapter and fails closed on other hosts, builds and target formats', () => {
  assert.equal(selectSandbox(windowsHost, windowsGame), 'appcontainer');
  assert.equal(selectSandbox({ ...windowsHost, build: 19045 }, windowsGame), 'appcontainer');
  assert.equal(selectSandbox({ ...windowsHost, build: 22631 }, { ...windowsGame, architecture: 'x86' }), 'appcontainer');
  for (const host of [
    { ...windowsHost, platform: 'darwin' }, { ...windowsHost, platform: 'linux' },
    { ...windowsHost, build: 18363 }, { ...windowsHost, build: NaN }, { ...windowsHost, architecture: 'arm64' }
  ]) assert.throws(() => selectSandbox(host, windowsGame), /Windows 10 22H2/);
  for (const game of [
    { platform: 'linux' }, { platform: 'macos' }, { platform: 'windows', architecture: 'arm64' }
  ]) assert.throws(() => selectSandbox(windowsHost, game), /x86 and x64/);
});

test('rejects PineLauncher itself while accepting a different game executable', () => {
  assert.equal(launcherTarget('C:\\Games\\PINELAUNCHER.EXE'), true);
  assert.equal(launcherTarget(process.execPath), true);
  assert.equal(launcherTarget('C:\\Games\\Example.exe'), false);
  assert.throws(() => requireGameTarget('C:\\Games\\PineLauncher.exe'), /game’s own executable/);
});

test('rejects remote, device, special and escaped paths', () => {
  assert.equal(localWindowsPath('D:\\Games & Apps\\Jack’s Game.exe'), 'D:\\Games & Apps\\Jack’s Game.exe');
  for (const pathname of [
    '\\\\host\\share\\Game', 'C:\\', 'C:\\Games\\..\\Windows', 'D:\\Games\\game.exe:ADS',
    'C:\\Games\\NUL.exe', 'C:\\Games\\Game. ', 'C:\\Games\\a"b', '\\\\?\\C:\\Games\\Game.exe'
  ]) assert.throws(() => localWindowsPath(pathname));
  const root = path.resolve('test-game-path');
  assert.equal(relativeTarget(root, path.join(root, 'bin', 'game.exe')), path.join('bin', 'game.exe'));
  assert.throws(() => relativeTarget(root, path.join(root, '..', 'other.exe')), /contains the executable/);
});

test('prerequisite failure happens before game inspection and launch-copy creation', async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'pine-launch-failure-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const staging = path.join(directory, 'launch-copies');
  const adapter = new WindowsSandbox(staging);
  adapter.verifyHost = async () => { throw new Error('Prerequisite check failed.'); };
  await assert.rejects(adapter.launch({ target: 'this-must-not-be-inspected', sandbox: 'disabled' }), /Prerequisite check failed/);
  await assert.rejects(fs.stat(staging), { code: 'ENOENT' });
});


