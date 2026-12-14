const { source, anchors, attributes, imageSource, openGraphImage, bytesFromString, articleDetails, categories } = require('./resolver.cjs');
const { gofile, onefichier, rapidgator, googleDrive } = require('./file-hosts.cjs');
const { megaLink } = require('../mega-download.cjs');
const genres = { action: '/action-pcgames-2', horror: '/horror-pc-game-1', racing: '/racing-pc-game' };
const priority = ['gofile', 'google drive', 'bowfile', 'mega.nz', 'sendcm', 'megaup.net', 'clicknupload', '1fichier', 'rapidgator', 'mixdrop'];
const retired = /^(?:openload(?:\.co)?|(?:link )?go4up\b.*|multiup\b.*|owndrives|uptobox|uploaded)$/i;

module.exports = (config, fetcher) => source(config, {
  sections: [['popular', 'Popular'], ['added', 'Recently Added'], ['action', 'Action'], ['horror', 'Horror'], ['racing', 'Racing']],
  torrentPages: [{ host: 'magnet.urlbluemedia.shop', paths: ['/url-generator.php', '/get-url.php'] }],
  simultaneousMirrors: ['GoFile'],
  browserAvailability: [...gofile.availability, ...onefichier.availability, ...rapidgator.availability, ...googleDrive.availability,
    { host: 'send.cm', path: '/', exact: true }],
  browserArchivePaths: [...onefichier.archivePaths, ...googleDrive.archivePaths],
  browserOffers({ html, url }) {
    const groups = new Map();
    for (const [, title, markup] of html.matchAll(/<p\b[^>]*>\s*<(?:b|strong)\b[^>]*>\s*Link ([\w. ()-]{1,60}):\s*<\/(?:b|strong)>([\s\S]*?)<\/p>/gi)) {
      const label = title.trim();
      if (retired.test(label)) continue;
      const entries = anchors(markup).flatMap(anchor => {
        let address = url(anchor.href);
        const number = /^Part\s+(\d+)$/i.exec(anchor.text);
        if (!address || !number && !/^Download(?: here)?$/i.test(anchor.text)) return [];
        if (googleDrive.hosts.includes(address.hostname)) address = googleDrive.direct(address);
        if (!address) return [];
        if (['mega.co.nz', 'mega.nz'].includes(address.hostname)) {
          const share = megaLink(anchor.href.trim());
          if (!share) return [];
          address = new URL(share);
        }
        return [{ url: address, method: 'GET', number: number ? Number(number[1]) : 0, mirror: label,
          ...(/^mega\.(?:co\.)?nz$/i.test(label) ? { transfer: 'mega' } : {}),
          timeout: /^1fichier$/i.test(label) ? 95000 : 50000,
          automaticTimeout: /^1fichier$/i.test(label) ? 85000 : 22000 }];
      }).sort((a, b) => a.number - b.number);
      const single = entries.filter(item => !item.number).map(item => [item]);
      const split = entries.filter(item => item.number > 0);
      if (split.length && new Set(split.map(item => item.url.href)).size === split.length &&
          split.every((item, index) => item.number === index + 1)) single.push(split);
      if (single.length) {
        const key = label.toLowerCase().replace(/^mega\.co\.nz$/, 'mega.nz');
        groups.set(key, [...(groups.get(key) || []), ...single]);
      }
    }
    const seen = new Set();
    const offers = [...new Set([...priority, ...groups.keys()])].flatMap(key => groups.get(key) || []).filter(offer => {
      const signature = JSON.stringify(offer.map(part => part.url.href));
      if (seen.has(signature)) return false;
      seen.add(signature);
      return true;
    });
    const torrent = anchors(html).find(link => /\bTorrent Link$/i.test(link.text) &&
      url(link.href)?.hostname === 'pcgamestorrents.com' && /\.html$/i.test(url(link.href).pathname));
    if (torrent) offers.unshift([{ url: url(torrent.href), method: 'GET', mirror: 'Torrent', transfer: 'torrent',
      timeout: 40000, automaticTimeout: 17000 }]);
    return offers;
  },
  browserSteps: [
    { host: 'bluemediafiles.com', path: '/url-generator.php', button: '#btn-download[href]:not(.disabled)',
      cooldown: '#btn-download.disabled', countdown: '#countdown' },
    { host: 'magnet.urlbluemedia.shop', path: '/url-generator.php', button: '#btn-download[href]:not(.disabled)',
      cooldown: '#btn-download.disabled', countdown: '#countdown' },
    { host: 'pcgamestorrents.com', path: '/', button: 'a[href^="https://magnet.urlbluemedia.shop/url-generator.php"]',
      follow: { host: 'magnet.urlbluemedia.shop', path: '/url-generator.php' } },
    { host: 'magnet.urlbluemedia.shop', path: '/get-url.php', button: 'a[href^="magnet:?"]' },
    ...gofile.steps,
    ...onefichier.steps,
    ...googleDrive.steps,
    { host: 'bowfile.com', path: '/', button: 'a.btn--primary[onclick^="triggerFreeDownload"]', text: 'DOWNLOAD FILE', visible: true },
    { host: 'bowfile.com', path: '/', button: 'button#dl', visible: true },
    { host: 'clicknupload.click', path: '/', button: 'form input#method_free[type=submit]' },
    { host: 'rapidgator.net', path: '/file/', button: 'a.btn-free', text: 'SLOW SPEED DOWNLOAD' },
    { host: 'rapidgator.net', path: '/download/captcha', interactive: true },
    { host: 'mxdrop.click', path: '/f/', interactive: true }
  ],
  pagePattern: /^\/[a-z0-9][a-z0-9_-]*-free-download\.html$/i,
  artworkPath: /^\/wp-content\/(?:uploads|themes\/iggtheme2\/cache)\//,
  address(key, cursor, term, origin) {
    if (term) {
      const search = '/search/' + encodeURIComponent(term.slice(0, 100));
      return new URL(cursor > 1 ? search + '/page/' + cursor + '/' : search + '/', origin);
    }
    const category = genres[key] || '';
    return new URL(cursor > 1 ? category + '/page/' + cursor : category || '/', origin);
  },
  hops: [
    { type: 'query-swap', query: 'server' },
    { type: 'anchor-text', match: /^(?:continue|download(?: here)?)$/i },
    { type: 'anchor-rel', rel: 'continue' }
  ],
  catalogItems(html, key) {
    const items = [];
    for (const [, tag, article] of html.matchAll(/<article\b([^>]*)>([\s\S]*?)<\/article>/gi)) {
      if (key === 'popular' && !/\bcategory-popular-games\b/.test(attributes(tag).class || '')) continue;
      const headline = [...article.matchAll(/<h2\b([^>]*)>([\s\S]*?)<\/h2>/gi)].find(match => {
        const attrs = attributes(match[1]);
        return attrs.property === 'headline' || /\buk-article-title\b/.test(attrs.class || '');
      });
      const heading = headline && anchors(headline[2])[0];
      if (!heading?.href) continue;
      const thumbnail = anchors(article).find(link => link.href === heading.href && /<img\b/i.test(link.markup));
      const cover = attributes(/<img\b([^>]+)/i.exec(thumbnail?.markup || '')?.[1] || '').src;
      const genreNames = [...categories(attributes(tag).class || ''), ...anchors(article)
        .filter(link => /\bcategory\b/.test(link.rel || ''))
        .map(link => link.text.toLowerCase().replace(/[^a-z0-9]+/g, '-'))];
      items.push({ href: heading.href, cover, genres: genreNames, title: heading.text.replace(/\s+Free Download\b/i, '') });
    }
    return { items };
  },
  details(html, media) {
    const cover = media(openGraphImage(html));
    const screenshots = [...html.matchAll(/<img\b[^>]*class=["'][^"']*\bigg-image-content\b[^>]*>/gi)]
      .map(match => media(imageSource(match[0]))).filter(Boolean);
    return { ...articleDetails(html), ...(cover ? { cover } : {}), screenshots: [...new Set(screenshots)].slice(0, 6) };
  },
  size: html => bytesFromString(/\b(?:download size|file size|total size|archive size)\s*:\s*([^<]+)/i.exec(html)?.[1])
}, fetcher);

