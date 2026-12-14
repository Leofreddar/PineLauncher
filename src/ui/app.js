import { icon } from './icons.js';

const main = document.querySelector('#main');
const primary = document.querySelector('#primary');
const backbar = document.querySelector('#backbar');
const search = document.querySelector('#search');
const settingsButton = document.querySelector('#settings');
const modal = document.querySelector('#modal');
const approval = document.querySelector('#approval');
const toast = document.querySelector('#toast');
const viewer = document.querySelector('#viewer');
const menu = document.querySelector('#game-menu');
document.querySelector('#search-icon').innerHTML = icon('search', 16);
document.querySelector('#clear-search').innerHTML = icon('close', 13);
settingsButton.innerHTML = icon('settings', 18);

const state = {
  tab: 'library', view: 'tab', id: '', collection: '', query: '', detailBack: null,
  library: { local: [], saved: [], sections: [] }, store: new Map(), shelves: new Map(),
  results: null, request: 0, feedback: null, launches: new Map(), preferencesMigrations: new Map(), draft: null,
  filters: { providers: [], genre: '', maxBytes: 0 },
  tabs: new Map(),
  history: [], forward: [], downloads: [], running: new Map(), installLocation: null, pendingDownload: null, viewer: null
};
const navItems = [['library', 'Library', 'library'], ['downloads', 'Downloads', 'download'], ['browse', 'Browse', 'compass']];
primary.innerHTML = navItems.map(([tab, label, glyph]) =>
  '<button class="top-link" data-action="' + tab + '">' + icon(glyph, 16) + label + '</button>').join('');
const navButtons = [...primary.querySelectorAll('button'), settingsButton];
let toastTimer;
let searchTimer;
let rateTimer;
let transferFrame;
let dragTarget;
let dragSource;
let approvalRequest;
let queuedStorage;
let lastSide = { at: 0, direction: 0, origin: '' };

