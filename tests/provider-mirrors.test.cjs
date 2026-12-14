const test = require('node:test');
const assert = require('node:assert/strict');
const { archiveFilename } = require('../src/main/archive.cjs');
const { buildSources } = require('../src/main/sources/index.cjs');
const { Catalog } = require('../src/main/catalog.cjs');
const { MirrorUnavailableError, checkMultipart } = require('../src/main/mirror-availability.cjs');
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
    '<p><b>Link GoFile:</b><a href="https://gofile.io/d/Full123">Download</a></p>' +
    '<p><b>Link MegaUp.net:</b>' + anchor(1) + anchor(3) + '</p>' +
    '<p><b>Link Clicknupload:</b>' + anchor(1, 'example.test') + '</p>';
  const offers = igg.browserOffers(html, igg.config.baseUrl + '/example-free-download.html');
  assert.deepEqual(offers.map(offer => offer.map(part => part.number)), [[1, 2], [0]]);
});

test('Multipart preflight stops before transferring bytes when a later part is unavailable', async () => {
  const checked = [];
  let interrupted = false;
  await assert.rejects(checkMultipart([1, 2, 3, 4].map(number => ({ number })), async (part, signal) => {
    checked.push(part.number);
    if (part.number === 3) throw new MirrorUnavailableError(410);
    return new Promise(resolve => signal.addEventListener('abort', () => { interrupted = true; resolve(); }));
  }), /Part 3 is unavailable.*410/);
  assert.deepEqual(checked, [1, 2, 3]);
  assert.equal(interrupted, true);
  await checkMultipart([{ number: 1 }], async () => { throw new Error('The host is slow'); });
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

test('SteamRIP excludes unconfirmed feed entries and keeps the exact source available when post details fail', async () => {
  const delivered = [];
  const catalog = new Catalog(async url => {
    delivered.push(String(url));
    const address = new URL(url);
    if (address.pathname === '/games-list-page/') return new Response(
      '<li class="az-list-item"><a href="/fixture-free-download/">Fixture Free Download</a></li>',
      { headers: { 'Content-Type': 'text/html' } });
    if (address.hostname === 'steamrip.com') return new Response(null, { status: 404 });
    const cdn = 'https://shared.akamai.steamstatic.com/store_item_assets/steam/apps/678/';
    if (address.pathname === '/api/storesearch/') return Response.json({ items: [
      { type: 'app', id: 678, name: 'Fixture', tiny_image: cdn + 'capsule_231x87.jpg' },
      { type: 'app', id: 679, name: 'Fixture Soundtrack', tiny_image: cdn + 'incorrect.jpg' }
    ] });
    if (address.pathname === '/api/appdetails') return Response.json({ 678: { data: {
      type: 'game', name: 'Fixture', header_image: cdn + 'header.jpg',
      short_description: '<p>A test description.</p>', pc_requirements: { minimum: '<ul><li>Memory: 8 GB</li></ul>' },
      screenshots: [{ path_full: cdn + 'shot.jpg' }]
    } } });
    if (address.pathname === '/search/') return new Response('<a class="search_result_row" href="https://store.steampowered.com/app/678/Fixture/">' +
      '<img src="' + cdn + 'capsule_231x87.jpg"><span class="title">Fixture</span></a>', { headers: { 'content-type': 'text/html' } });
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
  assert.ok(delivered.includes(source.config.feedUrl));
  assert.ok(delivered.includes('https://steamrip.com/games-list-page/'));
  const payload = await source.resolvePageAsync(game.page);
  assert.deepEqual(source.browserOffers(payload).map(offer => [offer[0].mirror, offer[0].url]), [
    ['Pixeldrain', 'https://pixeldrain.com/api/file/PGf4ZX7y?download'], ['GoFile', 'https://gofile.io/d/ABC123']
  ]);
  const detail = await catalog.shared('steamrip', new URL(game.page).pathname);
  assert.equal(detail.title, 'Fixture');
  assert.equal(source.externalPage(detail), 'https://steamrip.com/fixture-free-download/');
  assert.equal(detail.description, 'A test description.');
  assert.equal(detail.requirements, 'Memory: 8 GB');
  assert.ok(detail.icon.endsWith('capsule_231x87.jpg'));
  assert.ok(detail.screenshots[0].endsWith('shot.jpg'));
  assert.equal(detail.metadataProvider, 'Steam');
  const popular = await catalog.page('popular', 0, '', { providers: ['steamrip'] });
  assert.ok(popular.games.some(item => item.title === 'Fixture'));
  const { games: untrusted } = await catalog.page('search', 0, 'Untrusted', { providers: ['steamrip'] });
  assert.deepEqual(untrusted, []);
  assert.deepEqual(detail.mirrors, ['Pixeldrain', 'GoFile']);
  assert.equal(JSON.stringify(detail).includes('PGf4ZX7y'), false);
  await assert.rejects(source.resolvePageAsync('https://steamrip.com/not-in-feed/'), /no longer listed/);
});

test('SteamRIP searches the live site and reads its exact post, current mirrors and full-size artwork', async () => {
  const root = 'https://steamrip.com';
  const post = root + '/cat-goes-fishing-free-download-s1/';
  const artwork = root + '/wp-content/uploads/';
  const delivered = [];
  const html = value => new Response(value, { headers: { 'Content-Type': 'text/html' } });
  const catalog = new Catalog(async raw => {
    delivered.push(raw);
    const url = new URL(raw);
    if (url.hostname === 'raw.githubusercontent.com') return Response.json({ downloads: [
      { title: 'Cat Goes Fishing', uris: ['https://gofile.io/d/Stale'], fileSize: '10 MB' }
    ] });
    if (url.searchParams.get('s') === 'cat goes fishing') return html(
      '<div class="slide lazyload" data-back="' + artwork + 'portrait.jpg">' +
      '<a class="all-over-thumb-link" href="cat-goes-fishing-free-download-s1/"><span>Cat Goes Fishing Free Download (Build 1)</span></a>' +
      '<div><div><h2 class="thumb-title"><a href="cat-goes-fishing-free-download-s1/">Cat Goes Fishing</a></h2></div>' +
      '<h2 class="the-post-title"><span class="game-meta-line">2015 | 55&nbsp;MB</span>Cat Goes Fishing</h2></div></div></div>');
    if (raw === post) return html('<meta property="og:image" content="' + artwork + 'hero.jpg">' +
      '<h1>Cat Goes Fishing Free Download (Build 1)</h1><div class="entry-content entry"><h2>Direct download</h2>' +
      '<p>Start on an island with a fishing rod and discover the ocean.</p><h4><span>Screenshots</span></h4>' +
      '<a href="' + artwork + 'screenshot.jpg"><img data-src="' + artwork + 'screenshot-300x180.jpg"></a>' +
      '<h4><span>System Requirements</span></h4><ul><li>Memory: 1 GB</li></ul>' +
      '<h4>Game Info</h4><p><strong>Game Size:</strong> 55 MB</p>' +
      '<a href="//bzzhr.to/abcdefghijkl">Download here</a><a href="https://megadb.net/abcdef">Download here</a>' +
      '<a href="https://itsfileditchfiles.st/charlie21/0123456789abcdef/Example.rar">Download here</a>' +
      '<a href="https://fileditchfiles.me/file.php?f=alpha3/0123456789abcdef/Example.rar">FileDitch mirror</a>' +
      '<a href="https://fileditchfiles.me/file.php?f=../../Example.rar">Invalid file path</a>' +
      '<a href="https://unconfigured.example/download">Untrusted</a><div id="post-extra-info">ignored</div>');
    throw new Error('Unexpected request');
  });
  const { games } = await catalog.page('search', 0, 'cat goes fishing', { providers: ['steamrip'] });
  assert.equal(games.length, 1);
  assert.match(games[0].page, /\/entry-/);
  assert.equal(games[0].cover, artwork + 'portrait.jpg');
  const detail = await catalog.detail(games[0]);
  assert.equal(detail.sourceUrl, post);
  assert.equal(detail.downloadSize, 55000000);
  assert.match(detail.description, /discover the ocean/);
  assert.equal(detail.requirements, 'Memory: 1 GB');
  assert.equal(detail.icon, artwork + 'portrait.jpg');
  assert.deepEqual(detail.screenshots, [artwork + 'screenshot.jpg']);
  assert.deepEqual(detail.mirrors, ['BuzzHeavier', 'MegaDB', 'FileDitch']);
  const provider = catalog.sources.get('steamrip');
  const payload = await provider.resolvePageAsync(games[0].page);
  assert.equal(provider.browserOffers(payload).filter(([offer]) => offer.mirror === 'FileDitch').length, 2);
  assert.ok(delivered.includes(root + '/?s=cat+goes+fishing'));
  assert.doesNotMatch(JSON.stringify(detail), /abcdefghijkl|Stale/);
});

test('FileDitch checks the official file-status endpoint and distinguishes removed files from unknown responses', async () => {
  const source = buildSources(settings, async (url, options) => {
    assert.equal(options.headers.Accept, 'application/json');
    assert.equal(new URL(url).pathname, '/api/charlie21/0123456789abcdef/Example.rar');
    return Response.json({ status: new URL(url).hostname === 'fileditchfiles.st' ? false : null });
  }).get('steamrip');
  const check = host => source.checkAvailability({ url: 'https://' + host + '/charlie21/0123456789abcdef/Example.rar' }, 'https://steamrip.com/');
  assert.equal(await check('fileditchfiles.st'), false);
  assert.equal(await check('itsfileditchfiles.st'), null);
});
