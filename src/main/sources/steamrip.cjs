const { createHash } = require('node:crypto');
const { bytesFromString, httpAddress, readHtml, request, source } = require('./resolver.cjs');

const pagePattern = /^\/entry-[a-f0-9]{32}\/$/;
const pageSize = 24;
const formatHosts = [
  ['gofile.io', /^\/d\/[a-z\d]+$/i, 'GoFile'],
  ['pixeldrain.com', /^\/u\/[a-z\d]+$/i, 'Pixeldrain']
];

const titleKey = title => title.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

module.exports = (config, fetcher) => {
  const origin = new URL(config.baseUrl);
  const feed = new URL(config.feedUrl);
  const offers = uris => {
    const groups = new Map();
    for (const uri of uris.slice(0, 40)) {
      const url = httpAddress(uri, origin);
      if (!url || url.search || url.hash || !config.hosts.includes(url.hostname)) continue;
      const host = formatHosts.find(([name, pattern]) => name === url.hostname && pattern.test(url.pathname));
      if (!host) continue;
      const label = host[2];
      if (label === 'Pixeldrain') {
        url.pathname = '/api/file/' + url.pathname.split('/').at(-1);
        url.search = 'download';
      }
      if (!groups.has(label)) groups.set(label, [{ url: url.href, method: 'GET', mirror: label, timeout: 24000, automaticTimeout: 13000 }]);
    }
    return [...groups.values()].sort((a, b) => Number(b[0].mirror === 'Pixeldrain') - Number(a[0].mirror === 'Pixeldrain'));
  };
  let catalog;
  let inFlight;
  let expires = 0;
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
        const mirrors = offers(item.uris);
        if (!mirrors.length) continue;
        const href = '/entry-' + createHash('sha256').update(key).digest('hex').slice(0, 32) + '/';
        const date = typeof item.uploadDate === 'string' ? Date.parse(item.uploadDate) || 0 : 0;
        const downloadSize = typeof item.fileSize === 'string' ? bytesFromString(item.fileSize) || null : null;
        if (!byPage.has(href) || date > byPage.get(href).date) byPage.set(href, { href, title, key, date, downloadSize, mirrors });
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
    sections: [['added', 'Recently Added']],
    pagePattern, simultaneousMirrors: ['GoFile'],
    browserSteps: [{ host: 'gofile.io', path: '/d/', button: 'button.btn-secondary', text: 'Download' }]
  }, fetcher);
  return {
    ...plugin,
    async browse(_key, cursor, term) {
      const key = titleKey(term);
      const data = [...(await entries()).values()].filter(game => !key || game.key.includes(key));
      data.sort((a, b) => Number(b.key === key) - Number(a.key === key) || b.date - a.date || a.title.localeCompare(b.title));
      const index = Math.max(0, cursor - 1) * pageSize;
      return { address: origin, items: data.slice(index, index + pageSize).map(({ href, title, downloadSize }) => ({ href, title, downloadSize })),
        next: index + pageSize < data.length ? (cursor || 1) + 1 : null };
    },
    async resolvePageAsync(page, signal) {
      signal?.throwIfAborted();
      const checked = plugin.pageAddress(page, origin);
      const item = checked && (await entries()).get(new URL(checked).pathname);
      signal?.throwIfAborted();
      if (!item) throw new Error('This game is no longer listed in the SteamRIP community index.');
      return item;
    },
    browserOffers: item => config.browserFallback ? item.mirrors : [],
    extractPartsAsync: async () => [],
    size: item => item.downloadSize,
    release: () => '',
    readDetails(item, entry) {
      return { ...entry, title: item.title, mirrors: item.mirrors.map(offer => offer[0].mirror),
        downloadSize: item.downloadSize, sourceLink: false, detailLoaded: true };
    }
  };
};