const tokens = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const escape = value => String(value ?? '').replace(/[&<>"']/g, char => tokens[char]);

function button(label, glyph, action, style = '', id = '', disabled = false) {
  return '<button class="button ' + style + '" data-action="' + action + '" data-id="' + escape(id) + '"' +
    (disabled ? ' disabled' : '') + '>' + (glyph ? icon(glyph, 16) : '') + escape(label) + '</button>';
}
function iconButton(label, glyph, action, id) {
  return '<button class="button ghost compact icon-button" data-action="' + action + '" data-id="' + escape(id) +
    '" aria-label="' + escape(label) + '" title="' + escape(label) + '">' + icon(glyph, 15) + '</button>';
}

function dialogClose(action = 'close') {
  return '<button type="button" class="modal-close" data-action="' + action + '" aria-label="Close dialog">' + icon('close') + '</button>';
}

async function invoke(name, ...args) {
  const result = await window.pine[name](...args);
  if (result.error) throw new Error(result.error);
  return result.value;
}

function remember(entries) {
  for (const game of entries) state.store.set(game.id, { ...state.store.get(game.id), ...game });
}

async function refresh() {
  state.library = await invoke('library');
  return state.library.incoming;
}

function find(id) {
  return state.library.local.find(game => game.id === id) || state.store.get(id) ||
    state.library.saved.find(game => game.id === id) || state.downloads.find(item => item.game.id === id)?.game;
}

function coverSrc(game) {
  return artworkSrc(game, game.cover) || (game.catalogCover && 'store-art?src=' + encodeURIComponent(game.catalogCover)) ||
    (game.coverLookup && 'lookup-art?id=' + encodeURIComponent(game.id));
}

function artworkSrc(game, source) {
  return source && (game.origin === 'local' ? source : 'store-art?src=' + encodeURIComponent(source));
}

function image(src, attrs = '') {
  return '<img src="' + escape(src) + '" alt="" decoding="async" draggable="false" ' + attrs + '>';
}

function gameImage(sources, glyph, size, attrs = '') {
  const [first, ...fallback] = [...new Set(sources.filter(Boolean))];
  if (!first) return icon(glyph, size);
  return image(first, attrs + ' data-artwork="' + escape(JSON.stringify(fallback)) + '"') +
    '<span class="artwork-missing" hidden>' + icon(glyph, size) + '</span>';
}

function tileIcon(game, lazy = false) {
  const sources = game.origin === 'local' ? [game.cover, game.icon,
    game.catalogIcon && 'store-art?src=' + encodeURIComponent(game.catalogIcon), coverSrc(game), game.screenshots?.[0]] :
    [...[game.icon, game.cover, game.screenshots?.[0]].map(source => artworkSrc(game, source)), coverSrc(game)];
  return '<span class="tile-icon ' + (game.origin === 'local' ? '' : 'online') + '">' +
    gameImage(sources, 'games', 25, lazy ? 'loading="lazy"' : '') + '</span>';
}

function empty(title, glyph = 'library', message = '', action = '') {
  return '<div class="empty"><div class="empty-symbol">' + icon(glyph, 26) + '</div><h2>' + escape(title) +
    '</h2>' + (message ? '<p>' + escape(message) + '</p>' : '') + action + '</div>';
}

function header(title, actions = '') {
  return '<div class="page-heading' + (title ? '' : ' commands-only') + '">' + (title ? '<h1>' + escape(title) + '</h1>' : '') +
    '<div class="heading-actions">' + actions + '</div></div>';
}

function loading(text) {
  return '<div class="loading" role="status"><span class="spinner">' + icon('spinner', 15) + '</span>' + escape(text) + '</div>';
}

function libraryStatus(session, provider) {
  if (!session) return provider || '';
  if (session.stopping) return 'Stopping…';
  return session.ready ? 'Running' : 'Starting · ' + (session.percent || 0) + '%';
}

function libraryStop(session, id) {
  return '<button class="button ghost icon-button library-stop" data-action="stop" data-id="' + escape(id) +
    '" aria-label="' + (session.stopping ? 'Stopping' : 'Stop') + '"' + (session.stopping ? ' disabled' : '') +
    '>' + icon('stop', 15) + '</button>';
}

function libraryPage() {
  const categories = state.library.categories || [];
  const groups = new Map([...categories.map(category => [category.id, []]), ['', []]]);
  const entries = [...state.library.local, ...state.library.saved];
  const byId = new Map(entries.map(game => [game.id, game]));
  const games = state.library.order ? state.library.order.map(id => byId.get(id)).filter(Boolean) : entries;
  for (const game of games) (groups.get(game.category) || groups.get('')).push(game);
  const heading = header('', button('New category', 'plus', 'category-add', 'ghost library-command') +
    button('Import game', 'plus', 'import', 'primary-button library-command')) + libraryDownload();
  const notices = '<div id="library-no-matches" hidden>' + empty('No matching games', 'search') + '</div>' +
    (!games.length && !categories.length && !state.downloads.length ?
      '<div id="library-empty">' + empty('No games in your library') + '</div>' : '');
  if (!games.length && !categories.length) return heading + notices;
  return heading + notices + [...categories, {id:'', title:categories.length ? 'Uncategorized' : ''}].map(category => {
    const cards = groups.get(category.id)
      .map(game => {
        const session = state.running.get(game.id);
        const status = libraryStatus(session, game.provider);
        return '<div class="library-entry' + (session ? ' library-entry-active' : '') + '"><button class="library-card" draggable="true" data-action="detail" data-id="' +
          escape(game.id) + '" data-game-title="' + escape(game.title) + '">' + tileIcon(game, true) +
          '<span class="library-name"><span class="name">' + escape(game.title) + '</span>' +
          '<small' + (status ? '' : ' hidden') + '>' + escape(status) + '</small></span></button>' +
          (session ? libraryStop(session, game.id) : '') + '</div>';
      }).join('');
    const title = category.title ? '<div class="category-heading"><h2>' + (category.icon ? icon(category.icon) : '') +
      escape(category.title) + '</h2>' + (category.id ? button('Edit', '', 'category-edit', 'ghost compact', category.id) : '') + '</div>' : '';
    return '<section class="library-group" data-category="' + escape(category.id) + '">' + title +
      '<div class="library-grid">' + cards + '</div></section>';
  }).join('');
}

function updateLibrarySessions(previous) {
  for (const card of main.querySelectorAll('.library-card')) {
    const id = card.dataset.id;
    const session = state.running.get(id);
    if (!session && !previous.has(id)) continue;
    const entry = card.parentElement;
    const status = card.querySelector('.library-name small');
    const text = libraryStatus(session, find(id)?.provider);
    if (status.textContent !== text) status.textContent = text;
    status.hidden = !text;
    entry.classList.toggle('library-entry-active', Boolean(session));
    const stop = entry.querySelector('.library-stop');
    if (!session) stop?.remove();
    else if (!stop) entry.insertAdjacentHTML('beforeend', libraryStop(session, id));
    else {
      stop.disabled = session.stopping;
      stop.setAttribute('aria-label', session.stopping ? 'Stopping' : 'Stop');
    }
  }
}

function filterLibrary() {
  const query = state.query.toLowerCase();
  let matches = false;
  for (const group of main.querySelectorAll('.library-group')) {
    let visible = false;
    for (const card of group.querySelectorAll('.library-card')) {
      const hide = Boolean(query) && !card.dataset.gameTitle.toLowerCase().includes(query);
      card.parentElement.hidden = hide;
      if (!hide) visible = true;
    }
    group.hidden = Boolean(query) && !visible;
    if (visible) matches = true;
  }
  const blank = main.querySelector('#library-empty');
  if (blank) blank.hidden = Boolean(query);
  main.querySelector('#library-no-matches').hidden = !query || matches;
}

function cardMarkup(games) {
  return games.map(game => {
    return '<button class="card' + (game.origin === 'web' ? ' card-web' : '') + '" data-action="detail" data-id="' + escape(game.id) +
    '"><span class="cover">' + gameImage([coverSrc(game), artworkSrc(game, game.screenshots?.[0])], 'games', 25, 'loading="lazy"') +
      (game.provider ? '<span class="provider-badge">' + escape(game.provider) + '</span>' : '') +
      '</span><span class="name">' + escape(game.title) + '</span></button>';
  }).join('');
}

function cards(games) {
  return '<div class="cards">' + cardMarkup(games) + '</div>';
}

function shelf(key, label, expanded = false) {
  const current = state.shelves.get(key);
  if (!current || !current.games.length) return '';
  const count = expanded ? current.games.length : current.count;
  const more = current.games.length > count || current.next !== null;
  const title = expanded ? '' : '<div class="shelf-head"><h2>' + escape(label) +
    '</h2><button class="text-button" data-action="collection" data-id="' + key +
    '" aria-label="View all ' + escape(label) + '">View all' + icon('chevron', 15) + '</button></div>';
  return '<section class="shelf" aria-label="' + escape(label) + '">' + title +
    cards(current.games.slice(0, count)) + (more ? '<div class="shelf-foot">' +
      button(current.busy ? 'Loading…' : 'Load more', 'down', 'load-more', 'ghost compact', key, current.busy) +
      '</div>' : '') + '</section>';
}

function browsePage() {
  const collectionLabel = state.library.sections.find(([key]) => key === state.collection)?.[1];
  const collection = state.view === 'collection' && !state.query;
  if (state.query || collection) {
    const results = state.results;
    const active = Number(!!state.filters.genre) + Number(!!state.filters.maxBytes) + Number(!!state.filters.providers.length);
    const filterButton = button(active ? `Filters (${active})` : 'Filters', 'filter', 'search-filters', 'ghost compact');
    const toolbar = header(collection ? collectionLabel : 'Search results', filterButton);
    if (collection && !active) return toolbar + shelf(state.collection, collectionLabel, true);
    return toolbar + (results === null ? loading(collection ? 'Loading games…' : 'Searching…') :
      results.error ? empty('Search unavailable', 'search', results.error) :
      (results.games.length ? cards(results.games) : empty(results.next === null ? 'No games found' : 'No matches on these pages', 'search')) +
      (results.next !== null ? '<div class="shelf-foot">' +
      button('Load more', 'down', 'more-search', 'ghost compact', '', results.busy) + '</div>' : ''));
  }
  const visible = state.library.sections.map(([id, label]) => shelf(id, label)).join('');
  return visible || ([...state.shelves.values()].some(entry => entry.busy) ?
    loading('Loading games…') : empty('Browse unavailable', 'compass', '', button('Try again', 'update', 'retry')));
}

const browseGenres = [['action', 'Action'], ['adventure', 'Adventure'], ['fps', 'FPS'], ['horror', 'Horror'],
  ['indie', 'Indie'], ['open-world', 'Open world'], ['racing', 'Racing'], ['rpg', 'RPG'], ['simulation', 'Simulation'],
  ['sports', 'Sports'], ['strategy', 'Strategy']];

function showFilters() {
  const filters = state.filters;
  const options = (values, chosen) => values.map(([value, name]) => '<option value="' + escape(value) + '"' +
    (value === chosen ? ' selected' : '') + '>' + escape(name) + '</option>').join('');
  const sources = state.library.providers || [];
  modal.innerHTML = dialogClose() + '<h2 id="modal-heading">Search filters</h2><form id="browse-filter-form" class="browse-filter-form">' +
    (state.view === 'collection' ? '' : '<label>Category<select name="genre">' + options([['', 'Any category'], ...browseGenres], filters.genre) + '</select></label>') +
    '<label>Download size<select name="size">' + options([[0, 'Any size'], ...[1, 5, 10, 25, 50, 100].map(gb => [gb * 1000 ** 3,
      'Up to ' + gb + ' GB'])], filters.maxBytes) + '</select></label>' +
    '<fieldset><legend>Game providers</legend>' + sources.map(source => '<label><input type="checkbox" name="provider" value="' +
      escape(source.id) + '"' + (!filters.providers.length || filters.providers.includes(source.id) ? ' checked' : '') + '>' +
      escape(source.displayName) + '</label>').join('') + '</fieldset><div class="modal-note" role="status" hidden></div>' +
    '<div class="modal-actions">' + button('Clear filters', '', 'clear-filters', 'ghost') + '<button class="button primary-button" type="submit">Apply filters</button></div></form>';
  modal.querySelector('[data-action="clear-filters"]').type = 'button';
  modal.showModal();
  modal.querySelector('select').focus();
}

function applyFilters(filters) {
  state.filters = filters;
  state.results = null;
  modal.close();
  if (state.view === 'collection' && !filters.providers.length && !filters.maxBytes) { state.request++; return renderPage(); }
  return catalogSearch();
}

function formatBytes(bytes) {
  if (!Number.isFinite(bytes)) return '—';
  return bytes >= 1000 ** 3 ? (bytes / 1000 ** 3).toFixed(2) + ' GB' :
    bytes >= 1000 ** 2 ? (bytes / 1000 ** 2).toFixed(1) + ' MB' : (bytes / 1000).toFixed(0) + ' KB';
}

const downloadPhases = {
  queued: 'Queued', connecting: 'Finding download…', downloading: 'Downloading…',
  checking: 'Checking archive…', extracting: 'Extracting files…', setup: 'Setup required',
  'running-setup': 'Running setup…', installing: 'Adding to Library…',
  'choose-target': 'Choose a launch file', 'files-only': 'Extracted · No playable executable', done: 'Installed', failed: 'Download failed',
  cancelling: 'Cancelling…', cancelled: 'Cancelled'
};
const isCurrent = item => !['done', 'failed', 'files-only', 'cancelled'].includes(item.phase);
const transferFor = game => state.downloads.find(item => item.game.id === (game.catalogId || game.id));
const hasLibraryInstall = item => item?.localId && state.library.local.some(game => game.id === item.localId && game.installed);

function downloadLabel(game, transfer) {
  return game.downloadSize ? 'Download · ' + formatBytes(game.downloadSize) : 'Download';
}

function transferProgress(transfer, detailed = false) {
  const display = transferDisplay(transfer, detailed);
  return '<span class="transfer-status"' + (display.meter ? '' : ' role="status"') + '>' + escape(display.text) + '</span>' +
    (display.meter ? '<progress class="transfer-meter" aria-label="Download progress" max="100"' +
      (display.percent === null ? '' : ' value="' + display.percent + '"') + '></progress>' : '');
}

function transferDisplay(transfer, detailed) {
  if (Number.isInteger(transfer.operationPercent) && ['checking', 'extracting'].includes(transfer.phase)) {
    return { text: (transfer.message || downloadPhases[transfer.phase]) + ' · ' + transfer.operationPercent + '%',
      meter: true, percent: transfer.operationPercent };
  }
  const progress = transfer.progress;
  if (progress && !progress.message) {
    const total = progress.overallTotal;
    const percent = total ? Math.min(100, Math.floor(100 * progress.overallBytes / total)) : null;
    const hasRate = !transfer.paused && Date.now() < progress.validUntil;
    const speed = hasRate ? ' · ' + formatBytes(progress.rate) + '/s' : '';
    const eta = hasRate && progress.eta ? ' · ETA ' + etaText(progress.eta) : '';
    const peers = detailed && !transfer.paused && progress.peers > 0 ?
      ' · ' + progress.peers + (progress.peers === 1 ? ' peer' : ' peers') : '';
    return { text: (transfer.paused ? 'Paused · ' : '') + transferBytes(progress.overallBytes, total) +
      (percent === null ? '' : ' · ' + percent + '%') + speed + eta + peers, meter: true, percent,
      expires: hasRate ? progress.validUntil : 0 };
  }
  const message = transfer.paused ? 'Paused' : transfer.phase === 'failed' && transfer.setup && !detailed ? 'Setup failed' :
    ((detailed || ['connecting', 'checking', 'extracting', 'failed', 'choose-target'].includes(transfer.phase)) && transfer.message) ||
    downloadPhases[transfer.phase] || '';
  const bytes = transfer.phase === 'done' && transfer.received > 0 ? ' · ' + transferBytes(transfer.received, transfer.total) : '';
  return { text: message + bytes };
}

function transferBytes(received, total) {
  const reference = total || received;
  const [unit, scale] = reference >= 1e9 ? ['GB', 1e9] : reference >= 1e6 ? ['MB', 1e6] :
    reference >= 1000 ? ['KB', 1000] : ['B', 1];
  const places = scale >= 1e6 ? 1 : 0;
  const value = bytes => (bytes / scale).toFixed(places).replace(/\.0$/, '') + unit;
  const step = scale / 10 ** places;
  const shown = total && received < total ? Math.floor(received / step) * step : received;
  return value(shown) + (total ? '/' + value(total) : '');
}

function etaText(seconds) {
  if (seconds < 10) return '<10s';
  if (seconds < 60) return Math.ceil(seconds / 5) * 5 + 's';
  const minutes = Math.ceil(seconds / 60);
  if (minutes < 60) return minutes + 'm';
  const hours = Math.floor(minutes / 60);
  if (hours >= 24) return Math.floor(hours / 24) + 'd ' + (hours % 24) + 'h';
  return hours + 'h ' + (minutes % 60) + 'm';
}
function transferPrimary(item) {
  const { id } = item.game;
  if (item.canPause) return button(item.paused ? 'Resume' : 'Pause', item.paused ? 'play' : 'pause',
    item.paused ? 'download-resume' : 'download-pause', 'ghost compact', id);
  if (item.setup && ['setup', 'failed'].includes(item.phase)) return button('Run setup', 'play', 'download-setup', 'ghost compact', id);
  if (item.phase === 'done' && hasLibraryInstall(item)) return button('View in Library', 'library', 'download-open', 'ghost compact', id);
  if (item.phase === 'choose-target') return button('Choose launch file', 'folder', 'download-target', 'ghost compact', id);
  if (item.phase === 'files-only') return button('Open extracted files', 'folder', 'download-files', 'ghost compact', id);
  if (item.phase === 'failed' && item.extracted) return button('Retry installation', 'update', 'download-install', 'ghost compact', id);
  if (item.phase === 'failed') return button('Retry', 'update', 'download', 'ghost compact', id);
  return '';
}

function transferActions(item, history = false) {
  const primary = transferPrimary(item);
  if (item.canCancel) {
    const start = history && item.phase === 'queued' ? button('Start now', 'play', 'download-start-now', 'ghost compact', item.game.id) : '';
    const queue = history && ['connecting', 'downloading'].includes(item.phase) &&
      state.downloads.some(other => other !== item && isCurrent(other) && !other.paused) ?
      iconButton('Move to queue', 'down', 'download-requeue', item.game.id) : '';
    return start + primary + queue + iconButton('Cancel download', 'stop', 'download-cancel', item.game.id);
  }
  if (history && item.canUninstall) return primary + iconButton('Uninstall', 'eject', 'library-uninstall', item.game.id);
  if (history && item.canClear) return primary + iconButton('Clear from downloads', 'close', 'download-clear', item.game.id);
  return primary;
}

function transferRow(item, queued = false) {
  const { game } = item;
  const installed = hasLibraryInstall(item);
  const destination = installed || game.page;
  const link = destination ? '<button class="transfer-link" data-action="' + (installed ? 'download-open' : 'detail') +
    '" data-id="' + escape(game.id) + '">' :
    '<div class="transfer-link">';
  return '<article class="transfer-card"' + (queued ? ' draggable="true" data-download-queue="' + escape(game.id) + '"' : '') + '>' +
    link + tileIcon(game) +
    '<span class="transfer-summary"><span class="name">' + escape(game.title) + '</span>' +
    '<small>' + escape(game.provider || '') + (item.update ? ' · Update' : '') + '</small>' +
    '<span data-transfer="' + escape(game.id) + '">' + transferProgress(item) + '</span></span>' + (destination ? '</button>' : '</div>') +
    '<div class="transfer-actions">' + transferActions(item, true) + '</div></article>';
}

function libraryDownload() {
  const active = state.downloads.filter(item => isCurrent(item) && !item.paused && item.phase !== 'queued');
  const visible = active.length ? active : state.downloads.filter(item => item.phase === 'done')
    .sort((a, b) => (b.finishedAt ?? b.at) - (a.finishedAt ?? a.at)).slice(0, 1);
  return visible.length ? '<section class="library-download" aria-label="Downloads"><div class="downloads-heading">' +
    '<h2>Downloads</h2><button class="text-button" data-action="downloads">View all' + icon('chevron', 15) + '</button></div>' +
    '<div class="download-list">' + visible.map(item => transferRow(item)).join('') + '</div></section>' : '';
}

function downloadsPage() {
  const items = state.downloads.filter(item => !state.query ||
    (item.game.title + ' ' + item.game.provider).toLowerCase().includes(state.query.toLowerCase()));
  const current = items.filter(item => isCurrent(item) && item.phase !== 'queued');
  const queued = items.filter(item => item.phase === 'queued').sort((a, b) => (a.queueOrder ?? a.at) - (b.queueOrder ?? b.at));
  const recent = items.filter(item => !isCurrent(item));
  const group = (title, records, drag = false, actions = '') => records.length ? '<section class="downloads-group"><div class="downloads-heading"><h2>' + title +
    '</h2>' + actions + '</div><div class="download-list">' + records.map(item => transferRow(item, drag)).join('') + '</div></section>' : '';
  return header('', button('Install location', 'folder', 'install-location', 'ghost')) +
    (items.length ? group('Current', current) + group('Queue', queued, true) + group('Recent', recent, false,
      recent.some(item => item.canClear) ? '<button class="text-button" data-action="download-clear-recent">' + icon('close', 14) + 'Clear recent</button>' : '') :
    empty(state.query ? 'No matching downloads' : 'No downloads yet', 'download'));
}

function settingsPage() {
  const { theme, motion, updates, hour, keepAwake, downloadProxies } = state.preferences;
  const options = (values, chosen) => values.map(([value, name]) => '<option value="' + value + '"' +
    (value === chosen ? ' selected' : '') + '>' + name + '</option>').join('');
  return '<div class="settings-layout"><form id="settings-form" class="browse-filter-form">' +
    '<h2>Appearance</h2><label>Theme<select name="theme">' + options([['dark', 'Dark'], ['light', 'Light'], ['system', 'Match Windows']], theme) +
    '</select></label><label>Animations<select name="motion">' + options([['system', 'Match Windows'], ['reduced', 'Reduced']], motion) +
    '</select></label><h2>Game updates</h2><label>Download updates<select name="updates">' + options([
      ['anytime', 'Automatically when PineLauncher is open'], ['scheduled', 'At a scheduled time'], ['manual', 'Only when I check']], updates) +
    '</select></label><label class="schedule-hour"' + (updates === 'scheduled' ? '' : ' hidden') + '>Start hour<select name="hour">' +
    options(Array.from({ length: 24 }, (_, i) => [i, String(i).padStart(2, '0') + ':00']), hour) + '</select></label>' +
    '<label class="settings-check"><input type="checkbox" name="keepAwake"' + (keepAwake ? ' checked' : '') +
    '>Keep the computer awake during downloads</label><h2>Download network</h2>' +
    '<label>Fallback proxies<textarea rows="3" maxlength="750" name="downloadProxies" spellcheck="false">' +
    escape((downloadProxies || []).join('\n')) + '</textarea><small>One trusted HTTP or HTTPS proxy per line.</small></label>' +
    '<button class="button primary-button" type="submit">Save settings</button></form><section class="browse-filter-form">' +
    button('Check for game updates', 'update', 'check-updates', 'ghost') + '<h2>PineLauncher updates</h2>' +
    button(state.launcherUpdate ? 'Download ' + state.launcherUpdate : 'Check for launcher updates', 'update',
      state.launcherUpdate ? 'open-launcher-update' : 'check-launcher-update', 'ghost') +
    '<form id="open-link-form" class="browse-filter-form">' +
    '<h2>Shared game</h2><label>PineLauncher link<input name="link" required placeholder="pinelauncher://…" maxlength="700"></label>' +
    '<button class="button ghost" type="submit">Open link</button></form></section></div>';
}

function applyPreferences(value) {
  state.preferences = value;
  document.documentElement.dataset.theme = value.theme === 'system' ? (systemTheme.matches ? 'dark' : 'light') : value.theme;
  document.documentElement.dataset.motion = value.motion;
}
const systemTheme = matchMedia('(prefers-color-scheme: dark)');
systemTheme.addEventListener('change', () => { if (state.preferences?.theme === 'system') applyPreferences(state.preferences); });

function details(game) {
  const saved = state.library.saved.some(item => item.id === game.id);
  const local = game.origin === 'local';
  const linked = !local && state.library.local.find(item => item.catalogId === game.id);
  const running = state.running.get(game.id) || state.launches.has(game.id) && { stopping: false };
  const transfer = transferFor(game);
  const restorable = state.library.restorable?.includes(game.id);
  const canDownload = !local && game.origin !== 'steam' && Boolean(game.page);
  const canStartDownload = canDownload && game.downloadable !== false;
  const downloadAction = linked || !local && hasLibraryInstall(transfer) ?
    button('View in Library', 'library', 'download-open', 'primary-button', game.id) :
    canDownload && transfer && (isCurrent(transfer) || transfer.setup || transfer.extracted || transfer.archiveReceived) ? transferActions(transfer) :
    canStartDownload && !restorable ? button(downloadLabel(game, transfer), 'download', 'download', 'primary-button', game.id) : '';
  const actions = local ? game.installed && !game.launchBlocked ?
    (running ? button(running.stopping ? 'Stopping…' : running.ready ? 'Stop' : 'Starting · ' + (running.percent || 0) + '%',
      'stop', 'stop', 'primary-button', game.id, running.stopping) :
      button('Play', 'play', 'play', 'primary-button', game.id)) :
    button(game.launchBlocked ? 'Import a game' : 'Locate executable', 'folder', game.launchBlocked ? 'import' : 'library-relocate', 'primary-button', game.id) :
    linked ? '' : button(saved ? 'Remove from Library' : 'Add to Library', saved ? 'check' : 'plus', saved ? 'remove' : 'save', 'ghost', game.id);
  const savedNotice = state.library.saved.find(item => item.id === game.id)?.installIssue;
  const info = game.launchBlocked ? '<p class="feedback">This entry points to PineLauncher.exe. Import the game’s own executable from its installation folder.</p>' :
    state.feedback?.id === game.id ? '<div class="feedback' + (state.feedback.ok ? ' ok' : '') +
      '" role="status">' + escape(state.feedback.text) + '</div>' : savedNotice ? '<p class="feedback">' + escape(savedNotice) + '</p>' : '';
  const cover = game.cover || game.catalogCover ? coverSrc(game) : '';
  const screenshots = game.screenshots?.length ? '<section class="detail-section"><h2>Screenshots</h2><div class="screenshots">' +
    game.screenshots.map((src, index) => '<button data-action="show-shot" data-id="' + index +
      '" aria-label="View screenshot ' + (index + 1) + '">' + image(screenshotSrc(game, src), 'loading="lazy"') + '</button>')
      .join('') + '</div></section>' : '';
  const provider = game.provider || (game.origin === 'steam' ? 'Steam' : '');
  const mirrors = canDownload && !linked && !restorable && game.mirrors?.length && (!transfer ||
    (['failed', 'cancelled'].includes(transfer.phase) && !transfer.setup && !transfer.extracted)) ?
    button('Mirrors', 'external', 'select-mirror', 'ghost', game.id) : '';
  const queue = canStartDownload && !linked && !restorable && state.downloads.some(isCurrent) &&
    (!transfer || ['failed', 'cancelled'].includes(transfer.phase) && !transfer.archiveReceived) ?
    button('Add to queue', 'download', 'queue-download', 'ghost', game.id) : '';
  const editor = local || saved && transfer?.canUninstall ? '<button class="button ghost icon-button" data-action="library-edit" data-id="' + escape(game.id) +
    '" aria-label="Game options" title="Game options">' + icon('more', 18) + '</button>' : '';
  const activity = transfer ? '<div class="feedback' + (transfer.phase === 'failed' ? '' : ' ok') +
    '" data-transfer="' + escape(transfer.game.id) + '" data-detailed="true">' + transferProgress(transfer, true) + '</div>' : '';
  const migration = state.preferencesMigrations.get(game.id);
  const preferences = migration ? '<div class="feedback"><p>This game needs its older Windows preferences. PineLauncher keeps a backup when it moves them into game storage.</p>' +
    button(running ? 'Move preferences and restart' : 'Move preferences and play', 'folder', 'migrate-preferences', '', game.id,
      Boolean(running?.stopping)) + '</div>' : '';
  return '<div class="detail-content">' + (provider ? '<p class="detail-provider">' + escape(provider) + '</p>' : '') +
    '<div class="detail-lead">' + tileIcon(game) + '<h1>' + escape(game.title) + '</h1></div><div class="detail-actions">' +
    (local ? actions + editor + downloadAction : downloadAction + queue + mirrors + actions + editor) +
    button('Share', 'share', 'share', 'ghost', game.id) +
    (!local ? '<button class="text-button" data-action="store" data-id="' + escape(game.id) + '">Source' +
      icon('external', 13) + '</button>' : '') +
    '</div>' + info + preferences + activity +
    (cover ? image(cover, 'class="detail-hero"') : '') +
    (game.metadataProvider ? '<p class="detail-provider">Game details from ' + escape(game.metadataProvider) + '</p>' : '') +
    (game.description ? '<section class="detail-section"><h2>Overview</h2><p>' + escape(game.description) + '</p></section>' : '') +
    screenshots + (game.requirements ? '<section class="detail-section"><h2>System Requirements</h2><p class="requirements">' +
      escape(game.requirements) + '</p></section>' : '') + '</div>';
}

function renderPage(reset = true, animate = false) {
  const scroll = reset ? 0 : main.scrollTop;
  const viewTop = scroll ? main.getBoundingClientRect().top : 0;
  const previous = scroll && [...main.querySelectorAll('.card')].find(card => card.getBoundingClientRect().bottom > viewTop);
  const anchor = previous && { offset: previous.getBoundingClientRect().top, id: previous.dataset.id,
    shelf: previous.closest('section')?.getAttribute('aria-label') };
  const game = state.view === 'detail' ? find(state.id) : null;
  const showBack = Boolean(game || state.tab === 'browse' && state.view === 'collection');
  if (showBack && backbar.hidden) {
    backbar.innerHTML = '<div><button class="text-button" data-action="back">' + icon('left', 16) + 'Back</button></div>';
  }
  backbar.hidden = !showBack;
  const page = game ? details(game) : state.tab === 'library' ? libraryPage() : state.tab === 'downloads' ? downloadsPage() :
    state.tab === 'settings' ? settingsPage() : browsePage();
  main.innerHTML = '<div class="page' + (animate ? ' page-enter' : '') + '">' + page + '</div>';
  if (!game && state.tab === 'library' && state.query) filterLibrary();
  main.scrollTop = scroll;
  if (anchor) {
    const next = [...main.querySelectorAll('.card')].find(card => card.dataset.id === anchor.id &&
      card.closest('section')?.getAttribute('aria-label') === anchor.shelf);
    if (next) main.scrollTop += next.getBoundingClientRect().top - anchor.offset;
  }
  updateTransfers();
}

function render(animate = true) {
  search.closest('.search').hidden = state.tab === 'settings';
  for (const element of navButtons) {
    if (state.tab === element.dataset.action) element.setAttribute('aria-current', 'page');
    else element.removeAttribute('aria-current');
  }
  renderPage(true, animate);
}

async function loadShelf(key, offset = 0) {
  const current = state.shelves.get(key) || { games: [], next: null, count: 12, busy: false };
  if (current.busy) return;
  current.busy = true;
  state.shelves.set(key, current);
  try {
    const data = await invoke('catalog', key, offset, '');
    if (offset === 0 && data.next !== null && data.games.length > 0 && data.games.length < 12) {
      try {
        const more = await invoke('catalog', key, data.next, '');
        data.games.push(...more.games);
        data.next = more.next;
      } catch {
        // Keep the first page if the provider's following page is temporarily unavailable.
      }
    }
    remember(data.games);
    current.games = [...new Map([...current.games, ...data.games].map(game => [game.id, game])).values()];
    current.next = data.next;
  } finally {
    current.busy = false;
  }
}

function startBrowse(retry = false) {
  const pending = [];
  for (const [key] of state.library.sections) {
    if (!state.shelves.has(key) || (retry && !state.shelves.get(key).games.length)) pending.push(loadShelf(key));
  }
  if (pending.length) void Promise.allSettled(pending).then(() => {
    if (state.tab === 'browse' && state.view === 'tab' && !state.query) renderPage(false, true);
  });
}

function go(tab) {
  if (tab === 'settings') {
    if (state.tab === 'settings') tab = state.settingsReturn || 'library';
    else state.settingsReturn = state.tab;
  }
  if (state.tab === tab && state.view === 'tab' && !state.query && main.firstElementChild) {
    main.scrollTop = 0;
    return;
  }
  const same = state.tab === tab;
  if (!same) state.tabs.set(state.tab, { position: locationState(), history: state.history, forward: state.forward });
  const stored = !same && state.tabs.get(tab);
  const position = stored?.position;
  state.history = stored?.history || [];
  state.forward = stored?.forward || [];
  state.request++;
  clearTimeout(searchTimer);
  Object.assign(state, position || { tab, view: 'tab', id: '', collection: '', query: '', results: null,
    feedback: null, filters: { providers: [], genre: '', maxBytes: 0 } });
  if (position) state.id = installedDetailId(position);
  search.value = state.query;
  if (tab === 'browse') startBrowse();
  render();
  if (position) {
    main.scrollTop = position.offset;
    if (position.results === null && (state.query && state.tab === 'browse' || filteredCollection())) void catalogSearch();
  }
}

async function openDetail(id) {
  if (id.startsWith('pinelauncher://catalog/')) {
    try {
      const game = await invoke('resolveShared', id);
      remember([game]);
      id = game.id;
    } catch (error) {
      announce(error.message, true);
      return;
    }
  }
  if (!find(id) && id.startsWith('steam-')) {
    const game = await invoke('detail', id).catch(() => null);
    if (game) remember([game]);
  }
  if (!find(id)) {
    announce('This game is unavailable in your library.', true);
    return;
  }
  if (state.view !== 'detail' || state.id !== id) pushHistory();
  state.query = '';
  search.value = '';
  state.view = 'detail';
  state.id = id;
  state.feedback = null;
  render();
  if (find(id).origin !== 'local' && !find(id).detailLoaded) {
    const game = await invoke('detail', id).catch(() => null);
    if (game) {
      remember([game]);
      if (state.view === 'detail' && state.id === id) renderPage(false);
    }
  }
}

function locationState() {
  return { tab: state.tab, view: state.view, id: state.id, collection: state.collection,
    catalogId: state.view === 'detail' ? find(state.id)?.catalogId : undefined,
    query: state.query, results: state.results, filters: state.filters, feedback: state.feedback, offset: main.scrollTop };
}
function installedDetailId(position) {
  return (position.catalogId && state.library.local.find(game => game.catalogId === position.catalogId)?.id) || position.id;
}
function pushHistory() {
  state.history.push(locationState());
  if (state.history.length > 50) state.history.shift();
  state.forward = [];
}
function moveHistory(direction) {
  if (direction < 0 && state.tab === 'settings') return go('settings');
  const from = direction < 0 ? state.history : state.forward;
  const to = direction < 0 ? state.forward : state.history;
  if (!from.length) return;
  to.push(locationState());
  const position = from.pop();
  state.request++;
  clearTimeout(searchTimer);
  Object.assign(state, position);
  state.id = installedDetailId(position);
  search.value = position.query;
  if (position.tab === 'browse' && position.results === null && (position.query || filteredCollection())) void catalogSearch();
  render(false);
  main.scrollTop = position.offset;
}

async function expandShelf(id, control) {
  const section = state.shelves.get(id);
  if (!section || section.busy) return;
  const grid = control.closest('.shelf').querySelector('.cards');
  const start = grid.childElementCount;
  const expanded = state.view === 'collection';
  const focused = document.activeElement === control;
  control.disabled = true;
  control.innerHTML = icon('spinner', 16) + 'Loading…';
  control.firstChild.classList.add('spinner');
  try {
    if (section.next !== null && (expanded || start + 12 > section.games.length)) {
      await loadShelf(id, section.next);
    }
    if (!expanded) section.count = Math.max(section.count, start + 12);
  } finally {
    if (control.isConnected) {
      const end = expanded ? section.games.length : section.count;
      grid.insertAdjacentHTML('beforeend', cardMarkup(section.games.slice(start, end)));
      for (let card = grid.children[start]; card; card = card.nextElementSibling) card.classList.add('card-enter');
      if (focused && (document.activeElement === control || document.activeElement === document.body)) {
        grid.children[start]?.focus({ preventScroll: true });
      }
      if (section.next === null && grid.childElementCount === section.games.length) {
        control.parentElement.remove();
      } else {
        control.innerHTML = icon('down', 16) + 'Load more';
        control.disabled = false;
      }
    }
  }
}

function screenshotSrc(game, source) {
  return game.origin === 'local' ? source : 'store-art?src=' + encodeURIComponent(source);
}
function showShot(index) {
  const game = find(state.id);
  const entries = game?.screenshots || [];
  if (!entries.length) return;
  const current = (index + entries.length) % entries.length;
  state.viewer = current;
  if (!viewer.open) viewer.innerHTML = '<div class="viewer-toolbar">' + button('Previous', 'left', 'shot-prev', 'ghost') +
    button('Next', 'right', 'shot-next', 'ghost') + button('Close', 'close', 'close-shot', 'ghost') + '</div><div class="viewer-stage"></div>';
  viewer.querySelector('.viewer-stage').innerHTML =
    '<img class="viewer-image" role="button" tabindex="0" aria-pressed="false" ' +
    'aria-label="Zoom in on screenshot ' + (current + 1) + '" src="' +
    escape(screenshotSrc(game, entries[current])) + '" alt="Screenshot ' + (current + 1) + '">';
  if (!viewer.open) viewer.showModal();
}

function toggleShotZoom(image, point) {
  const zoomed = image.getAttribute('aria-pressed') === 'true';
  if (!zoomed) {
    const box = image.getBoundingClientRect();
    const x = point ? 100 * (point.clientX - box.left) / box.width : 50;
    const y = point ? 100 * (point.clientY - box.top) / box.height : 50;
    image.style.transformOrigin = x + '% ' + y + '%';
  }
  image.setAttribute('aria-pressed', String(!zoomed));
  image.setAttribute('aria-label', (zoomed ? 'Zoom in on screenshot ' : 'Zoom out of screenshot ') + (state.viewer + 1));
}

viewer.addEventListener('click', event => {
  const image = event.target.closest('.viewer-image');
  if (image) { toggleShotZoom(image, event); return; }
  if (!event.target.closest('button')) viewer.close();
});
viewer.addEventListener('keydown', event => {
  const image = event.target.closest('.viewer-image');
  if (image && ['Enter', ' '].includes(event.key)) {
    event.preventDefault();
    toggleShotZoom(image);
  }
});
function announce(text, error = false) {
  clearTimeout(toastTimer);
  toast.classList.toggle('error', error);
  toast.innerHTML = icon(error ? 'warning' : 'check', 17) + '<span>' + escape(text) + '</span>';
  toast.hidden = false;
  toastTimer = setTimeout(() => { toast.hidden = true; }, error ? 6200 : 2800);
}

function showInstallLocation() {
  const { folder, recommended } = state.installLocation;
  modal.innerHTML = dialogClose() + '<h2 id="modal-heading">Game install location</h2><p class="launch-note">' +
    (folder ? 'New games will be installed here. Existing installs stay where they are.' :
      'Choose a folder for installed games. PineLauncher will check that it can write there.') +
    '</p><label class="form-label">Current choice</label><span class="chosen" title="' + escape(folder || recommended) + '">' +
    escape(folder || recommended) + '</span><div class="modal-note" role="status" hidden></div><div class="modal-actions">' +
    button('Choose folder', 'folder', 'install-choose', 'ghost') +
    button(folder && folder !== recommended ? 'Use recommended folder' : 'Use this folder', 'check', 'install-default', 'primary-button') +
    '</div>';
  if (!modal.open) modal.showModal();
}

function showImport(draft = null) {
  state.draft = draft;
  modal.innerHTML = dialogClose() + '<h2 id="modal-heading">Import a game</h2><form id="import-form">' +
    '<label class="form-label" for="game-target">Executable or disc image</label><div class="field-row"><input id="game-target" class="field" ' +
    'value="' + escape(draft?.target) + '" placeholder="Paste an executable or image path" spellcheck="false" autocomplete="off">' +
    button(draft ? 'Change' : 'Choose file', 'folder', 'pick-executable') + '</div>' +
    '<label class="form-label" for="game-title">Title</label><input class="field" id="game-title" maxlength="100" required ' +
    (draft ? '' : 'disabled ') + 'value="' + escape(draft?.title) + '" placeholder="Game title">' +
    (draft?.disc ? '<p class="launch-note">Setup runs inside AppContainer.</p>' :
    '<span class="form-label">Game folder</span><div class="field-row"><span class="chosen" title="' + escape(draft?.root) +
    '">' + escape(draft?.singleFile ? 'Executable only' : draft?.root || 'The executable’s folder') + '</span>' +
    button('Include game folder', '', 'pick-folder', '', '', !draft) +
    '</div>') +
    '<span class="form-label">Cover artwork (optional)</span><div class="field-row">' +
    (draft?.art ? '<img class="art-preview" src="' + escape(draft.art.preview) + '" alt="Artwork preview">' : '') +
    '<span class="chosen">' + escape(draft?.art?.name || 'No cover selected') + '</span>' +
    button('Choose image', 'image', 'pick-artwork', '', '', !draft) + '</div>' +
    '<div class="modal-note" role="status" hidden></div><div class="modal-actions">' + button('Cancel', '', 'close', 'ghost') +
    '<button type="submit" class="button primary-button"' + (draft ? '' : ' disabled') + '>' +
    (draft?.disc ? 'Install from disc' : 'Import game') + '</button></div></form>';
  if (!modal.open) modal.showModal();
  const target = document.querySelector('#game-target');
  target.addEventListener('input', () => {
    modal.querySelector('[type=submit]').disabled = !target.value.trim();
  });
  if (!draft) target.focus();
}

function showTextEdit(id, field) {
  const game = find(id);
  const title = { title: 'Rename game', description: 'Set description', requirements: 'Edit requirements' }[field];
  const input = field === 'title' ? '<input class="field" name="value" aria-label="Game title" required maxlength="100" value="' +
    escape(game.title) + '">' : '<textarea name="value" aria-label="' + title + '" spellcheck="true" rows="8" maxlength="8000">' +
    escape(game[field]) + '</textarea>';
  modal.innerHTML = dialogClose() + '<h2 id="modal-heading">' + title + '</h2><form id="library-edit-form" data-id="' + escape(id) +
    '" data-field="' + field + '">' + input + '<div class="modal-note" role="status" hidden></div><div class="modal-actions">' +
    button('Cancel', '', 'close', 'ghost') + '<button type="submit" class="button primary-button">Save</button></div></form>';
  modal.showModal();
  modal.querySelector('input, textarea').focus();
}

function showCategory(id = '') {
  const item = (state.library.categories || []).find(category => category.id === id);
  modal.innerHTML = dialogClose() + '<h2 id="modal-heading">' + (item ? 'Edit category' : 'New category') +
    '</h2><form id="category-form" data-id="' + escape(id) + '" data-icon="' + escape(item?.icon || 'games') +
    '"><label class="form-label" for="category-name">Name</label><input id="category-name" class="field" required maxlength="70" value="' +
    escape(item?.title) + '"><label class="form-label" for="icon-search">Icon</label><input id="icon-search" class="field" placeholder="Search icons">' +
    '<div class="icon-grid" id="category-icons"></div><div class="modal-note" role="status" hidden></div><div class="modal-actions">' +
    (item ? button('Move up', 'up', 'category-up', 'ghost compact', id) + button('Move down', 'down', 'category-down', 'ghost compact', id) +
      button('Delete', 'trash', 'category-delete', 'ghost compact', id) : '') +
    button('Cancel', '', 'close', 'ghost') + '<button type="submit" class="button primary-button">Save</button></div></form>';
  const form = document.querySelector('#category-form');
  const filter = document.querySelector('#icon-search');
  function drawIcons() {
    const query = filter.value.trim().toLowerCase();
    document.querySelector('#category-icons').innerHTML = (state.library.categoryIcons || [])
      .filter(name => name.includes(query)).map(name => '<button data-action="pick-category-icon" data-id="' + name +
      '" class="icon-option" aria-label="' + name + '" aria-pressed="' + (form.dataset.icon === name) + '">' +
      icon(name, 19) + '<span>' + name + '</span></button>').join('');
  }
  filter.addEventListener('input', drawIcons);
  drawIcons();
  modal.showModal();
  modal.querySelector('#category-name').focus();
}

const menuActions = [
  ['Rename game', 'library-rename', 'rename'], ['Open folder', 'library-folder', 'folder'],
  ['Open text in Notepad', 'library-notepad', 'notes'],
  ['Remove from Library', 'library-remove', 'trash'], ['Uninstall', 'library-uninstall', 'eject'], ['Set icon', 'library-icon', 'image'],
  ['Set description', 'library-description', 'notes'], ['Add screenshots', 'library-screenshots', 'screenshots'],
  ['Edit requirements', 'library-requirements', 'requirements'], ['Relocate game', 'library-relocate', 'relocate'],
  ['Create desktop shortcut', 'desktop-shortcut', 'shortcut']
];

function gameMenu(game) {
  if (game.origin === 'local') return [
    ...menuActions.filter(([, action]) => action !== 'library-uninstall' || (game.installed && game.uninstallable))
  ];
  return [['Open game', 'detail', 'library'], ['Remove from Library', 'library-remove', 'trash'],
    ...(game.uninstallable || transferFor(game)?.canUninstall ? [['Uninstall', 'library-uninstall', 'eject']] : []),
    ['Create desktop shortcut', 'desktop-shortcut', 'shortcut']];
}

function drawApproval(title, description, actions, pathname) {
  approval.innerHTML = dialogClose('approval-dismiss') + '<h2 id="approval-heading">' + escape(title) + '</h2><p class="approval-copy">' +
    escape(description) + '</p>' + (pathname ? '<p class="chosen approval-path">' + escape(pathname) + '</p>' : '') +
    '<div class="modal-note" role="status" hidden></div><div class="modal-actions">' + actions + '</div>';
  if (!approval.open) approval.showModal();
  approval.querySelector('[data-action="approval-dismiss"]')?.focus();
}

function showStorage(status, unlimited = false) {
  approvalRequest = { type: 'storage', ...status };
  const dismiss = button(status.limit ? 'Keep limit' : 'Close', '', 'approval-dismiss', 'ghost');
  if (unlimited) {
    drawApproval('Allow unlimited storage?', status.title +
      ' could fill most of the available space on this drive. The new limit applies on the next launch.',
    dismiss + button('Allow unlimited', '', 'storage-unlimited-confirm', 'primary-button'));
    return;
  }
  const text = status.used ? status.title + ' used ' + (status.used / 1e9).toFixed(2) + ' GB and the session stopped. Your last completed save is available.' :
    status.title + ' can use ' + (status.limit ? status.limit + ' GB' : 'unlimited space') + ' in its isolated workspace.';
  const recovery = status.hasRecovery ? button('Open recovery copy', 'folder', 'open-recovery-storage', 'ghost', status.id) : '';
  drawApproval('Game storage', text, dismiss + recovery + (status.limit ?
    button('Unlimited…', '', 'storage-unlimited', 'ghost') +
    button('Increase to ' + (status.limit + 1) + ' GB', '', 'storage-increase', 'primary-button') : ''));
}

function showExternal(request) {
  if (!request) return;
  approvalRequest = { ...request, type: 'external' };
  const editor = request.kind === 'notepad' ? 'Notepad' : 'File Explorer';
  drawApproval('Open in ' + editor + '?', request.game + ' · ' + (request.kind === 'notepad' ? 'Open the selected text file.' : 'Open this folder.'),
    button('Cancel', '', 'approval-dismiss', 'ghost') + button('Open ' + editor, 'external', 'external-allow', 'primary-button'),
    request.target);
}

approval.addEventListener('close', () => {
  const request = approvalRequest;
  approvalRequest = null;
  if (request?.type === 'external') void invoke('externalDecision', request.token, false).catch(() => {});
  if (queuedStorage) {
    const status = queuedStorage;
    queuedStorage = null;
    showStorage(status);
  }
});

function showGameEditor(id) {
  const game = find(id);
  if (!game) return;
  modal.innerHTML = dialogClose() + '<h2 id="modal-heading">Edit ' + escape(game.title) + '</h2><div class="game-edit-actions">' +
    gameMenu(game).map(([label, action, glyph]) => button(label, glyph, action, '', id)).join('') +
    (game.installed && !game.launchBlocked ? button('Game storage', 'box', 'game-storage', '', id) +
      button('Open save data', 'folder', 'open-game-storage', '', id) +
      button('Play with clipboard write', 'copy', 'play-clipboard', '', id) : '') +
    '</div><div class="modal-note" role="status" hidden></div>';
  if (!modal.open) modal.showModal();
}

modal.addEventListener('close', () => { if (!modal.open) state.pendingDownload = null; });

function note(text, error = false) {
  const element = modal.querySelector('.modal-note');
  element.hidden = false;
  element.classList.toggle('error', error);
  element.textContent = text;
}

async function play(id, permission, confirmed) {
  state.launches.set(id, (state.launches.get(id) || 0) + 1);
  state.feedback = null;
  renderPage(false);
  try {
    await invoke('play', id, permission, confirmed);
  } catch (error) {
    state.feedback = { id, text: error.message };
    if (state.view !== 'detail' || state.id !== id) announce(error.message, true);
  } finally {
    const pending = state.launches.get(id) - 1;
    if (pending) state.launches.set(id, pending);
    else state.launches.delete(id);
    if (state.view === 'detail' && state.id === id) renderPage(false);
  }
}

async function catalogSearch(offset = 0) {
  const term = state.query;
  const key = term ? 'search' : filteredCollection() ? state.collection : '';
  if (!key || state.tab !== 'browse') return;
  const request = ++state.request;
  if (offset > 0) state.results.busy = true;
  if (offset > 0 || !main.querySelector('.loading')) renderPage(offset === 0);
  try {
    const data = await invoke('catalog', key, offset, term, state.filters);
    if (state.request !== request || state.query !== term) return;
    remember(data.games);
    const previous = offset ? state.results.games : [];
    const seen = new Set(previous.map(game => game.id));
    state.results = { ...data, games: [...previous, ...data.games.filter(game => !seen.has(game.id))] };
  } catch (error) {
    if (state.request !== request) return;
    state.results = { error: error.message };
  }
  if (state.view !== 'detail') renderPage(false);
}
function filteredCollection() {
  return state.view === 'collection' && (state.filters.providers.length > 0 || state.filters.maxBytes > 0);
}

async function action(name, id, control) {
  switch (name) {
    case 'library': case 'downloads': case 'browse': case 'settings': return go(name);
    case 'check-updates': {
      control.disabled = true;
      try {
        const queued = await invoke('checkUpdates');
        announce(queued ? queued + (queued === 1 ? ' update queued.' : ' updates queued.') : 'No newer verified releases found.');
      } finally { control.disabled = false; }
      return;
    }
    case 'check-launcher-update': {
      control.disabled = true;
      try {
        state.launcherUpdate = await invoke('checkLauncherUpdate');
        if (state.launcherUpdate) renderPage(false);
        else announce('No newer PineLauncher release found.');
      } finally { control.disabled = false; }
      return;
    }
    case 'open-launcher-update': return invoke('openLauncherUpdate', state.launcherUpdate);
    case 'retry': startBrowse(true); return renderPage();
    case 'detail': return openDetail(id);
    case 'collection':
      pushHistory(); state.view = 'collection'; state.collection = id; state.results = null;
      state.filters = { providers: [], genre: '', maxBytes: 0 }; return renderPage(true, true);
    case 'back': return moveHistory(-1);
    case 'clear-search':
      search.value = '';
      search.focus();
      return searchChanged();
    case 'search-filters': return showFilters();
    case 'clear-filters': return applyFilters({ providers: [], genre: '', maxBytes: 0 });
    case 'select-mirror': {
      const game = find(id);
      if (!game?.mirrors?.length) return;
      modal.innerHTML = dialogClose() + '<h2 id="modal-heading">Download mirrors</h2><form id="mirror-form" class="browse-filter-form" data-id="' + escape(id) + '">' +
        '<label>Mirror<select name="mirror">' + game.mirrors.map(mirror => '<option>' + escape(mirror) + '</option>').join('') + '</select></label>' +
        '<p id="torrent-note" class="launch-note" hidden>Torrent peers can see your IP address. Upload speed is limited during the transfer, and seeding stops when it finishes.</p>' +
        '<div class="modal-note" role="status" hidden></div><div class="transfer-actions">' +
        '<button class="button primary-button" type="submit">Use mirror</button>' +
        (state.downloads.some(isCurrent) ? '<button class="button ghost" type="submit" value="queue">Add to queue</button>' : '') + '</div></form>';
      modal.querySelector('[name=mirror]').addEventListener('change', event => {
        modal.querySelector('#torrent-note').hidden = event.target.value !== 'Torrent';
      });
      modal.showModal();
      modal.querySelector('[name=mirror]').focus();
      return;
    }
    case 'download': case 'queue-download': {
      const afterCurrent = name === 'queue-download';
      if (!state.installLocation?.folder) {
        state.pendingDownload = { id, mirror: '', afterCurrent };
        return showInstallLocation();
      }
      return invoke('download', id, '', afterCurrent);
    }
    case 'install-location': state.pendingDownload = null; return showInstallLocation();
    case 'install-choose': case 'install-default': {
      note('Checking folder access…');
      const notice = modal.querySelector('.modal-note');
      const pending = state.pendingDownload;
      const location = await invoke('setInstallLocation', name === 'install-choose' ? 'choose' : 'recommended');
      if (location) state.installLocation = location;
      if (!modal.open || !notice.isConnected) return;
      if (!location) { notice.hidden = true; return; }
      state.pendingDownload = null;
      modal.close();
      if (pending) await invoke('download', pending.id, pending.mirror, pending.afterCurrent);
      return;
    }
    case 'download-setup': return invoke('downloadSetup', id);
    case 'download-cancel': return invoke('downloadCancel', id);
    case 'download-requeue': return invoke('downloadRequeue', id);
    case 'download-start-now': return invoke('downloadStartNow', id);
    case 'download-clear': return invoke('downloadClear', id);
    case 'download-clear-recent': return invoke('downloadClearRecent');
    case 'download-pause': case 'download-resume': return invoke('downloadPause', id, name === 'download-pause');
    case 'download-target': case 'download-install': return invoke('downloadInstall', id, name === 'download-target');
    case 'download-files': return invoke('downloadOpenFiles', id);
    case 'download-open': {
      const local = state.library.local.find(item => item.catalogId === id)?.id ||
        state.downloads.find(record => record.game.id === id)?.localId;
      if (local && !find(local)) await refresh();
      if (local) { go('library'); return openDetail(local); }
      return;
    }
    case 'show-shot': return showShot(Number(id));
    case 'shot-prev': return showShot(state.viewer - 1);
    case 'shot-next': return showShot(state.viewer + 1);
    case 'close-shot': return viewer.close();
    case 'category-add': return showCategory();
    case 'category-edit': return showCategory(id);
    case 'pick-category-icon':
      document.querySelector('#category-form').dataset.icon = id;
      for (const option of document.querySelectorAll('.icon-option')) option.setAttribute('aria-pressed', String(option.dataset.id === id));
      return;
    case 'category-up': case 'category-down': case 'category-delete':
      await invoke('libraryCategory', name.slice('category-'.length), id, '', '');
      modal.close();
      await refresh();
      return renderPage(false);
    case 'library-folder': return showExternal(await invoke('libraryOpen', id));
    case 'library-notepad': return showExternal(await invoke('libraryNotepad', id));
    case 'library-edit': return showGameEditor(id);
    case 'library-relocate':
      if (await invoke('libraryRelocate', id)) { await refresh(); modal.close(); renderPage(false); }
      return;
    case 'library-uninstall': {
      const game = find(id) || state.downloads.find(item => item.game.id === id)?.game;
      if (!game) return;
      modal.close();
      approvalRequest = { type: 'uninstall', id };
      return drawApproval('Uninstall ' + game.title + '?', 'Game files move to the Recycle Bin. Saved progress stays in PineLauncher.',
        button('Cancel', '', 'approval-dismiss', 'ghost') + button('Uninstall', 'eject', 'uninstall-confirm', 'primary-button'));
    }
    case 'library-remove': case 'uninstall-confirm': {
      const target = name === 'library-remove' ? id : approvalRequest?.type === 'uninstall' && approvalRequest.id;
      if (target && await invoke(name === 'library-remove' ? 'libraryRemove' : 'libraryUninstall', target, true)) {
        approval.close();
        await refresh(); modal.close();
        if (state.view === 'detail' && state.id === target) go('library');
        else renderPage(false);
      }
      return;
    }
    case 'library-icon': case 'library-screenshots':
      if (await invoke('libraryImages', id, name === 'library-icon' ? 'icon' : 'screenshots')) {
        await refresh(); renderPage(false);
      }
      return;
    case 'library-description': return showTextEdit(id, 'description');
    case 'library-requirements': return showTextEdit(id, 'requirements');
    case 'library-rename': return showTextEdit(id, 'title');
    case 'load-more': return expandShelf(id, control);
    case 'more-search': return catalogSearch(state.results.next);
    case 'import': return showImport();
    case 'close': state.pendingDownload = null; return modal.close();
    case 'play': return play(id);
    case 'play-clipboard':
      modal.close();
      approvalRequest = { type: 'clipboard', id };
      return drawApproval('Allow clipboard writes?', (find(id)?.title || 'This game') + ' can replace clipboard contents during this session.',
        button('Cancel', '', 'approval-dismiss', 'ghost') + button('Allow and play', 'play', 'clipboard-confirm', 'primary-button'));
    case 'clipboard-confirm': {
      const request = approvalRequest;
      if (request?.type !== 'clipboard') return;
      approval.close();
      return play(request.id, 'clipboard-write', true);
    }
    case 'stop': return invoke('stop', id);
    case 'migrate-preferences': {
      const identity = state.preferencesMigrations.get(id);
      if (!identity || !await invoke('migratePreferences', id, identity)) return;
      state.preferencesMigrations.delete(id);
      return play(id);
    }
    case 'approval-dismiss': return approval.close();
    case 'external-allow': {
      const request = approvalRequest;
      if (request?.type !== 'external') return;
      if (!await invoke('externalDecision', request.token, true)) {
        throw new Error('This approval expired. Request access again from Game options.');
      }
      if (approvalRequest === request) approval.close();
      return;
    }
    case 'storage-unlimited': return showStorage(approvalRequest, true);
    case 'storage-increase': case 'storage-unlimited-confirm': {
      const request = approvalRequest;
      if (request?.type !== 'storage') return;
      const limit = await invoke('gameStorageExpand', request.id, request.limit, name === 'storage-increase' ? 'increase' : 'unlimited');
      if (approvalRequest === request) approval.close();
      return announce('Storage set to ' + (limit ? limit + ' GB' : 'unlimited') + ' for the next launch.');
    }
    case 'desktop-shortcut':
      if (await invoke('desktopShortcut', id || '')) announce('Desktop shortcut created.');
      return;
    case 'game-storage':
      modal.close();
      return showStorage(await invoke('gameStorage', id));
    case 'open-game-storage': return showExternal(await invoke('openGameStorage', id));
    case 'open-recovery-storage': return showExternal(await invoke('openGameStorage', id, true));
    case 'store': return invoke('openStore', id);
    case 'share':
      await invoke('share', id);
      return announce('Link copied.');
    case 'save': case 'remove': {
      const restored = await invoke('save', id, name === 'save');
      await refresh();
      if (restored) { go('library'); return openDetail(restored); }
      return renderPage(false);
    }
    case 'pick-executable': {
      const draft = await invoke('pickExecutable');
      if (draft && modal.open) {
        showImport(draft);
        document.querySelector('#game-title').select();
      }
      return;
    }
    case 'pick-folder': case 'pick-artwork': {
      const chosen = await invoke(name === 'pick-folder' ? 'pickFolder' : 'pickArtwork');
      if (chosen && modal.open && state.draft) {
        showImport({ ...state.draft, title: document.querySelector('#game-title').value,
          ...(name === 'pick-folder' ? { root: chosen, singleFile: false } : { art: chosen }) });
      }
      return;
    }
  }
}

document.addEventListener('click', async event => {
  const control = event.target.closest('button[data-action]');
  menu.hidden = true;
  if (!control) return;
  event.preventDefault();
  const fromApproval = approval.contains(control);
  const disable = (modal.contains(control) && control.dataset.action !== 'close') || fromApproval;
  if (disable) control.disabled = true;
  try {
    await action(control.dataset.action, control.dataset.id, control);
  } catch (error) {
    if (fromApproval && approval.open) {
      const info = approval.querySelector('.modal-note');
      info.hidden = false;
      info.classList.add('error');
      info.textContent = error.message;
    } else if (disable && modal.open) note(error.message, true);
    else announce(error.message, true);
  } finally {
    if (disable) control.disabled = false;
  }
});

document.addEventListener('submit', async event => {
  const form = event.target;
  if (['settings-form', 'open-link-form'].includes(form.id)) {
    event.preventDefault();
    const values = Object.fromEntries(new FormData(form));
    if (event.submitter) event.submitter.disabled = true;
    try {
      if (form.id === 'settings-form') {
        applyPreferences(await invoke('saveSettings', { ...values, hour: Number(values.hour), keepAwake: values.keepAwake === 'on' }));
        announce('Settings saved.');
      } else await openDetail(await invoke('openLink', values.link));
    } catch (error) { announce(error.message, true); }
    finally { if (event.submitter) event.submitter.disabled = false; }
    return;
  }
  if (!['import-form','library-edit-form','category-form','browse-filter-form','mirror-form'].includes(form.id)) return;
  event.preventDefault();
  if (event.submitter) event.submitter.disabled = true;
  try {
    if (form.id === 'mirror-form') {
      const mirror = new FormData(form).get('mirror');
      const afterCurrent = event.submitter?.value === 'queue';
      if (!state.installLocation?.folder) {
        state.pendingDownload = { id: form.dataset.id, mirror, afterCurrent };
        return showInstallLocation();
      }
      await invoke('download', form.dataset.id, mirror, afterCurrent);
      modal.close();
      return;
    }
    if (form.id === 'browse-filter-form') {
      const values = new FormData(form);
      const providers = values.getAll('provider');
      const total = state.library.providers?.length || 0;
      if (total && !providers.length) { note('Choose at least one provider.', true); return; }
      return await applyFilters({ providers: providers.length === total ? [] : providers,
        genre: values.get('genre') || '', maxBytes: Number(values.get('size')) });
    }
    if (form.id === 'library-edit-form') {
      const { id, field } = form.dataset;
      const updated = await invoke('libraryText', id, field, new FormData(form).get('value'));
      const local = state.library.local.find(item => item.id === id);
      if (local) local[field] = updated;
      modal.close(); await refresh(); renderPage(false); return;
    }
    if (form.id === 'category-form') {
      await invoke('libraryCategory', form.dataset.id ? 'edit' : 'create', form.dataset.id,
        document.querySelector('#category-name').value, form.dataset.icon);
      modal.close(); await refresh(); renderPage(false); return;
    }
    const typed = form.querySelector('#game-target').value.trim();
    if (typed.replace(/^"([^"]+)"$/, '$1') !== state.draft?.target) {
      note('Checking executable…');
      const selected = await invoke('setExecutable', typed);
      if (modal.open) {
        showImport(selected);
        document.querySelector('#game-title').select();
      }
      return;
    }
    note('Importing…');
    const id = await invoke('importGame', document.querySelector('#game-title').value);
    await refresh();
    modal.close();
    go('library');
    await openDetail(id);
  } catch (error) {
    note(error.message, true);
  } finally {
    if (event.submitter) event.submitter.disabled = false;
  }
});
main.addEventListener('change', event => {
  if (event.target.matches('#settings-form [name=updates]')) main.querySelector('.schedule-hour').hidden = event.target.value !== 'scheduled';
});

function searchChanged() {
  const query = search.value.trim();
  const fromDownloads = state.tab === 'downloads' && Boolean(query);
  if (fromDownloads) {
    go('browse');
    search.value = query;
    search.focus();
  }
  if (query === state.query && !fromDownloads) return;
  const libraryVisible = state.tab === 'library' && state.view !== 'detail' && main.querySelector('#library-no-matches');
  const searchVisible = state.tab === 'browse' && state.query && state.view !== 'detail' &&
    state.results === null && main.querySelector('.loading');
  state.query = query;
  state.view = 'tab';
  state.results = null;
  state.request++;
  clearTimeout(searchTimer);
  if (libraryVisible) {
    filterLibrary();
    main.scrollTop = 0;
  } else if (!searchVisible || !query) renderPage();
  if (state.tab === 'browse' && state.query) searchTimer = setTimeout(() => { void catalogSearch(); }, 280);
}

search.addEventListener('input', searchChanged);
document.addEventListener('keydown', event => {
  if (viewer.open && ['ArrowLeft', 'ArrowRight'].includes(event.key)) {
    event.preventDefault();
    showShot(state.viewer + (event.key === 'ArrowLeft' ? -1 : 1));
    return;
  }
  if (!modal.open && !approval.open && event.ctrlKey && event.key.toLowerCase() === 'k') {
    event.preventDefault();
    search.focus();
    search.select();
  } else if (event.key === 'Escape' && document.activeElement === search) {
    search.value = '';
    search.blur();
    searchChanged();
  }
});

window.pine.onSharedLink(id => { void openDetail(id); });
window.pine.onLauncherUpdate(version => {
  if (state.launcherUpdate === version) return;
  state.launcherUpdate = version;
  if (state.tab === 'settings') renderPage(false);
  announce('PineLauncher ' + version + ' is available in Settings.');
});
main.addEventListener('error', event => {
  const image = event.target;
  if (!(image instanceof HTMLImageElement) || !image.dataset.artwork) return;
  const remaining = JSON.parse(image.dataset.artwork);
  if (remaining.length) {
    image.dataset.artwork = JSON.stringify(remaining.slice(1));
    image.src = remaining[0];
  } else {
    image.hidden = true;
    if (image.nextElementSibling) image.nextElementSibling.hidden = false;
  }
}, true);
window.pine.onPlayExit(({ id, message, notice, preferencesMigration }) => {
  if (preferencesMigration) {
    state.preferencesMigrations.set(id, preferencesMigration);
    if (state.view === 'detail' && state.id === id) renderPage(false);
    return;
  }
  if (notice) return announce(message);
  if (state.view === 'detail' && state.id === id) { state.feedback = { id, text: message }; renderPage(false); }
  else announce(message, true);
});
window.pine.onGameSessions(sessions => {
  const previous = state.running;
  const active = new Map(sessions.map(session => [session.id, session]));
  state.running = active;
  if (state.tab === 'library' && state.view !== 'detail') updateLibrarySessions(previous);
  else if (state.view === 'detail' &&
    (previous.get(state.id)?.stopping !== active.get(state.id)?.stopping ||
      previous.get(state.id)?.percent !== active.get(state.id)?.percent ||
      previous.get(state.id)?.ready !== active.get(state.id)?.ready)) renderPage(false);
});
window.pine.onStorageLimit(status => {
  if (approval.open) queuedStorage = status;
  else showStorage(status);
});
function transferLayout(items) {
  return JSON.stringify(items.map(item => [item.game.id, item.phase, item.setup, item.paused, item.canPause, item.inLibrary, item.needsVerification, item.queueOrder]));
}
let displayedTransfers = '';
window.pine.onDownloads(records => {
  const opened = state.view === 'detail' && find(state.id);
  const installed = records.some(item => item.localId && !state.downloads.some(previous => previous.localId === item.localId) ||
    item.inLibrary && !state.downloads.some(previous => previous.game.id === item.game.id && previous.inLibrary));
  state.downloads = records;
  if (installed) void refresh().then(() => {
    const updated = opened?.catalogId && state.library.local.find(game => game.catalogId === opened.catalogId);
    if (updated && state.view === 'detail' && state.id === opened.id) state.id = updated.id;
    if (['library', 'downloads'].includes(state.tab) || state.view === 'detail') renderPage(false);
  }).catch(error => announce(error.message, true));
  transferFrame ??= requestAnimationFrame(refreshTransfers);
});
function refreshTransfers() {
  transferFrame = undefined;
  const detail = state.view === 'detail' && find(state.id);
  if (displayedTransfers !== transferLayout(state.downloads) &&
      (detail ? transferFor(detail) || main.querySelector('[data-transfer]') : ['library', 'downloads'].includes(state.tab))) {
    renderPage(false);
  } else {
    updateTransfers();
  }
}
function updateTransfers() {
  clearTimeout(rateTimer);
  displayedTransfers = transferLayout(state.downloads);
  const elements = main.querySelectorAll('[data-transfer]');
  if (!elements.length) return;
  const records = new Map(state.downloads.map(item => [item.game.id, item]));
  let expires = Infinity;
  for (const element of elements) {
    const item = records.get(element.dataset.transfer);
    if (!item) continue;
    const detailed = Boolean(element.dataset.detailed);
    const display = transferDisplay(item, detailed);
    const meter = element.querySelector('progress');
    const status = element.querySelector('.transfer-status');
    if (display.expires) expires = Math.min(expires, display.expires);
    if (Boolean(meter) !== Boolean(display.meter)) {
      element.innerHTML = transferProgress(item, detailed);
    } else {
      if (status.textContent !== display.text) status.textContent = display.text;
      if (meter && display.percent === null) meter.removeAttribute('value');
      else if (meter && (!meter.hasAttribute('value') || meter.value !== display.percent)) meter.value = display.percent;
    }
  }
  if (expires < Infinity) rateTimer = setTimeout(updateTransfers, Math.max(0, expires - Date.now()));
}
function sideMouse(direction, origin) {
  if (viewer.open || modal.open || approval.open || document.activeElement?.matches('input, textarea, select, [contenteditable=true]')) return false;
  const now = Date.now();
  if (lastSide.direction === direction && lastSide.origin !== origin && now - lastSide.at < 120) return true;
  lastSide = { at: now, direction, origin };
  moveHistory(direction);
  return true;
}
window.pine.onNavigate(direction => sideMouse(direction, 'window'));
document.addEventListener('mousedown', event => {
  if ([3,4].includes(event.button) && sideMouse(event.button === 3 ? -1 : 1, 'renderer')) event.preventDefault();
}, true);

document.addEventListener('contextmenu', event => {
  const target = event.target.closest('.library-card');
  const game = target && find(target.dataset.id);
  const brand = event.target.closest('.brand');
  if (!game && !brand) return;
  event.preventDefault();
  menu.innerHTML = (game ? gameMenu(game) : [['Create desktop shortcut', 'desktop-shortcut', 'shortcut']]).map(([label, action, glyph]) =>
    '<button role="menuitem" data-action="' + action + '" data-id="' + escape(game?.id) + '">' + icon(glyph, 14) + label + '</button>'
  ).join('');
  menu.hidden = false;
  menu.style.left = Math.max(4, Math.min(event.clientX, innerWidth - menu.offsetWidth - 4)) + 'px';
  menu.style.top = Math.max(4, Math.min(event.clientY, innerHeight - menu.offsetHeight - 4)) + 'px';
  menu.querySelector('button').focus();
});
document.addEventListener('dragstart', event => {
  const transfer = event.target.closest('[data-download-queue]');
  if (transfer) {
    dragSource = transfer;
    transfer.classList.add('drag-source');
    event.dataTransfer.setData('application/x-pinelauncher-transfer', transfer.dataset.downloadQueue);
    event.dataTransfer.effectAllowed = 'move';
    return;
  }
  const target = event.target.closest('.library-card[draggable=true]');
  if (target) {
    dragSource = target;
    target.classList.add('drag-source');
    event.dataTransfer.setData('application/x-pinelauncher-game', target.dataset.id);
    event.dataTransfer.effectAllowed = 'move';
  }
});
function markDrop(event) {
  const card = event.target.closest('.library-card');
  const group = event.target.closest('.library-group');
  dragTarget?.classList.remove('drop-before', 'drop-after', 'drop-end');
  dragTarget = card || group;
  if (!dragTarget || card === dragSource) return null;
  const nextCard = item => {
    let sibling = item?.parentElement.nextElementSibling;
    while (sibling && (sibling.hidden || sibling === dragSource?.parentElement)) sibling = sibling.nextElementSibling;
    return sibling?.querySelector('.library-card')?.dataset.id || '';
  };
  const box = card?.getBoundingClientRect();
  const after = box && event.clientX > box.left + box.width / 2;
  const before = !card ? '' : after ? nextCard(card) : card.dataset.id;
  if (group === dragSource?.closest('.library-group') && (!card || before === nextCard(dragSource))) return null;
  dragTarget.classList.add(!card ? 'drop-end' : after ? 'drop-after' : 'drop-before');
  return before;
}
function clearDrag() {
  dragTarget?.classList.remove('drop-before', 'drop-after', 'drop-end');
  dragSource?.classList.remove('drag-source');
  dragTarget = null;
  dragSource = null;
}
function markQueueDrop(target, y) {
  dragTarget?.classList.remove('drop-before', 'drop-after');
  dragTarget = target;
  const box = target.getBoundingClientRect();
  const after = y > box.top + box.height / 2;
  if (target !== dragSource) target.classList.add(after ? 'drop-after' : 'drop-before');
  return after;
}
document.addEventListener('dragend', clearDrag);
document.addEventListener('dragover', event => {
  const transfer = event.target.closest('[data-download-queue]');
  if (transfer && event.dataTransfer.types.includes('application/x-pinelauncher-transfer')) {
    event.preventDefault();
    event.dataTransfer.dropEffect = 'move';
    markQueueDrop(transfer, event.clientY);
    return;
  }
  if (event.target.closest('.library-group') && event.dataTransfer.types.includes('application/x-pinelauncher-game')) {
    event.preventDefault();
    event.dataTransfer.dropEffect = 'move';
    markDrop(event);
  }
});
document.addEventListener('drop', async event => {
  const transfer = event.target.closest('[data-download-queue]');
  const queuedId = event.dataTransfer.getData('application/x-pinelauncher-transfer');
  if (transfer && queuedId) {
    event.preventDefault();
    const after = markQueueDrop(transfer, event.clientY);
    clearDrag();
    try { await invoke('downloadMove', queuedId, transfer.dataset.downloadQueue, after); }
    catch (error) { announce(error.message, true); }
    return;
  }
  const target = event.target.closest('.library-group');
  const id = event.dataTransfer.getData('application/x-pinelauncher-game');
  if (!target || !id) return;
  event.preventDefault();
  if (event.target.closest('.library-card') === dragSource) { clearDrag(); return; }
  const before = markDrop(event);
  clearDrag();
  if (before === null) return;
  try { await invoke('libraryMove', id, target.dataset.category, before); await refresh(); renderPage(false); }
  catch (error) { announce(error.message, true); }
});
try {
  const [incoming, downloads, installLocation, sessions, preferences] = await Promise.all([
    refresh(), invoke('downloads'), invoke('installLocation'), invoke('gameSessions'), invoke('settings')]);
  applyPreferences(preferences);
  state.downloads = downloads;
  state.installLocation = installLocation;
  state.running = new Map(sessions.map(session => [session.id, session]));
  main.removeAttribute('aria-busy');
  render();
  if (!installLocation.folder) showInstallLocation();
  if (incoming) await openDetail(incoming);
} catch (error) {
  main.removeAttribute('aria-busy');
  main.innerHTML = '<div class="page">' + empty('Library unavailable', 'warning', error.message) + '</div>';
}

