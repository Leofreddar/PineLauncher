const { anchors, imageSource, plain } = require('./sources/resolver.cjs');
const store = 'https://store.steampowered.com';
const steamId = /^steam-([1-9]\d{0,9})$/;
const entries = new Map();
const titleKey = title => plain(String(title || '')).replace(/[™®©]/g, '').normalize('NFKC').toLowerCase()
  .replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

function productPage(id) {
  const match = steamId.exec(id);
  if (!match) throw new Error('This game has no Steam page.');
  return store + '/app/' + match[1] + '/';
}

function artworkUrl(value) {
  try {
    const url = new URL(value);
    const allowed = ['shared.akamai.steamstatic.com', 'shared.fastly.steamstatic.com',
      'shared.steamstatic.com', 'cdn.akamai.steamstatic.com', 'cdn.cloudflare.steamstatic.com',
      'cdn.fastly.steamstatic.com', 'store.akamai.steamstatic.com'];
    return url.protocol === 'https:' && allowed.includes(url.hostname) && !url.port &&
      !url.username && !url.password && /\.(?:jpe?g|png|webp|avif)$/i.test(url.pathname) ? url.href : '';
  } catch {
    return '';
  }
}

function requirements(html = '') {
  const rows = [...html.matchAll(/<li\b[^>]*>([\s\S]*?)<\/li>/gi)].map(match => plain(match[1])).filter(Boolean);
  return (rows.length ? rows.join('\n') : plain(html)).slice(0, 3000);
}

async function detail(id, fetcher = fetch) {
  const number = steamId.exec(id)?.[1];
  if (!number) return null;
  if (entries.has(id)) return entries.get(id);
  const response = await fetcher(store + '/api/appdetails?l=english&appids=' + number, {
    redirect: 'error', signal: AbortSignal.timeout(9000)
  });
  if (!response.ok) return null;
  const data = (await response.json())[number]?.data;
  if (data?.type !== 'game' || !data.name) return null;
  const game = {
    id, title: plain(data.name).slice(0, 180), origin: 'steam',
    cover: artworkUrl(data.header_image), description: plain(data.short_description || data.about_the_game || '').slice(0, 2500),
    requirements: requirements(data.pc_requirements?.minimum),
    screenshots: (Array.isArray(data.screenshots) ? data.screenshots : []).slice(0, 6)
      .map(image => artworkUrl(image.path_full) || artworkUrl(image.path_thumbnail)).filter(Boolean)
  };
  if (entries.size >= 100) entries.delete(entries.keys().next().value);
  entries.set(id, game);
  return game;
}

async function search(title, fetcher = fetch) {
  const address = new URL('/api/storesearch/', store);
  address.search = new URLSearchParams({ term: title.slice(0, 180), cc: 'us', l: 'english' });
  const response = await fetcher(address.href, { redirect: 'error', signal: AbortSignal.timeout(6000) });
  if (!response.ok) return [];
  const data = await response.json();
  return (Array.isArray(data.items) ? data.items : []).slice(0, 25).flatMap(item =>
    item?.type === 'app' && /^[1-9]\d{0,9}$/.test(String(item.id)) && typeof item.name === 'string'
      ? [{ id: 'steam-' + item.id, title: item.name, cover: artworkUrl(item.tiny_image) }] : []);
}

async function topSellers(fetcher = fetch) {
  const address = new URL('/search/?filter=topsellers&ndl=1', store);
  const response = await fetcher(address.href, { redirect: 'error', signal: AbortSignal.timeout(6000) });
  if (!response.ok) return [];
  return anchors(await response.text()).filter(anchor => /\bsearch_result_row\b/.test(anchor.class || '') &&
    anchor.href?.startsWith(store + '/app/')).flatMap(anchor => {
    const id = /^https:\/\/store\.steampowered\.com\/app\/([1-9]\d{0,9})\//.exec(anchor.href)?.[1];
    const title = /<span\b[^>]*class=["']title["'][^>]*>([\s\S]*?)<\/span>/i.exec(anchor.markup)?.[1];
    return id && title ? [{ id: 'steam-' + id, title: plain(title), cover: artworkUrl(imageSource(anchor.markup)) }] : [];
  });
}

module.exports = { steamId, productPage, artworkUrl, detail, search, topSellers, titleKey, find: id => entries.get(id) };

