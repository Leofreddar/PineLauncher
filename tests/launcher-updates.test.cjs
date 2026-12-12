const test = require('node:test');
const assert = require('node:assert/strict');
const { LauncherUpdates } = require('../src/main/launcher-updates.cjs');

const repo = 'https://github.com/Leofreddar/PineLauncher';
const stable = {
  tag_name: 'v1.1.0', html_url: repo + '/releases/tag/v1.1.0', draft: false, prerelease: false,
  assets: [{ state: 'uploaded', name: 'PineLauncher-Setup.exe', size: 1024, digest: 'sha256:' + 'a'.repeat(64),
    browser_download_url: repo + '/releases/download/v1.1.0/PineLauncher-Setup.exe' }]
};

test('only opens a newer stable GitHub release with a published installer', async () => {
  let release = stable;
  const updates = new LauncherUpdates('1.0.0', async (url, options) => {
    assert.equal(url, 'https://api.github.com/repos/Leofreddar/PineLauncher/releases/latest');
    assert.equal(options.redirect, 'error');
    return release ? Response.json(release) : new Response(null, { status: 404 });
  });
  assert.throws(() => updates.url('1.1.0'));
  assert.deepEqual(await updates.check(), { version: '1.1.0', url: stable.html_url });
  assert.equal(updates.url('1.1.0'), stable.html_url);
  for (const candidate of [{ ...stable, prerelease: true }, { ...stable, html_url: 'https://example.test/' },
    { ...stable, assets: [{ ...stable.assets[0], digest: '' }] }, { ...stable, assets: {} }, null]) {
    release = candidate;
    assert.equal(await updates.check(), null);
    assert.throws(() => updates.url('1.1.0'));
  }
});
