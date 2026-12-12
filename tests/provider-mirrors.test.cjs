const test = require('node:test');
const assert = require('node:assert/strict');
const { archiveFilename } = require('../src/main/archive.cjs');
const { buildSources } = require('../src/main/sources/index.cjs');
const { Catalog } = require('../src/main/catalog.cjs');
const settings = require('../sources.json');

test('accepts Ocean attachment names and rejects path separators and Windows device names', () => {
  assert.equal(archiveFilename('_Oceanofgames.com_Example.zip'), '_Oceanofgames.com_Example.zip');
  assert.equal(archiveFilename('_folder\\test.zip'), null);
  assert.equal(archiveFilename('CON.rar'), null);
});

test('IGG groups split parts by mirror in transfer order and ignores mismatched hosts and gaps', () => {
  const igg = buildSources(settings).get('igg');
  const anchor = (part, host = 'bluemediafiles.com') =>
    '<a href="https://' + host + '/url-generator.php?url=fixture' + part + '">Part ' + part + '</a>';
  const html = '<p><b class="uk-heading-bullet">Link GoFile:</b><br>' + anchor(2) + anchor(1) + '</p>' +
    '<p><b>Link MegaUp.net:</b>' + anchor(1) + anchor(3) + '</p>' +
    '<p><b>Link Clicknupload:</b>' + anchor(1, 'example.test') + '</p>';
  const offers = igg.browserOffers(html, igg.config.baseUrl + '/example-free-download.html');
  assert.deepEqual(offers.map(offer => offer.map(part => part.number)), [[1, 2]]);
});

test('SteamUnlocked accepts its current download button and reads the declared release', () => {
  const source = buildSources(settings).get('sunlocked');
  const page = source.config.baseUrl + '/example-free-download/';
  const url = 'https://uploadhaven.com/download/' + 'a'.repeat(32);
  const html = '<h1>Example</h1><a class="sg-download" href="https://example.test/download/' + 'b'.repeat(32) + '">Lookalike</a>' +
    '<a class="sg-download" href="' + url + '"><strong>Download</strong><span>4.88 GB</span></a>' +
    '<button data-post-raw-title="Example Free Download (v1.3.9 &amp; All DLC)"></button>' +
    '<section class="sg-req" aria-labelledby="sg-req-title"><dl><dt>Memory</dt><dd>8 GB</dd></dl></section>';
  assert.equal(source.browserStart(html, page).url, url);
  assert.equal(source.size(html), 4880000000);
  assert.equal(source.release(html), '1.3.9');
  assert.equal(source.readDetails(html, { page }).requirements, 'Memory: 8 GB');
});

test('IGG searches its public results path and keeps themed headlines, genres, and pagination', async () => {
  const requested = [];
  const source = buildSources(settings, async url => {
    requested.push(new URL(url).pathname);
    const body = '<article><h2 class="uk-article-title"><a href="/fixture-free-download.html">Fixture Free Download</a></h2>' +
      '<a href="/action-pcgames-2" rel="category tag">Action</a></article>' +
      '<a class="next page-numbers" href="/search/hollow%20knight/page/2">Next</a>';
    return new Response(body, { headers: { 'content-type': 'text/html' } });
  }).get('igg');
  const first = await source.browse('search', 0, 'hollow knight');
  assert.equal(first.items[0].title, 'Fixture');
  assert.ok(first.items[0].genres.includes('action'));
  assert.equal(first.next, 2);
  await source.browse('search', first.next, 'hollow knight');
  assert.deepEqual(requested, ['/search/hollow%20knight/', '/search/hollow%20knight/page/2/']);
});

test('Popular returns Ocean listings when Ocean is the only selected provider', async () => {
  const catalog = new Catalog(async url => {
    assert.equal(new URL(url).hostname, 'oceanofgames.com');
    return new Response('<!-- post --><div><a href="/fixture-free-download/" rel="bookmark">Fixture Free Download</a></div><!-- /post -->',
      { headers: { 'content-type': 'text/html' } });
  });
  const result = await catalog.page('popular', 0, '', { providers: ['ocean'] });
  assert.deepEqual(result.games.map(game => [game.title, game.providerId]), [['Fixture', 'ocean']]);
});

test('SteamRIP searches its public index and exposes allowlisted mirrors without leaking their URLs into game details', async () => {
  const delivered = [];
  const catalog = new Catalog(async url => {
    delivered.push(String(url));
    return new Response(JSON.stringify({ downloads: [
      { title: 'Fixture', fileSize: '4.6 GB', uploadDate: '2026-01-01', uris: ['https://gofile.io/d/ABC123',
        'https://pixeldrain.com/u/PGf4ZX7y', 'https://lookalike.example/d/ABC123', 'https://gofile.io/d/nope#fragment'] },
      { title: 'Untrusted', uris: ['https://unconfigured.example/download.exe'] }
    ] }), { headers: { 'content-type': 'text/plain' } });
  });
  const first = await catalog.page('search', 0, 'Fixture', { providers: ['steamrip'] });
  const game = first.games[0];
  assert.equal(first.games.length, 1);
  assert.equal(game.downloadSize, 4600000000);
  const source = catalog.sources.get('steamrip');
  assert.deepEqual(delivered, [source.config.feedUrl]);
  const payload = await source.resolvePageAsync(game.page);
  assert.deepEqual(source.browserOffers(payload).map(offer => [offer[0].mirror, offer[0].url]), [
    ['Pixeldrain', 'https://pixeldrain.com/api/file/PGf4ZX7y?download'], ['GoFile', 'https://gofile.io/d/ABC123']
  ]);
  const detail = await catalog.shared('steamrip', new URL(game.page).pathname);
  assert.equal(detail.title, 'Fixture');
  assert.equal(detail.sourceLink, false);
  assert.deepEqual(detail.mirrors, ['Pixeldrain', 'GoFile']);
  assert.equal(JSON.stringify(detail).includes('PGf4ZX7y'), false);
  await assert.rejects(source.resolvePageAsync('https://steamrip.com/not-in-feed/'), /no longer listed/);
});
