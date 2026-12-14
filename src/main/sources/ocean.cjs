const { source, anchors, attributes, imageSource, openGraphImage, bytesFromString, articleDetails, categories } = require('./resolver.cjs');
const genres = { action: '/category/action/', horror: '/category/horror/', racing: '/category/racing/' };

module.exports = (config, fetcher) => source(config, {
  sections: [['popular', 'Popular'], ['added', 'Recently Added'], ['action', 'Action'], ['horror', 'Horror'], ['racing', 'Racing']],
  browserStart({ links }) {
    return links.find(item => item.method === 'POST');
  },
  browserRetries: 2,
  pagePattern: /^\/[a-z0-9][a-z0-9_-]*-free-download\/?$/i,
  artworkPath: /^\/(?:wp-content\/uploads\/|\d{4}\/\d{2}\/)/,
  preferredArtwork(address) {
    const url = new URL(address);
    url.pathname = url.pathname.replace(/-\d{2,4}x\d{2,4}(?=\.(?:png|jpe?g|webp)(?:\.webp)?$)/i, '');
    if (url.hostname === 'oceanofgames.com' && url.pathname.startsWith('/wp-content/uploads/') &&
        config.artworkHosts?.includes('media.oceanofgames.com')) {
      url.hostname = 'media.oceanofgames.com';
      url.pathname = url.pathname.slice('/wp-content/uploads'.length);
    }
    return url.href;
  },
  address(key, cursor, term, origin) {
    const category = genres[key] || '/';
    const url = new URL(cursor > 1 ? category + 'page/' + cursor + '/' : category, origin);
    if (term) url.searchParams.set('s', term.slice(0, 100));
    return url;
  },
  hops: [
    { type: 'form', path: /\/Please-Wait\.php$/i, fields: ['id', 'filename', 'filesize'] },
    { type: 'anchor-text', match: /^(?:continue|single link direct download|download)$/i },
    { type: 'anchor-rel', rel: 'continue' }
  ],
  catalogItems(html) {
    const items = [];
    for (const [, article] of html.matchAll(/<!-- post -->([\s\S]*?)<!-- \/post -->/gi)) {
      const links = anchors(article);
      const heading = links.find(link => link.rel === 'bookmark' && link.text);
      const thumbnail = links.find(link => /\bpost-thumb\b/.test(link.class || ''));
      if (!heading) continue;
      const cover = imageSource(thumbnail?.markup);
      const genres = categories(attributes(/<div\b([^>]*)>/i.exec(article)?.[1] || '').class || '');
      items.push({ href: heading.href, cover, genres, title: heading.text.replace(/\s+Free Download\b/i, '') });
    }
    return { items };
  },
  details(html, media) {
    const cover = media(openGraphImage(html));
    const images = [...html.matchAll(/<img\b[^>]*class=["'][^"']*\baligncenter\b[^>]*>/gi)]
      .map(match => media(imageSource(match[0]))).filter(Boolean);
    return { ...articleDetails(html), ...(cover ? { cover } : {}), screenshots: [...new Set(images)].slice(0, 6) };
  },
  size: html => bytesFromString(/Game Download Size\s*:\s*([^<]+)/i.exec(html)?.[1])
}, fetcher);

