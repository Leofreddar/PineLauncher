const fs = require('node:fs/promises');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { onlineId } = require('./catalog.cjs');
const { steamId } = require('./steam-catalog.cjs');
const { releasePattern } = require('./updates.cjs');

const localId = /^local-[a-f0-9]{64}$/;
const artworkId = /^[a-f0-9-]{36}\.(png|jpg|webp)$/;
const categoryId = /^[a-f0-9-]{36}$/;
const categoryIcons = [
  'games', 'library', 'flag', 'flame', 'compass', 'swords', 'crosshair', 'ghost', 'bookmark', 'clock',
  'monitor', 'box', 'star', 'heart', 'trophy', 'rocket', 'car', 'motorcycle', 'mountain', 'tree',
  'moon', 'sun', 'planet', 'skull', 'shield', 'wand', 'crown', 'diamond', 'puzzle', 'dice',
  'music', 'headphones', 'book', 'map', 'globe', 'camera', 'film', 'bolt', 'snowflake', 'target',
  'gamepad', 'keyboard', 'coffee', 'fish', 'anchor', 'castle', 'robot', 'paw', 'flower', 'cloud',
  'hourglass', 'bell', 'palette', 'train', 'plane', 'waves'
];

function metadata(item) {
  return {
    description: typeof item.description === 'string' ? item.description.slice(0, 10000) : '',
    requirements: typeof item.requirements === 'string' ? item.requirements.slice(0, 8000) : '',
    screenshots: Array.isArray(item.screenshots) ? item.screenshots.filter(value => artworkId.test(value)).slice(0, 16) : [],
    category: categoryId.test(item.category) ? item.category : '',
    catalogId: onlineId.test(item.catalogId) ? item.catalogId : '',
    catalogCover: typeof item.catalogCover === 'string' ? item.catalogCover.slice(0, 2000) : '',
    catalogIcon: typeof item.catalogIcon === 'string' ? item.catalogIcon.slice(0, 2000) : '',
    catalogPage: typeof item.catalogPage === 'string' ? item.catalogPage.slice(0, 2000) : '',
    singleFile: item.singleFile === true,
    installSession: /^(?:web-[a-f0-9]{64}|dl-[a-f0-9]{32})$/.test(item.installSession) ? item.installSession : '',
    managedRoot: typeof item.managedRoot === 'string' ? item.managedRoot : '',
    provider: typeof item.provider === 'string' ? item.provider.slice(0, 80) : '',
    release: releasePattern.test(item.release) ? item.release : '',
    storageBytes: Number.isSafeInteger(item.storageBytes) && item.storageBytes > 0 ? item.storageBytes : 0
  };
}

function catalogGame(item) {
  return item && typeof item.title === 'string' && (onlineId.test(item.id) || steamId.test(item.id));
}

function savedEntry(item) {
  const game = { id: item.id, title: item.title.slice(0, 180), cover: typeof item.cover === 'string' ? item.cover : '' };
  if (onlineId.test(item.id)) game.page = typeof item.page === 'string' ? item.page.slice(0, 2000) : '';
  if (categoryId.test(item.category)) game.category = item.category;
  if (typeof item.installIssue === 'string') game.installIssue = item.installIssue.slice(0, 240);
  return game;
}

function ordered(data, order = data.order) {
  const entries = [...data.local, ...data.saved];
  const ids = new Set(entries.map(game => game.id));
  return [...new Set([...(Array.isArray(order) ? order : []), ...ids])].filter(id => ids.has(id));
}

function localEntries(entries) {
  return (Array.isArray(entries) ? entries : []).filter(item => item && localId.test(item.id) && typeof item.title === 'string' &&
    typeof item.target === 'string' && typeof item.root === 'string').map(item => ({
    id: item.id, title: item.title, target: item.target, root: item.root,
    architecture: item.architecture === 'x64' ? 'x64' : 'x86', art: artworkId.test(item.art) ? item.art : '',
    added: Number(item.added) || 0, updated: Number(item.updated) || 0, ...metadata(item)
  }));
}

class Library {
  #pending = Promise.resolve();
  #data = { local: [], detached: [], saved: [], categories: [], order: [] };

  constructor(directory) {
    this.directory = directory;
    this.artwork = path.join(directory, 'covers');
    this.file = path.join(directory, 'library.json');
  }

