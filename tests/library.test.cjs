const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { Catalog, sections, onlineId, artworkUrl, productPage } = require('../src/main/catalog.cjs');
const CATALOG_ORIGIN = require('../sources.json').find(source => source.id === 'sunlocked').baseUrl;
const { Library } = require('../src/main/library.cjs');
const { linkFor, sharedGame, catalogLink } = require('../src/main/share.cjs');
const { imageExtension } = require('../src/main/import.cjs');

const steamEntry = { id: 'steam-123', title: 'Saved from Steam', cover: '' };

test('library persists local games and explicit saves, and ignores old sample entries and policy fields', async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'pine-library-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const library = new Library(directory);
  await library.load();
  const id = 'local-' + 'a'.repeat(64);
  const updatedId = 'local-' + 'b'.repeat(64);
  const existing = { id, title: 'This Game', target: 'C:\\Games\\Game.exe', root: 'C:\\Games', architecture: 'x64', art: '' };
  await Promise.all([library.import(existing), library.setSaved(steamEntry, true)]);
  const originalDate = library.find(id).added;
  await library.import({ ...existing, id: updatedId, title: 'This Game Updated' });
  await assert.rejects(library.import({ ...existing, id: updatedId, target: 'C:\\Other\\Game.exe' }), /already in your library/);
  const persisted = JSON.parse(await fs.readFile(library.file, 'utf8'));
  persisted.local[0].sandbox = { Networking: 'Enable' };
  persisted.saved.push('sample-obsolete');
  await fs.writeFile(library.file, JSON.stringify(persisted));
  const reloaded = new Library(directory);
  await reloaded.load();
  assert.deepEqual(reloaded.snapshot().saved, [steamEntry]);
  assert.equal(reloaded.find(id), undefined);
  assert.equal(reloaded.find(updatedId).title, 'This Game Updated');
  assert.equal(reloaded.find(updatedId).added, originalDate);
  assert.equal(reloaded.find(updatedId).sandbox, undefined);
});

test('installation replaces its saved Browse entry and later saves cannot duplicate it', async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'pine-library-install-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const library = new Library(directory);
  await library.load();
  const saved = { id: 'web-' + 'a'.repeat(64), page: 'https://example.test/a/', title: 'Game', cover: '' };
  const game = { id: 'local-' + 'b'.repeat(64), catalogId: saved.id, title: saved.title, target: 'game.exe', root: 'games' };
  await library.setSaved(saved, true);
  assert.equal(library.snapshot().saved.length, 1);
  await library.install(game);
  await library.setSaved(saved, true);
  assert.equal(library.snapshot().local.length, 1);
  assert.deepEqual(library.snapshot().saved, []);
  const persisted = JSON.parse(await fs.readFile(library.file, 'utf8'));
  persisted.saved.push(saved);
  await fs.writeFile(library.file, JSON.stringify(persisted));
  await library.load();
  assert.deepEqual(library.snapshot().saved, []);
});

test('share links are canonical and reject launch targets, extra arguments, and sample identities', () => {
  const local = 'local-' + 'a'.repeat(64);
  assert.equal(sharedGame(linkFor(local)), local);
  assert.equal(sharedGame('pinelauncher://' + local + '/'), local);
  assert.equal(linkFor('steam-730'), 'https://store.steampowered.com/app/730/');
  for (const value of [
    'pinelauncher:C:\\Game.exe', 'pinelauncher:' + local + '?play=1', 'pinelauncher:sample-obsolete',
    'pinelauncher:' + local + '#run', 'pinelauncher:' + local + '%20--play', null
  ]) assert.equal(sharedGame(value), null);
  assert.throws(() => linkFor('C:\\Game.exe'));
});

