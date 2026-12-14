const { createHash } = require('node:crypto');
const { anchors, articleDetails, attributes, bytesFromString, httpAddress, imageSource, openGraphImage,
  plain, readHtml, request, source } = require('./resolver.cjs');
const { steamripHosts } = require('./file-hosts.cjs');
const steam = require('../steam-catalog.cjs');

const entryPattern = /^\/entry-[a-f0-9]{32}\/$/;
const postPattern = /^\/[a-z\d][a-z\d-]{1,140}-free-download(?:-[a-z\d]+)?\/$/i;
const pageSize = 24;
const titleKey = title => title.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
const gameTitle = title => title.replace(/\s+Free Download\b.*$/i, '').trim().slice(0, 180);
const entryPath = key => '/entry-' + createHash('sha256').update(key).digest('hex').slice(0, 32) + '/';

module.exports = (config, fetcher, officialFetcher = fetcher) => {
  const origin = new URL(config.baseUrl);
  const feed = new URL(config.feedUrl);
  const knownPosts = new Map();
  const searches = new Map();
  const publisherSearches = new Map();
  let chart;
  let officialBackoff = 0;
  let catalog;
  let inFlight;
  let expires = 0;
  let published;
  let publishedRequest;
  let publishedUntil = 0;

  const searchPage = (title, page = 1) => {
    const url = new URL(page > 1 ? '/page/' + page + '/' : '/', origin);
    url.searchParams.set('s', title);
    return url.href;
  };
  const officialPost = value => {
    const url = httpAddress(value, origin);
    return url && url.origin === origin.origin && !url.search && !url.hash && postPattern.test(url.pathname) ? url.href : '';
  };
  async function officialHtml(url, referer, signal) {
    if (Date.now() < officialBackoff) return '';
    try {
      const timeout = AbortSignal.timeout(5500);
      const response = await request(officialFetcher, url, referer, { signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
      if ([401, 403, 429].includes(response.status)) officialBackoff = Date.now() + 2 * 60 * 1000;
      return await readHtml(response);
    } catch {
      signal?.throwIfAborted();
      return '';
    }
  }

  function steamMatch(title) {
    const key = steam.titleKey(title);
    const previous = publisherSearches.get(key);
    if (previous && Date.now() < previous.expires) return previous.result;
    if (publisherSearches.size >= 300) publisherSearches.delete(publisherSearches.keys().next().value);
    const result = steam.search(title, fetcher).then(items => items.find(entry => steam.titleKey(entry.title) === key)).catch(() => null);
    publisherSearches.set(key, { result, expires: Date.now() + 10 * 60 * 1000 });
    return result;
  }

  function topSellers() {
    if (chart && Date.now() < chart.expires) return chart.result;
    const result = steam.topSellers(fetcher).catch(() => []);
    chart = { result, expires: Date.now() + 10 * 60 * 1000 };
    return result;
  }

  function offers(uris, referer) {
    const seen = new Set();
    return uris.slice(0, 40).flatMap(uri => {
      const url = httpAddress(uri, origin);
      if (!url || url.hash || !config.hosts.includes(url.hostname)) return [];
      const host = steamripHosts.find(item => item.hosts.includes(url.hostname) &&
        item.path.test(url.pathname) && (item.accept ? item.accept(url) : item.query ? item.query.test(url.search) : !url.search));
      if (!host || seen.has(url.href)) return [];
      seen.add(url.href);
      host.direct?.(url);
      const timeout = host.timeout || 16000;
      return [[{ url: url.href, method: 'GET', mirror: host.label, referer, timeout, automaticTimeout: timeout,
        ...(host.alternateRoute ? { alternateRoute: host.alternateRoute } : {}) }]];
    }).sort((a, b) => Number(b[0].mirror === 'Pixeldrain') - Number(a[0].mirror === 'Pixeldrain'));
  }

  async function entries() {
    if (catalog && Date.now() < expires) return catalog;
    if (inFlight) return inFlight;
    inFlight = (async () => {
      const response = await request(fetcher, feed, origin.href, { headers: { Accept: 'application/json, text/plain;q=0.8' } });
      const document = JSON.parse(await readHtml(response, { allowText: true }));
      if (!Array.isArray(document?.downloads) || document.downloads.length > 20000) throw new Error('The SteamRIP community index is invalid.');
      const byPage = new Map();
      for (const item of document.downloads) {
        if (typeof item?.title !== 'string' || !Array.isArray(item.uris)) continue;
        const title = item.title.trim().slice(0, 180);
        const key = titleKey(title);
        if (!key) continue;
        const href = entryPath(key);
        const date = typeof item.uploadDate === 'string' ? Date.parse(item.uploadDate) || 0 : 0;
        const downloadSize = typeof item.fileSize === 'string' ? bytesFromString(item.fileSize) || null : null;
        if (!byPage.has(href) || date > byPage.get(href).date) {
          byPage.set(href, { href, title, key, date, downloadSize, mirrors: offers(item.uris, origin.href) });
        }
      }
      catalog = byPage;
      expires = Date.now() + 10 * 60 * 1000;
      return catalog;
    })().catch(error => {
      if (!catalog) throw error;
      expires = Date.now() + 60000;
      return catalog;
    }).finally(() => { inFlight = null; });
    return inFlight;
  }

  const plugin = source(config, {
    sections: [['popular', 'Popular'], ['added', 'Recently Added']],
    pagePattern: new RegExp(entryPattern.source + '|' + postPattern.source, 'i'),
    simultaneousMirrors: ['GoFile'],
    browserSteps: steamripHosts.flatMap(host => host.steps || []),
    browserAvailability: steamripHosts.flatMap(host => host.availability || []),
    browserVerification: steamripHosts.flatMap(host => host.verification || []),
    browserArchivePaths: steamripHosts.flatMap(host => host.archivePaths || []),
    browserResponsePaths: steamripHosts.flatMap(host => host.responsePaths || [])
  }, fetcher);

  function officialResults(term, cursor = 1) {
    const address = searchPage(term, cursor);
    if (searches.has(address)) {
      const saved = searches.get(address);
      if (Date.now() < saved.until) return saved.results;
      searches.delete(address);
    }
    const results = (async () => {
      const html = await officialHtml(address, origin.href);
      const posts = [];
      for (const [, card, contents] of html.matchAll(/<div\b([^>]*\bclass=["'][^"']*\bslide\b[^"']*["'][^>]*)>([\s\S]*?)<\/h2>\s*<\/div>\s*<\/div>\s*<\/div>/gi)) {
        const link = anchors(contents).find(anchor => /\ball-over-thumb-link\b/.test(anchor.class || '') && officialPost(anchor.href));
        const title = link && gameTitle(link.text);
        if (!title) continue;
        const url = officialPost(link.href);
        const key = titleKey(title);
        const attrs = attributes(card);
        const meta = /<span\b[^>]*class=["'][^"']*\bgame-meta-line\b[^"']*["'][^>]*>([\s\S]*?)<\/span>/i.exec(contents)?.[1];
        const post = { title, key, url, href: new URL(url).pathname, cover: attrs['data-back-webp'] || attrs['data-back'],
          downloadSize: bytesFromString(plain(meta)) };
        if (knownPosts.size >= 600) knownPosts.delete(knownPosts.keys().next().value);
        knownPosts.set(key, post);
        posts.push(post);
      }
      const next = searchPage(term, cursor + 1);
      return { posts, next: anchors(html).some(link => {
        try {
          const url = new URL(link.href, origin);
          return url.origin === origin.origin && url.searchParams.get('s') === term &&
            url.pathname === new URL(next).pathname;
        } catch { return false; }
      }) };
    })();
    if (searches.size >= 80) searches.delete(searches.keys().next().value);
    searches.set(address, { results, until: Date.now() + 120000 });
    return results;
  }

  function publishedPosts() {
    if (published && Date.now() < publishedUntil) return Promise.resolve(published);
    if (publishedRequest) return publishedRequest;
    publishedRequest = (async () => {
      const html = await officialHtml(new URL('/games-list-page/', origin), origin.href);
      const posts = new Map();
      for (const [, item] of html.matchAll(/<li\b[^>]*\bclass=["'][^"']*\baz-list-item\b[^"']*["'][^>]*>([\s\S]*?)<\/li>/gi)) {
        const link = anchors(item).find(anchor => officialPost(anchor.href));
        if (!link) continue;
        const title = gameTitle(link.text);
        const key = titleKey(title);
        const url = officialPost(link.href);
        const href = new URL(url).pathname;
        if (key) posts.set(href, { title, key, url, href });
      }
      if (posts.size) {
        const byEntry = new Map();
        for (const post of posts.values()) {
          const entry = entryPath(post.key);
          byEntry.set(entry, byEntry.has(entry) ? null : post);
        }
        published = { posts: [...posts.values()], byEntry };
      }
      publishedUntil = Date.now() + (posts.size ? 20 * 60 * 1000 : 60000);
      return published || { posts: [], byEntry: new Map() };
    })().finally(() => { publishedRequest = null; });
    return publishedRequest;
  }

  function postDetails(html, url) {
    const title = gameTitle(plain(/<h1\b[^>]*>([\s\S]*?)<\/h1>/i.exec(html)?.[1]));
    if (!title) return null;
    const entry = /<div\b[^>]*class=["'][^"']*\bentry-content\b[^"']*["'][^>]*>/i.exec(html);
    if (!entry) return null;
    const body = html.slice(entry.index + entry[0].length).split(/<div\b[^>]*id=["']post-extra-info["']/i, 1)[0];
    const headings = [...body.matchAll(/<h[2-4]\b[^>]*>([\s\S]*?)<\/h[2-4]>/gi)];
    const gallery = headings.findIndex(heading => /\b(?:screenshots?|gallery)\b/i.test(plain(heading[1])));
    const galleryStart = gallery < 0 ? 0 : headings[gallery].index + headings[gallery][0].length;
    const shots = gallery < 0 ? [...body.matchAll(/<(?:figure|div)\b[^>]*class=["'][^"']*\b(?:wp-block-gallery|gallery)\b[^"']*["'][^>]*>([\s\S]*?)(?=<h[2-4]\b|$)/gi)]
      .map(match => match[1]).join(' ') : body.slice(galleryStart, headings[gallery + 1]?.index);
    const assets = address => plugin.artwork(address, url);
    const linkedImages = anchors(shots).filter(link => /<img\b/i.test(link.markup));
    const screenshots = [...new Set([
      ...linkedImages.map(link => assets(link.href) || assets(imageSource(/<img\b[^>]*>/i.exec(link.markup)?.[0]))),
      ...[...shots.matchAll(/<img\b[^>]*>/gi)].filter(image => !linkedImages.some(link => link.markup.includes(image[0])))
        .map(image => assets(imageSource(image[0])))
    ].filter(Boolean))].slice(0, 6);
    const sections = articleDetails(body);
    const detailsStart = headings.find(heading => /\b(?:screenshots?|gallery|system requirements?|game info)\b/i.test(plain(heading[1])));
    const overview = body.slice(0, detailsStart?.index);
    const description = sections.description || [...overview.matchAll(/<p\b[^>]*>([\s\S]*?)<\/p>/gi)]
      .map(paragraph => plain(paragraph[1])).filter(line => line.length > 25 && !/^(?:download|note\s*:|installation)/i.test(line))
      .slice(0, 7).join('\n\n').slice(0, 3600);
    const size = bytesFromString(/\b(?:game|file|download|total) size\s*:\s*([^<]+)/i.exec(
      body.replace(/<\/(?:strong|b|span)>/gi, ''))?.[1]);
    return { title, description, requirements: sections.requirements, screenshots, cover: assets(openGraphImage(html)),
      downloadSize: size, sourceUrl: url, mirrors: offers(anchors(body).map(anchor => anchor.href).filter(Boolean), url) };
  }

  return {
    ...plugin,
    async browse(section, cursor, term) {
      const key = titleKey(term);
      const page = Math.max(1, cursor);
      const [index, official, published] = await Promise.all([
        entries().catch(() => new Map()),
        key ? officialResults(term, page) : null,
        publishedPosts()
      ]);
      const live = official?.posts || [];
      const found = new Map(live.map(post => [post.href, post]));
      for (const post of published.posts) {
        const known = knownPosts.get(post.key);
        if ((!key || post.key.includes(key)) && !found.has(post.href)) found.set(post.href, known?.url === post.url ? known : post);
      }
      if (!published.posts.length && !live.length) throw new Error('SteamRIP did not return a readable listing.');
      const rank = new Map(section === 'popular' ? (await topSellers()).map((game, rank) =>
        [steam.titleKey(game.title), { rank, cover: game.cover }]) : []);
      const order = item => rank.get(steam.titleKey(item.title))?.rank ?? Number.MAX_SAFE_INTEGER;
      const data = [...found.values()].map(post => {
        const entry = entryPath(post.key);
        const old = index.get(entry);
        const unambiguous = !published.byEntry.has(entry) || published.byEntry.get(entry)?.url === post.url;
        const href = old && unambiguous ? entry : post.href;
        return { ...post, href, sourceUrl: post.url, date: old?.date || 0,
          downloadSize: post.downloadSize || old?.downloadSize, coverLookup: true,
          cover: post.cover || rank.get(steam.titleKey(post.title))?.cover };
      });
      data.sort((a, b) => order(a) - order(b) || Number(b.key === key) - Number(a.key === key) ||
        b.date - a.date || a.title.localeCompare(b.title));
      const ranked = rank.size ? data.filter(item => rank.has(steam.titleKey(item.title))) : [];
      const games = ranked.length ? ranked : data;
      const offset = (page - 1) * pageSize;
      const liveUrls = new Set(live.map(post => post.url));
      const first = games.filter(item => liveUrls.has(item.url));
      const items = [...first, ...games.slice(offset, offset + pageSize).filter(item => !liveUrls.has(item.url))];
      return { address: origin, items, next: official?.next || offset + pageSize < games.length ? page + 1 : null };
    },
    async resolvePageAsync(page, signal) {
      signal?.throwIfAborted();
      const checked = plugin.pageAddress(page, origin);
      if (!checked) throw new Error('This game is no longer listed on SteamRIP.');
      const pathname = new URL(checked).pathname;
      const legacy = entryPattern.test(pathname);
      const item = legacy ? (await entries().catch(() => new Map())).get(pathname) : null;
      const post = legacy && (item && knownPosts.get(item.key) || (await publishedPosts()).byEntry.get(pathname) ||
        item && (await officialResults(item.title)).posts.find(result => result.key === item.key));
      const url = legacy ? post?.url : officialPost(checked);
      if (!url) throw new Error('SteamRIP no longer lists an exact source page for this game.');
      const info = url && postDetails(await officialHtml(url, item ? searchPage(item.title) : origin.href, signal), url);
      if (info && (!item || titleKey(info.title) === item.key)) {
        return { ...item, ...info, cardCover: post?.cover, downloadSize: info.downloadSize || post?.downloadSize || item?.downloadSize };
      }
      if (!item && !post) throw new Error('The SteamRIP game page is currently unavailable.');
      return { ...post, ...item, sourceUrl: url, mirrors: item?.mirrors || [], temporaryDetails: true };
    },
    browserOffers: item => config.browserFallback ? item.mirrors : [],
    async checkAvailability(start, referer, signal) {
      const url = httpAddress(start.url, origin);
      if (!url || !config.hosts.includes(url.hostname)) return null;
      const host = steamripHosts.find(item => item.hosts.includes(url.hostname) && item.path.test(url.pathname));
      return host?.status?.(url, officialFetcher, referer, signal);
    },
    extractPartsAsync: async () => [],
    size: item => item.downloadSize,
    release: () => '',
    artwork: (value, referer) => steam.artworkUrl(value) || plugin.artwork(value, referer),
    coverFor: async title => (await steamMatch(title))?.cover || '',
    externalPage: entry => officialPost(entry.sourceUrl) || officialPost(entry.page),
    async readDetails(item, entry) {
      const match = !item.description || !item.requirements || !item.screenshots?.length || !item.cover ? await steamMatch(item.title) : null;
      const data = match && await steam.detail(match.id, fetcher).catch(() => null);
      const mirrors = [...new Set(this.browserOffers(item).map(offer => offer[0].mirror))];
      const cover = item.cover || data?.cover || match?.cover || entry.cover || '';
      return { ...entry, title: item.title, mirrors, downloadable: Boolean(mirrors.length),
        downloadSize: item.downloadSize, sourceUrl: item.sourceUrl,
        coverLookup: true, cover, icon: plugin.artwork(item.cardCover, origin) || item.cover || match?.cover || data?.cover,
        description: item.description || data?.description || '',
        requirements: item.requirements || data?.requirements || '',
        screenshots: item.screenshots?.length ? item.screenshots : data?.screenshots || [],
        metadataProvider: !item.description && data ? 'Steam' : '', detailLoaded: !item.temporaryDetails };
    }
  };
};
