const { createHash } = require('node:crypto');
const { buildSources } = require('./sources/index.cjs');
const { safeUrl } = require('./sources/resolver.cjs');
const defaults = require('../../sources.json');

const onlineId = /^web-[a-f0-9]{64}$/;
let providers = buildSources(defaults);
function configureSources(value) { providers = value; }
function sourceFor(page) {
  try {
    const origin = new URL(page).origin;
    return [...providers.values()].find(plugin => new URL(plugin.config.baseUrl).origin === origin);
  } catch { return undefined; }
}
function artworkUrl(value) {
  if (typeof value !== 'string' || !/^https?:\/\//i.test(value)) return '';
  for (const plugin of providers.values()) {
    const url = plugin.artwork(value, plugin.config.baseUrl);
    if (url) return url;
  }
  return '';
}
function artworkVariants(value) {
  for (const plugin of providers.values()) {
    const urls = plugin.artworkVariants(value);
    if (urls.length) return urls;
  }
  return [];
}
function artworkRedirect(from, next) {
  for (const plugin of providers.values()) {
    if (plugin.artwork(from, plugin.config.baseUrl)) return plugin.artwork(next, from);
  }
  return '';
}
function idFor(page) { return 'web-' + createHash('sha256').update(page).digest('hex'); }
function productPage(game) {
  const plugin = sourceFor(game?.page);
  const page = plugin?.pageAddress(game.page, plugin.config.baseUrl);
  if (!page || game.id !== idFor(page)) throw new Error('This game’s source page is unavailable.');
  return page;
}
function sectionsFor(sources) {
  const registered = new Map([...sources.values()].flatMap(source => source.sections));
  const order = ['popular', 'added', 'action', 'updated', 'racing', 'fps', 'horror'];
  return order.filter(key => registered.has(key)).map(key => [key, registered.get(key)]);
}
const sections = sectionsFor(buildSources(defaults));

function interleave(pages) {
  const games = [];
  const seen = new Set();
  for (let index = 0; pages.some(page => page.games.length > index); index++) {
    for (const page of pages) {
      const current = page.games[index];
      if (current && !seen.has(current.id)) {
        seen.add(current.id);
        games.push(current);
      }
    }
  }
  const cursors = pages.map(page => page.next).filter(value => value !== null);
  return { games, next: cursors.length ? Math.min(...cursors) : null };
}

class Catalog {
  #entries = new Map();
  #requests = new Map();

  constructor(fetcher, settings = defaults) {
    this.testProviders = fetcher ? buildSources(settings, fetcher) : null;
  }

  get sources() { return this.testProviders || providers; }
  hosts() { return [...this.sources.values()].map(({ id, displayName }) => ({ id, displayName })); }
  collections() { return sectionsFor(this.sources); }
  find(id) { return this.#entries.get(id); }

  #remember(entries) {
    for (const entry of entries) {
      if (this.#entries.size >= 3000) this.#entries.delete(this.#entries.keys().next().value);
      const previous = this.#entries.get(entry.id);
      this.#entries.set(entry.id, previous?.detailLoaded && !entry.detailLoaded
        ? { ...entry, ...previous, genres: entry.genres?.length ? entry.genres : previous.genres }
        : { ...previous, ...entry });
    }
    return entries;
  }
  async #page(source, key, cursor, term) {
    const token = [source.id, key, cursor, term].join('|');
    const cached = this.#requests.get(token);
    if (cached && Date.now() - cached.at < 180000) return cached.value;
    const value = (async () => {
      const feed = await source.browse(key, cursor, term);
      const games = [];
      const seen = new Set();
      for (const item of feed.items) {
        const page = source.pageAddress(item.href, feed.address);
        if (!page || !item.title || seen.has(page)) continue;
        seen.add(page);
        const sourceUrl = item.sourceUrl && source.externalPage?.({ sourceUrl: item.sourceUrl, page });
        games.push({ id: idFor(page), page, title: item.title.slice(0, 180),
          cover: source.artwork(item.cover, feed.address), origin: 'web', provider: source.displayName,
          providerId: source.id, genres: item.genres || [], ...(item.downloadSize ? { downloadSize: item.downloadSize } : {}),
          ...(item.coverLookup ? { coverLookup: true } : {}), ...(sourceUrl ? { sourceUrl } : {}) });
      }
      return { games: this.#remember(games), next: feed.next };
    })().catch(error => {
      this.#requests.delete(token);
      throw error;
    });
    if (this.#requests.size >= 50) this.#requests.delete(this.#requests.keys().next().value);
    this.#requests.set(token, { at: Date.now(), value });
    return value;
  }
  async page(key, cursor = 0, search = '', filters = {}) {
    if (!Number.isInteger(cursor) || cursor < 0 || cursor > 500) throw new Error('This catalog page is unavailable.');
    const searching = key === 'search';
    if (searching && !search.trim()) return { games: [], next: null };
    const chosen = Array.isArray(filters?.providers) ? filters.providers.filter(id => this.sources.has(id)) : [];
    const compatible = [...this.sources.values()].filter(plugin =>
      (!chosen.length || chosen.includes(plugin.id)) &&
      (searching || plugin.sections.some(section => section[0] === key)));
    if (!compatible.length) return { games: [], next: null };
    const results = await Promise.allSettled(compatible.map(plugin => this.#page(plugin, key, cursor, searching ? search : '')));
    const pages = results.filter(result => result.status === 'fulfilled').map(result => result.value);
    if (!pages.length) throw results[0].reason;
    const merged = interleave(pages);
    const genre = searching && typeof filters?.genre === 'string' && /^[a-z-]{1,30}$/.test(filters.genre) ? filters.genre : '';
    const category = new Map([['fps', /^(?:fps|first-person-shooter|shooter)$/], ['rpg', /^(?:rpg|role-playing)$/]]);
    const matchesGenre = game => !genre || game.genres?.some(value => category.get(genre)?.test(value) || value === genre);
    let games = merged.games.filter(game => !game.genres.length || matchesGenre(game));
    const limit = Number.isSafeInteger(filters?.maxBytes) && filters.maxBytes > 0 ? filters.maxBytes : 0;
    if (limit || genre) {
      const sized = [];
      for (let index = 0; index < games.length; index += 5) {
        const batch = await Promise.all(games.slice(index, index + 5).map(game =>
          limit || (genre && !game.genres.length) ? this.detail(game).catch(() => game) : game));
        sized.push(...batch.filter(game => matchesGenre(game) && (!limit || (game.downloadSize > 0 && game.downloadSize <= limit))));
      }
      games = sized;
    }
    return { ...merged, games };
  }
  shared(providerId, pathname) {
    const provider = this.sources.get(providerId);
    const page = provider?.pageAddress(pathname, provider.config.baseUrl);
    if (!page) throw new Error('Enable this game’s catalog provider to open the link.');
    return this.detail({ id: idFor(page), page, origin: 'web', provider: provider.displayName, providerId });
  }
  async detail(game) {
    const existing = this.find(game?.id) || game;
    if (existing?.detailLoaded) return existing;
    const provider = this.sources.get(existing?.providerId) || [...this.sources.values()].find(plugin =>
      safeUrl(existing?.page, plugin.config.baseUrl, plugin.config)?.origin === new URL(plugin.config.baseUrl).origin);
    const page = provider?.pageAddress(existing?.page, provider.config.baseUrl);
    if (!page || existing.id !== idFor(page)) throw new Error('This game’s source page is unavailable.');
    const html = await provider.resolvePageAsync(page);
    const detail = await provider.readDetails(html, existing);
    if (!detail.title) detail.title = new URL(page).pathname.split('/').filter(Boolean).pop().replace(/-free-download(?:\.html)?$/i, '').replace(/-/g, ' ');
    this.#remember([detail]);
    return this.find(detail.id);
  }
}
module.exports = { Catalog, sections, onlineId, artworkUrl, artworkVariants, artworkRedirect, productPage, configureSources, sourceFor };