test('only the designated raster formats are accepted for covers', () => {
  assert.equal(imageExtension(Buffer.from('89504e470d0a1a0a', 'hex')), 'png');
  assert.equal(imageExtension(Buffer.from('ffd8ff', 'hex')), 'jpg');
  assert.equal(imageExtension(Buffer.from('RIFF1234WEBP')), 'webp');
  assert.throws(() => imageExtension(Buffer.from('<svg></svg>')), /PNG, JPEG or WebP/);
});

const html = '<article><a class="cover-item-link" href="/fixture-free-download/?session=123">' +
  '<img src="/wp-content/uploads/cover.jpg"><h2 class="cover-item-title">Game &amp; Co.</h2></a></article>' +
  '<a class="cover-item-link" href="https://example.com/fixture-free-download/">Another site</a>' +
  '<a class="cover-item-link" href="/example.zip">Archive</a>' +
  '<a class="next page-numbers" href="/most-downloaded/page/2/">Next</a>';

test('Browse reads listing metadata without exposing scripts, remote redirects, or archive links', async () => {
  let requested;
  const catalog = new Catalog(async (url, opts) => {
    requested = new URL(url);
    assert.equal(opts.redirect, 'manual');
    const body = requested.pathname === '/fixture-free-download/' ?
      '<div class="su-overview-body"><p>Fixture description.</p></div>' +
      '<section class="su-section-sysreq"><ul><li>RAM 8 GB</li></ul></section>' +
      '<section class="su-section-screenshots"><img src="/wp-content/uploads/one.jpg"></section>' +
      '<a class="su-dl-primary" href="https://example.com/file.zip">Download</a>' : html;
    return new Response(body, { headers: { 'content-type': 'text/html' } });
  });
  assert.equal(sections.length, 7);
  const data = await catalog.page('popular', 0, '', { providers: ['sunlocked'] });
  assert.equal(requested.origin, new URL(CATALOG_ORIGIN).origin);
  assert.equal(requested.pathname, '/most-downloaded/');
  assert.equal(data.games.length, 1);
  const game = data.games[0];
  assert.equal(game.title, 'Game & Co.');
  assert.equal(data.next, 2);
  assert.match(game.id, onlineId);
  const page = new URL('/fixture-free-download/', CATALOG_ORIGIN).href;
  assert.equal(productPage(game), page);
  const link = linkFor(game.id, game);
  assert.match(link, /^pinelauncher:\/\/catalog\/sunlocked\//);
  assert.equal(sharedGame(link), link);
  const incoming = catalogLink(link);
  const fresh = new Catalog(async () => new Response('<h1>Linked Game Free Download</h1>',
    { headers: { 'content-type': 'text/html' } }));
  const linked = await fresh.shared(incoming.providerId, incoming.pathname);
  assert.equal(linked.id, game.id);
  assert.equal(linked.title, 'Linked Game');
  assert.equal(catalogLink('pinelauncher://catalog/sunlocked/' + Buffer.from('//example.com').toString('base64url')), null);
  assert.throws(() => linkFor(game.id, { ...game, page: 'https://example.com/fixture-free-download/' }));
  assert.equal(artworkUrl('https://example.com/wp-content/uploads/cover.jpg'), '');
  assert.equal(artworkUrl('/wp-content/uploads/archive.zip'), '');
  assert.equal(catalog.find(game.id).origin, 'web');
  assert.deepEqual(await catalog.page('search'), { games: [], next: null });
  const details = await catalog.detail(game);
  assert.equal(details.description, 'Fixture description.');
  assert.equal(details.requirements, 'RAM 8 GB');
  assert.equal(details.screenshots.length, 1);
  assert.ok(!JSON.stringify(details).includes('example.com/file.zip'));
  await catalog.page('popular', 2, '', { providers: ['sunlocked'] });
  assert.equal(requested.pathname, '/most-downloaded/page/2/');
  const unavailable = new Catalog(() => Promise.resolve(new Response(null, { status: 503 })));
  await assert.rejects(unavailable.page('popular'), /did not return a readable listing/);
});


