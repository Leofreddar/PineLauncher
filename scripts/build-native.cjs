const path = require('node:path');
const { spawnSync } = require('node:child_process');

const compiler = path.join(process.env.SystemRoot || 'C:\\Windows', 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe');
const native = path.join(__dirname, '..', 'native');
const build = spawnSync(compiler, ['/nologo', '/target:exe', '/platform:x64', '/optimize+',
  '/out:' + path.join(native, 'PineRunner.exe'), path.join(native, 'PineRunner.cs'), path.join(native, 'GameStorage.cs'),
  path.join(native, 'UnityPreferences.cs'), path.join(native, 'FullscreenCursor.cs')], { stdio: 'inherit' });
if (build.error) console.error(build.error.message);
process.exitCode = build.status ?? 1;