  async load() {
    await fs.mkdir(this.artwork, { recursive: true });
    const text = await fs.readFile(this.file, 'utf8').catch(error => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
    if (text === null) return;
    const data = JSON.parse(text);
    if (data.version !== 1 || !Array.isArray(data.local) || !Array.isArray(data.saved)) {
      throw new Error('The local library file is unreadable. Check library.json before reopening PineLauncher.');
    }
    this.#data = {
      local: localEntries(data.local), detached: localEntries(data.detached).filter(game => game.catalogId && game.installSession),
      saved: data.saved.filter(catalogGame).map(savedEntry),
      categories: (Array.isArray(data.categories) ? data.categories : []).filter(item =>
        item && categoryId.test(item.id) && typeof item.title === 'string').map(item => ({
          id: item.id, title: item.title.slice(0, 70), icon: categoryIcons.includes(item.icon) ? item.icon : 'games'
        }))
    };
    const installed = new Set(this.#data.local.map(game => game.catalogId).filter(Boolean));
    this.#data.saved = this.#data.saved.filter(game => !installed.has(game.id));
    this.#data.order = ordered(this.#data, data.order);
  }

  snapshot() {
    return structuredClone(this.#data);
  }

  find(id) {
    return this.#data.local.find(game => game.id === id);
  }

  findInstall(session) {
    return [...this.#data.local, ...this.#data.detached].find(game => game.installSession === session);
  }

  detached(id) { return this.#data.detached.find(game => game.catalogId === id || game.id === id); }

  #mutate(operation) {
    const task = this.#pending.then(async () => {
      const data = this.snapshot();
      const result = operation(data);
      data.order = ordered(data);
      const temporary = this.file + '.' + randomUUID() + '.tmp';
      try {
        await fs.writeFile(temporary, JSON.stringify({ version: 1, ...data }, null, 2), { flag: 'wx' });
        await fs.rename(temporary, this.file);
      } finally {
        await fs.rm(temporary, { force: true }).catch(() => {});
      }
      this.#data = data;
      return result;
    });
    this.#pending = task.catch(() => {});
    return task;
  }

  import(game) {
    return this.#mutate(data => {
      const existing = data.local.find(item => sameTarget(item, game));
      if (data.local.some(item => item.id === game.id && item !== existing)) {
        throw new Error('This executable is already in your library. Import its existing path to update the entry.');
      }
      const updated = {
        ...metadata(game), ...(existing ? metadata(existing) : {}), ...game,
        requirements: existing?.requirements || game.requirements || '',
        art: game.art || existing?.art || '',
        added: existing?.added || Date.now(), updated: Date.now()
      };
      data.local = [updated, ...data.local.filter(item => item !== existing)];
      const previous = existing?.id || updated.catalogId;
      if (previous && data.order.includes(previous)) data.order = data.order.map(id => id === previous ? updated.id : id);
      else data.order.unshift(updated.id);
      if (updated.catalogId) data.saved = data.saved.filter(item => item.id !== updated.catalogId);
      return { id: updated.id, obsoleteArtwork: existing?.art !== updated.art ? existing?.art : '' };
    });
  }

  install(game) {
    return this.#mutate(data => {
      const existing = data.local.find(item => item.catalogId && item.catalogId === game.catalogId);
      const saved = data.saved.find(item => item.id === game.catalogId);
      if (data.local.some(item => item.id === game.id && item !== existing)) {
        throw new Error('This executable is already in your Library. You can play the existing entry.');
      }
      const entry = {
        ...(existing || metadata(game)), ...game, title: existing?.title || game.title,
        category: existing?.category || saved?.category || '',
        requirements: existing?.requirements || game.requirements, added: existing?.added || Date.now(),
        updated: Date.now()
      };
      data.local = existing ? data.local.map(item => item === existing ? entry : item) : [entry, ...data.local];
      if (existing || saved) data.order = data.order.map(id => id === (existing || saved).id ? entry.id : id);
      else data.order.unshift(entry.id);
      if (entry.catalogId) data.saved = data.saved.filter(item => item.id !== entry.catalogId);
      if (entry.catalogId) data.detached = data.detached.filter(item => item.catalogId !== entry.catalogId);
      return entry.id;
    });
  }

  setSaved(game, saved) {
    if (!catalogGame(game)) throw new Error('This entry cannot be saved.');
    return this.#mutate(data => {
      const existing = data.saved.find(entry => entry.id === game.id);
      if (saved && !data.local.some(entry => entry.catalogId === game.id)) {
        const entry = savedEntry({ ...existing, ...game });
        if (existing) data.saved[data.saved.indexOf(existing)] = entry;
        else data.saved.push(entry);
      } else data.saved = data.saved.filter(entry => entry.id !== game.id);
    });
  }

  edit(id, patch) {
    return this.#mutate(data => {
      const item = data.local.find(game => game.id === id);
      if (!item) throw new Error('This game is unavailable in the library.');
      Object.assign(item, metadata({ ...item, ...patch }));
      if (patch.title !== undefined) {
        const title = typeof patch.title === 'string' ? patch.title.trim() : '';
        if (!title || title.length > 100) throw new Error('Enter a game title of up to 100 characters.');
        item.title = title;
      }
      if (artworkId.test(patch.art)) item.art = patch.art;
      item.updated = Date.now();
      return item;
    });
  }

  relocate(id, previous, target, root) {
    return this.#mutate(data => {
      const item = data.local.find(game => game.id === id);
      if (!item || item.target !== previous) throw new Error('The library entry changed. Reopen it and try again.');
      if (data.local.some(game => game !== item && sameTarget(game, { target }))) {
        throw new Error('The new executable path is already used by another library entry.');
      }
      Object.assign(item, { target, root, updated: Date.now() });
    });
  }

  remove(id, expectedRoot) {
    return this.#mutate(data => {
      data.local = data.local.filter(game => game.id !== id || expectedRoot && game.root !== expectedRoot);
      if (expectedRoot) data.detached = data.detached.filter(game => game.id !== id || game.root !== expectedRoot);
    });
  }

  detach(id) {
    return this.#mutate(data => {
      const current = data.local.find(game => game.id === id);
      if (!current) return false;
      data.local = data.local.filter(game => game !== current);
      if (current.catalogId && current.installSession) {
        data.detached = [current, ...data.detached.filter(game => game.catalogId !== current.catalogId)];
      }
      return true;
    });
  }

  restore(id, expectedTarget) {
    return this.#mutate(data => {
      const game = data.detached.find(entry => entry.catalogId === id && entry.target === expectedTarget);
      if (!game || data.local.some(entry => entry.id === game.id || entry.catalogId === id)) throw new Error('The saved installation changed. Reopen this game.');
      data.detached = data.detached.filter(entry => entry !== game);
      if (!data.categories.some(category => category.id === game.category)) game.category = '';
      data.saved = data.saved.filter(entry => entry.id !== id);
      data.local.unshift(game);
      data.order.unshift(game.id);
      return game.id;
    });
  }

  category(action, id, title, icon) {
    return this.#mutate(data => {
      const index = data.categories.findIndex(item => item.id === id);
      if (action === 'create' || action === 'edit') {
        const label = typeof title === 'string' ? title.trim() : '';
        if (!label || label.length > 70 || !categoryIcons.includes(icon)) throw new Error('Select a category name and icon.');
        if (action === 'create') data.categories.push({ id: randomUUID(), title: label, icon });
        else if (index >= 0) Object.assign(data.categories[index], { title: label, icon });
      } else if (index >= 0 && action === 'delete') {
        data.categories.splice(index, 1);
        for (const game of [...data.local, ...data.saved]) if (game.category === id) game.category = '';
      } else if (index >= 0 && ['up', 'down'].includes(action)) {
        const destination = index + (action === 'up' ? -1 : 1);
        if (destination >= 0 && destination < data.categories.length) {
          [data.categories[index], data.categories[destination]] = [data.categories[destination], data.categories[index]];
        }
      }
    });
  }

  move(id, category, before) {
    return this.#mutate(data => {
      if (category && !data.categories.some(item => item.id === category)) throw new Error('This category is unavailable.');
      const games = [...data.local, ...data.saved];
      const game = games.find(item => item.id === id);
      if (!game || id === before) return;
      game.category = category;
      const order = data.order.filter(key => key !== id);
      const destination = games.some(item => item.id === before && (item.category || '') === category) ? order.indexOf(before) : -1;
      order.splice(destination < 0 ? order.length : destination, 0, id);
      data.order = order;
      const ranks = new Map(order.map((key, index) => [key, index]));
      data.local.sort((a, b) => ranks.get(a.id) - ranks.get(b.id));
      data.saved.sort((a, b) => ranks.get(a.id) - ranks.get(b.id));
    });
  }
}

function sameTarget(first, second) {
  return first.target.toLowerCase() === second.target.toLowerCase();
}

module.exports = { Library, localId, artworkId, categoryIcons };

