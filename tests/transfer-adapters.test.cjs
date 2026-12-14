const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { Readable } = require('node:stream');
const { megaLink, downloadMega } = require('../src/main/mega-download.cjs');
const { torrentLink, downloadTorrent, peerProgress, torrentArguments } = require('../src/main/torrent-download.cjs');
const { buildSources } = require('../src/main/sources/index.cjs');
const { httpAddress } = require('../src/main/sources/resolver.cjs');
const { browserArchiveAddress } = require('../src/main/browser-transfer.cjs');
const { DownloadQueue } = require('../src/main/download.cjs');
const { MirrorUnavailableError } = require('../src/main/mirror-availability.cjs');
const settings = require('../sources.json');

test('a live mirror wins while the torrent waits and a Windows security block preserves the archive', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'pine-mirror-probe-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const archiver = path.join(root, '7z.exe');
  await fs.writeFile(archiver, 'fixture');
  const offers = [
    [{ url: 'https://torrent.example.org/game', method: 'GET', mirror: 'Torrent', transfer: 'torrent' }],
    [{ url: 'https://gone.example.org/game', method: 'GET', mirror: 'Removed' }],
    [{ url: 'https://available.example.org/game', method: 'GET', mirror: 'Available' }]
  ];
  const observed = [];
  let torrentCancelled = false;
  let concurrency;
  const ready = new Promise(resolve => { concurrency = resolve; });
  let downloaded;
  const queue = new DownloadQueue(path.join(root, 'downloads'), archiver, {
    async verifyHost() {}, async verifyFolder() {},
    async tool(_session, _binary, args, _signal, progress) {
      progress(42);
      if (args[0] === 'x') throw new Error('0x800700E1');
    }
  }, undefined, async ({ start, directory, control, report }) => {
    observed.push(start.mirror);
    if (observed.length === 3) concurrency();
    if (start.mirror === 'Removed') throw new MirrorUnavailableError(410);
    if (start.transfer === 'torrent') {
      await new Promise(resolve => control.signal.addEventListener('abort', resolve, { once: true }));
      torrentCancelled = true;
      control.signal.throwIfAborted();
    }
    assert.equal(start.mirror, 'Available');
    await ready;
    report({ overallBytes: 1 });
    downloaded = path.join(directory, 'fixture.zip');
    await fs.writeFile(downloaded, 'archive');
    return [{ name: 'fixture.zip', bytes: 7 }];
  });
  const updates = [];
  await assert.rejects(queue.download({ id: 'web-' + 'a'.repeat(64), page: 'https://catalog.example.org/game' }, {
    id: 'fixture', resolvePageAsync: async () => '', browserOffers: () => offers, extractPartsAsync: async () => []
  }, undefined, event => updates.push([event.phase, event.operationPercent])), /Windows security blocked a file/);
  assert.equal(await fs.readFile(downloaded, 'utf8'), 'archive');
  assert.equal(torrentCancelled, true);
  assert.ok(updates.some(([phase, percent]) => phase === 'checking' && percent === 42));
  assert.ok(updates.some(([phase, percent]) => phase === 'extracting' && percent === 42));
});

test('IGG preserves the selected Drive file ID and ignores closed legacy hosts', () => {
  const source = buildSources(settings).get('igg');
  const id = 'aBC_1234567890';
  const page = 'https://igg-games.com/game-free-download.html';
  const html = '<p><b>Link Google Drive:</b><a href="https://drive.google.com/file/d/' + id + '/view">Download HERE</a></p>' +
    '<p><b>Link Uptobox:</b><a href="https://bluemediafiles.com/url-generator.php?url=old">Download HERE</a></p>';
  const [[offer]] = source.browserOffers(html, page);
  assert.equal(source.browserOffers(html, page).length, 1);
  assert.equal(offer.url, 'https://drive.google.com/uc?id=' + id + '&export=download');
  const delivery = 'https://drive.usercontent.google.com/download?id=';
  assert.equal(browserArchiveAddress(source, new URL(delivery + id), offer), true);
  assert.equal(browserArchiveAddress(source, new URL(delivery + id + '&id=other'), offer), false);
  assert.equal(browserArchiveAddress(source, new URL(delivery + 'other'), offer), false);
});

