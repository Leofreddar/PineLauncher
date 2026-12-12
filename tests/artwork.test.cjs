const test = require('node:test');
const assert = require('node:assert/strict');
const { buildSources } = require('../src/main/sources/index.cjs');

test('SteamUnlocked exposes lazy artwork and both screenshots without loading scripts', async () => {
  const image = (name, width) => 'https://steamunlocked.org/wp-content/uploads/2026/01/' + name + (width ? '-' + width + 'x100' : '') + '.jpg';
  const game = 'https://steamunlocked.org/fixture-free-download/';
  const card = '<a class="cover-item" href="' + game + '"><span class="cover-item-title">Fixture</span>' +
    '<img src="/blank.gif" data-wpfc-original-src="' + image('icon', 100) + '" data-wpfc-original-srcset="' +
    image('icon', 100) + ' 100w, ' + image('icon') + ' 650w"></a>';
  const entries = buildSources(require('../sources.json'), async () => new Response(card, { headers: { 'Content-Type': 'text/html' } }));
  const source = entries.get('sunlocked');
  assert.equal((await source.browse('search', 1, 'fixture')).items[0].cover, image('icon'));
  const detail = source.readDetails('<meta property="og:image" content="' + image('icon') + '">' +
    '<section class="su-section-screenshots"><img src="' + image('first') + '">' +
    '<img src="/blank.gif" data-wpfc-original-src="' + image('second') + '"></section>', { page: game });
  assert.equal(detail.icon, image('icon'));
  assert.deepEqual(detail.screenshots, [image('first'), image('second')]);
});

test('Ocean artwork tries a full-size original and retains its allowed thumbnail as fallback', () => {
  const source = buildSources(require('../sources.json')).get('ocean');
  const thumb = 'https://media.oceanofgames.com/2026/01/fixture-140x140.jpg';
  assert.deepEqual(source.artworkVariants(thumb), [thumb.replace('-140x140', ''), thumb]);
  assert.deepEqual(source.artworkVariants('https://unrelated.invalid/2026/01/fixture-140x140.jpg'), []);
});
