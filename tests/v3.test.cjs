const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { buildSources } = require('../src/main/sources/index.cjs');
const { downloadPart } = require('../src/main/download.cjs');
const { Library } = require('../src/main/library.cjs');
const { inspectGame, selectSandbox } = require('../src/main/platform.cjs');

const config = { id: 'custom', enabled: true, displayName: 'Fixture',
  baseUrl: 'http://127.0.0.1:8080', hosts: [], fragmentPath: '/fragment' };
const html = value => new Response(value, { headers: { 'Content-Type': 'text/html' } });

test('SteamUnlocked selects its provider download button and ignores lookalike anchors', () => {
  const source = buildSources(require('../sources.json')).get('sunlocked');
  const page = source.config.baseUrl + '/test-free-download/';
  const offer = 'https://' + source.config.hosts[0] + '/download/' + 'a'.repeat(32);
  const listings = '<a class="su-dl-primary" href="https://other.invalid/download/' + 'a'.repeat(32) + '">Ad</a>' +
    '<a class="su-dl-primary" href="' + offer + '">Download</a>';
  assert.deepEqual(source.browserStart(listings, page), { url: offer, method: 'GET', mirror: 'UploadHaven', timeout: 90000 });
  assert.equal(source.browserStart('<a class="su-dl-primary" href="/download/no-token">Invalid</a>', page), undefined);
  assert.match(source.browserSteps[0].button, /\.ready/);
  assert.equal(source.browserSteps[0].countdown, '#form-download .download-timer-seconds');
});

test('shared resolver follows a custom JSON fragment and checked redirect, skips loops, and orders parts', async () => {
  const calls = [];
  const sources = buildSources([config], async (url, opts) => {
    calls.push(url);
    assert.equal(opts.redirect, 'manual');
    assert.match(opts.headers['User-Agent'], /Chrome\//);
    const target = new URL(url);
    if (target.pathname === '/fragment') return Response.json({
      html: '<a rel="continue" href="/hop">Continue</a><a href="/game?server=1">Continue</a>'
    });
    if (target.pathname === '/hop') return new Response(null, { status: 302, headers: { Location: '/test.part02.rar' } });
    return html('<a href="/fragment">Continue</a><a href="/test.part01.rar">Part one</a>' +
      '<a href="/game?server=1">Continue</a><a href="https://blocked.invalid/test.part99.rar">Other site</a>');
  });
  const reader = sources.get('custom');
  const page = config.baseUrl + '/game';
  const parts = await reader.extractPartsAsync(await reader.resolvePageAsync(page), page);
  assert.deepEqual(parts.map(item => item.number), [1,2]);
  assert.equal(calls.filter(url => url.endsWith('/fragment')).length, 1);
  assert.equal(calls.some(url => url.includes('blocked.invalid')), false);
});

test('a strong validator resumes a partial part and atomically promotes the full content', async t => {
  const folder = await fs.mkdtemp(path.join(os.tmpdir(), 'pine-resume-'));
  t.after(() => fs.rm(folder, { recursive: true, force: true }));
  const part = { name: 'fixture.zip', url: config.baseUrl + '/fixture.zip', size: 6 };
  const partial = path.join(folder, 'fixture.zip.part');
  await fs.writeFile(partial, 'abc');
  await fs.writeFile(partial + '.json', JSON.stringify({ etag: '"fixture"', url: part.url }));
  const source = { async downloadPartAsync(_part, _page, options) {
    assert.equal(options.headers.Range, 'bytes=3-');
    assert.equal(options.headers['If-Range'], '"fixture"');
    return new Response('def', { status: 206, headers: {
      'Content-Range': 'bytes 3-5/6', ETag: '"fixture"', 'Content-Type': 'application/zip'
    } });
  } };
  assert.equal(await downloadPart(source, part, config.baseUrl, folder, () => {}), 6);
  assert.equal(await fs.readFile(path.join(folder, part.name), 'utf8'), 'abcdef');
  await assert.rejects(fs.stat(partial), { code: 'ENOENT' });
});

test('library updates and moves persist while removing entries keeps original files', async t => {
  const folder = await fs.mkdtemp(path.join(os.tmpdir(), 'pine-meta-'));
  t.after(() => fs.rm(folder, { recursive: true, force: true }));
  const library = new Library(folder);
  await library.load();
  const target = path.join(folder, 'fixture.bat');
  await fs.writeFile(target, 'ECHO PINE');
  const id = 'local-' + 'a'.repeat(64);
  await library.import({ id, title: 'Fixture', target, root: folder, architecture: 'x86' });
  await library.category('create', '', 'Adventure', 'swords');
  const [category] = library.snapshot().categories;
  await library.move(id, category.id, '');
  await library.edit(id, { description: 'Updated', requirements: 'RAM 8 GiB' });
  await library.load();
  assert.equal(library.find(id).category, category.id);
  assert.equal(library.find(id).description, 'Updated');
  assert.equal(library.find(id).requirements, 'RAM 8 GiB');
  await library.remove(id);
  assert.equal(await fs.readFile(target, 'utf8'), 'ECHO PINE');
});

test('DOS batch, missing CUE tracks and unsupported formats are distinguished', async t => {
  const folder = await fs.mkdtemp(path.join(os.tmpdir(), 'pine-format-'));
  t.after(() => fs.rm(folder, { recursive: true, force: true }));
  const batch = path.join(folder, 'HELLO.BAT');
  await fs.writeFile(batch, 'ECHO PINE');
  assert.equal(selectSandbox({ platform: 'win32', architecture: 'x64', build: 26100 }, await inspectGame(batch)), 'dosbox');
  const cue = path.join(folder, 'TEST.CUE');
  await fs.writeFile(cue, 'FILE "missing.bin" BINARY\n');
  await assert.rejects(inspectGame(cue), /each track/);
  await assert.rejects(inspectGame(path.join(folder, 'unknown.sh')), /Unsupported game format/);
});