test('BuzzHeavier accepts each verified delivery server for the selected file only', () => {
  const source = buildSources(settings).get('steamrip');
  const start = { url: 'https://bzzhr.to/abcdefghijkl/' };
  for (const host of ['dl.xh.ax', 'xh.ax.bzzhr.to', 'ts.bzzhr.to', 'fafda.to', 'fetchrr.io.bzzhr.to', 'dl.fetchrr.io']) {
    assert.equal(browserArchiveAddress(source, new URL(`https://${host}/d/abcdefghijkl?v=signed`), start), true);
    assert.equal(browserArchiveAddress(source, new URL(`https://${host}/d/zyxwvutsrqpo?v=signed`), start), false);
    assert.equal(browserArchiveAddress(source, new URL(`https://${host}/unrelated.zip`), start), false);
  }
  assert.equal(browserArchiveAddress(source, new URL('https://dl.xh.ax.example.test/d/abcdefghijkl'), start), false);
  assert.equal(browserArchiveAddress(source, new URL('https://fetchrr.io.bzzhr.to.evil.test/d/abcdefghijkl?v=signed'), start), false);
  assert.equal(browserArchiveAddress(source, new URL('https://dl.fetchrr.io/d/abcdefghijkl?v=signed'), { url: 'https://bzzhr.co/abcdefghijkl' }), true);
  assert.equal(browserArchiveAddress(source, new URL('https://dl.xh.ax/d/abcdefghijkl'), { url: 'https://megadb.net/abcdefghijkl' }), false);
  assert.equal(browserArchiveAddress(source, new URL('https://a-7.1fichier.com/abcdefghijkl'), start), true);
});

test('MEGA normalizes escaped public keys, validates the file, and reuses a complete verified archive', async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'pine-mega-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const url = 'https://mega.nz/file/FILE1234#' + 'a'.repeat(43);
  assert.equal(megaLink(url.replace('#', '%23')), url);
  assert.equal(megaLink('https://mega.nz/#!FILE1234!' + 'a'.repeat(43)), url);
  assert.equal(megaLink('https://mega.co.nz/#!FILE1234!' + 'a'.repeat(43)), url);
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

test('torrent links accept a hybrid v1 swarm and its base32 equivalent, while preserving only tracker endpoints', () => {
  const magnet = 'magnet:?xt=urn:btih:000102030405060708090a0b0c0d0e0f10111213';
  const hybrid = '&xt=urn:btmh:1220' + 'a'.repeat(64);
  const base32 = 'magnet:?xt=urn:btih:AAAQEAYEAUDAOCAJBIFQYDIOB4IBCEQT';
  const trackers = ['udp://tracker.example.org:6970/announce', 'https://other.example.org/announce']
    .map(url => '&tr=' + encodeURIComponent(url)).join('');
  assert.equal(torrentLink(base32 + hybrid + '&' + magnet.split('?')[1] + trackers), magnet + trackers);
  assert.equal(torrentLink('magnet:?' + hybrid.slice(1)), '');
  assert.equal(torrentLink(magnet + '&xt=urn:btih:' + 'b'.repeat(40) + hybrid), '');
});

test('torrent progress reads exact sizes and peer count with aria2’s default units and raw bytes', () => {
  assert.deepEqual(peerProgress('[#da39a7 524288B/2097152B(25%) CN:3 SD:1 DL:131072B ETA:12s]'),
    { bytes: 524288, total: 2097152, speed: 131072, peers: 3 });
  assert.deepEqual(peerProgress('[#da39a7 128KiB/2MiB(6%) CN:1 SD:1 DL:0B]'),
    { bytes: 131072, total: 2097152, speed: 0, peers: 1 });
  assert.equal(peerProgress('Download complete: [MEMORY][METADATA]abc'), null);
  const args = torrentArguments('files', 'transfer', false, { network: [
    { family: 'IPv6', address: 'fe80::1234', internal: false },
    { family: 'IPv6', address: '2001:db8::1', internal: false }
  ] });
  assert.ok(args.includes('--dht-listen-addr6=2001:db8::1'));
  assert.ok(args.includes('--enable-peer-exchange=true') && args.includes('--seed-time=0') && args.includes('--enable-rpc=false'));
  assert.ok(torrentArguments('files', 'transfer', false, {}).includes('--enable-dht6=false'));
});
