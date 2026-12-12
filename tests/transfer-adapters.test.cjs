const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { Readable } = require('node:stream');
const { megaLink, downloadMega } = require('../src/main/mega-download.cjs');
const { torrentLink, downloadTorrent } = require('../src/main/torrent-download.cjs');
const { buildSources } = require('../src/main/sources/index.cjs');
const { httpAddress } = require('../src/main/sources/resolver.cjs');
const settings = require('../sources.json');

test('MEGA normalizes escaped public keys, validates the file, and reuses a complete verified archive', async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'pine-mega-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const url = 'https://mega.nz/file/FILE1234#' + 'a'.repeat(43);
  assert.equal(megaLink(url.replace('#', '%23')), url);
  assert.equal(megaLink(url.replace('mega.nz', 'mega.nz.example.test')), '');
  const bytes = Buffer.from('archive');
  const progress = [];
  const options = { directory, space: 1024n, report: state => progress.push(state) };
  const open = value => {
    assert.equal(value, url);
    return { async loadAttributes() {}, size: bytes.length, name: 'game.zip',
      download({ forceHttps }) { assert.ok(forceHttps); return Readable.from([bytes]); } };
  };
  await assert.rejects(downloadMega(url, { ...options, space: 3n }, open), /Free disk space/);
  await downloadMega(url, options, open);
  assert.deepEqual(await fs.readFile(path.join(directory, 'game.zip')), bytes);
  assert.equal(progress.at(-1).overallBytes, bytes.length);
  const parts = await downloadMega(url, options, value => ({ ...open(value), download() { assert.fail('cache missed'); } }));
  assert.equal(parts[0].name, 'game.zip');
});

test('IGG exposes a distinct torrent choice and rejects malformed magnet targets', async () => {
  const igg = buildSources(settings).get('igg');
  const listing = '<a href="https://pcgamestorrents.com/test.html">Test Torrent Link</a>';
  const [offer] = igg.browserOffers(listing, 'https://igg-games.com/test-free-download.html');
  assert.equal(offer[0].mirror, 'Torrent');
  assert.equal(offer[0].transfer, 'torrent');
  assert.equal(torrentLink('magnet:?xt=invalid'), '');
  assert.equal(torrentLink('https://example.test/fixture.torrent'), '');
  const magnet = 'magnet:?xt=urn:btih:' + 'a'.repeat(40);
  const portal = 'https://magnet.urlbluemedia.shop/url-generator.php?url=' + 'a'.repeat(3900);
  assert.equal(httpAddress(portal, 'https://igg-games.com/'), null);
  assert.equal(httpAddress(portal, 'https://igg-games.com/', 8192)?.href, portal);
  assert.equal(torrentLink(magnet), magnet);
  const tracker = encodeURIComponent('udp://tracker.example.org:80/announce');
  assert.equal(torrentLink(magnet + '&tr=' + tracker + '&tr=http://127.0.0.1&ws=https://example.org/run'),
    magnet + '&tr=' + tracker);
  assert.equal(torrentLink(magnet + '&xt=urn:btih:' + 'b'.repeat(40)), '');
  await assert.rejects(downloadTorrent(null, magnet, {}), /complete Windows build/);
});
