const { source, anchors, attributes, plain, imageSource, openGraphImage, bytesFromString, safeUrl } = require('./resolver.cjs');

const sections = [
  ['popular', 'Popular'], ['added', 'Recently Added'], ['action', 'Action'],
  ['updated', 'Recently Updated'], ['racing', 'Racing'], ['fps', 'FPS'], ['horror', 'Horror']
];
const paths = { popular: '/most-downloaded/', action: '/category/action/', racing: '/category/racing/',
  fps: '/category/fps/', horror: '/category/horror/' };
const downloadLink = link => /(?:^|\s)(?:su-dl-primary|sg-download)(?:\s|$)/.test(link.class || '');
const downloadOffer = (links, url) => links.find(link => downloadLink(link) &&
  /^\/download\/[a-f0-9]{32}$/i.test(url(link.href)?.pathname || ''));

function address(key, cursor, term, origin) {
  const page = cursor || 1;
  if (key === 'updated') return new URL('/recently-updated/', origin);
  if (key === 'added' || key === 'search') {
    const url = new URL('/', origin);
    if (key === 'search') {
      url.searchParams.set('s', term.slice(0,100));
      if (page > 1) url.searchParams.set('paged', String(page));
    } else if (page > 1) {
      url.searchParams.set('su_section', 'recently-added');
      url.searchParams.set('su_page', String(page));
    }
    return url;
  }
  return new URL(paths[key] + (page > 1 ? 'page/' + page + '/' : ''), origin);
}
function catalogItems(html, key, cursor) {
  const area = key === 'added' ? html.split(/data-su-section="recently-added"/i).slice(1).join('')
    .split(/data-su-section="(?:popular|action-adventure|fps|horror|racing-sports)"/i)[0] : html;
  const items = anchors(area || html).filter(anchor => (anchor.class || '').split(/\s+/).some(name =>
    key === 'updated' ? name === 'su-uf-card' : ['cover-item','cover-item-link','su-cat__card'].includes(name)))
    .map(anchor => {
      const caption = /<(?:h2|div|span)\b[^>]*class=["'][^"']*(?:cover-item-title|cover-item-content__title|su-cat__card-body|su-uf-card-title)[^"']*["'][^>]*>([\s\S]+?)<\/(?:h2|div|span)>/i.exec(anchor.markup)?.[1];
      const picture = attributes(/<img\b([^>]+)/i.exec(anchor.markup)?.[1] || '');
      return { href: anchor.href, cover: imageSource(anchor.markup), title: plain(caption || picture.alt || anchor.text)
        .replace(/\s+Free Download(?:\s+-\s+PC Game on SteamUnlocked)?$/i, '') };
    });
  const next = key === 'updated' ? cursor + 24 < items.length ? cursor + 24 : null :
    anchors(html).some(anchor => key === 'added' ? /su-load-more/.test(anchor.class || '') &&
      /[?&]su_section=recently-added/i.test(anchor.href || '') : /\bnext\b/.test(anchor.class || '') &&
      /\bpage-numbers\b/.test(anchor.class || '')) ? (cursor || 1) + 1 : null;
  return { items: key === 'updated' ? items.slice(cursor, cursor + 24) : items, next };
}
function details(html, media) {
  const overview = plain(/(?:class=["'][^"']*\bsu-overview-body\b[^"']*|id=["']sg-overview)["'][^>]*>([\s\S]+?)<\/div>/i.exec(html)?.[1] || '');
  const words = overview.split(' ');
  const req = /<section[^>]*(?:class=["'][^"']*su-section-sysreq|aria-labelledby=["']sg-req-title)[^"']*["'][^>]*>([\s\S]+?)<\/section>/i.exec(html)?.[1] || '';
  const gallery = /<section[^>]*class=["'][^"']*su-section-screenshots[^"']*["'][^>]*>([\s\S]+?)<\/section>/i.exec(html)?.[1] || '';
  const shots = gallery ? [...gallery.matchAll(/<img\b[^>]+>/gi)] :
    [...html.matchAll(/<img\b[^>]*class=["'][^"']*\bsu-screenshot-image\b[^"']*["'][^>]*>/gi)];
  const requirements = [...req.matchAll(/<li\b[^>]*>([\s\S]*?)<\/li>/gi)].map(match => plain(match[1]));
  if (!requirements.length) {
    for (const [, label, value] of req.matchAll(/<dt\b[^>]*>([\s\S]*?)<\/dt>\s*<dd\b[^>]*>([\s\S]*?)<\/dd>/gi)) {
      requirements.push(plain(label) + ': ' + plain(value));
    }
  }
  const graphImage = openGraphImage(html);
  const icon = /\/steamunlocked-og-default\./i.test(graphImage || '') ? '' : media(graphImage);
  const hero = /<img\b[^>]*class=["'][^"']*\bsu-hero__cover-img\b[^>]*>/i.exec(html)?.[0];
  const cover = media(imageSource(hero));
  const breadcrumbs = /<p\b[^>]*id=["']breadcrumbs["'][^>]*>([\s\S]*?)<\/p>/i.exec(html)?.[1];
  const genres = anchors(breadcrumbs || '').map(anchor => /\/category\/([a-z0-9-]+)\/?$/i.exec(anchor.href || '')?.[1]).filter(Boolean);
  return { description: words.slice(0, 24).join(' ') + (words.length > 24 ? '…' : ''),
    ...(icon ? { icon } : {}), ...(cover ? { cover } : {}), ...(genres.length ? { genres } : {}),
    requirements: requirements.slice(0, 14).join('\n'),
    screenshots: [...new Set(shots.map(match => media(imageSource(match[0]))).filter(Boolean))].slice(0, 4) };
}
module.exports = (config, fetcher) => source(config, {
  sections, address, catalogItems, details,
  size(html) {
    const link = downloadOffer(anchors(html), address => safeUrl(address, config.baseUrl, config));
    return bytesFromString(link?.text);
  },
  releaseTitle: html => attributes(/<button\b[^>]*\bdata-post-raw-title\s*=[^>]+>/i.exec(html)?.[0] || '')['data-post-raw-title'],
  browserStart({ anchors, url }) {
    const link = downloadOffer(anchors, url);
    return link && { url: url(link.href), method: 'GET', mirror: 'UploadHaven', timeout: 90000 };
  },
  browserSteps: [{
    host: 'uploadhaven.com', path: '/download/', button: '#form-download #submitFree.ready[type="submit"]',
    cooldown: '#form-download .download-timer-seconds', countdown: '#form-download .download-timer-seconds', visible: true
  }],
  pagePattern: /^\/[a-z0-9][a-z0-9_-]*-free-download(?:-\d+)?\/?$/i,
  hops: [
    { type: 'anchor-rel', rel: 'continue' },
    { type: 'anchor-text', match: /^(?:continue|download)(?:\s*\([\d.,]+\s*\w+\))?$/i }
  ]
}, fetcher);

