const store = 'https://store.steampowered.com';
const steamId = /^steam-([1-9]\d{0,9})$/;
const entries = new Map();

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

function plain(value) {
  return String(value || '').replace(/<[^>]*>/g, ' ')
    .replace(/&(amp|quot|apos|lt|gt|nbsp|rsquo|ndash|mdash);/gi, (whole, token) => ({
      amp: '&', quot: '"', apos: "'", lt: '<', gt: '>', nbsp: ' ', rsquo: '’', ndash: '–', mdash: '—'
    })[token.toLowerCase()] || whole).replace(/\s+/g, ' ').trim();
}

async function detail(id) {
  const number = steamId.exec(id)?.[1];
  if (!number) return null;
  if (entries.has(id)) return entries.get(id);
  const response = await fetch(store + '/api/appdetails?l=english&appids=' + number, {
    redirect: 'error', signal: AbortSignal.timeout(9000)
  });
  if (!response.ok) return null;
  const data = (await response.json())[number]?.data;
  if (data?.type !== 'game' || !data.name) return null;
  const game = {
    id, title: plain(data.name).slice(0, 180), origin: 'steam',
    cover: artworkUrl(data.header_image), description: plain(data.short_description).slice(0, 2500),
    requirements: plain(data.pc_requirements?.minimum).slice(0, 3000),
    screenshots: (data.screenshots || []).slice(0, 4).map(image => artworkUrl(image.path_thumbnail)).filter(Boolean)
  };
  if (entries.size >= 100) entries.delete(entries.keys().next().value);
  entries.set(id, game);
  return game;
}

module.exports = { steamId, productPage, artworkUrl, detail, find: id => entries.get(id) };

