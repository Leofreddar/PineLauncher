const fs = require('node:fs/promises');
const path = require('node:path');
const { randomUUID } = require('node:crypto');

const gigabyte = 1_000_000_000;
const generationName = /^save-[a-f0-9-]{36}$/;

async function fileText(file, fallback) {
  const stat = await fs.lstat(file).catch(error => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  if (!stat) return fallback;
  if (!stat.isFile() || stat.size > 256) throw new Error('The game storage settings could not be verified.');
  return fs.readFile(file, 'utf8');
}

async function replace(file, value) {
  const temporary = file + '.' + randomUUID() + '.tmp';
  try {
    await fs.writeFile(temporary, value, { flag: 'wx' });
    await fs.rename(temporary, file);
  } finally { await fs.rm(temporary, { force: true }).catch(() => {}); }
}

class GameStorage {
  #writers = new Set();
  #references = new Map();
  #retired = new Set();
  #pending = Promise.resolve();

  constructor(directory, verify) {
    this.directory = directory && path.join(directory, 'game-storage');
    this.legacy = directory && path.join(directory, 'private-saves');
    this.verify = verify;
  }

  key(game) {
    const key = game.catalogId || game.id;
    if (!this.directory || !/^(?:local|web)-[a-f0-9]{64}$/.test(key)) throw new Error('This game’s storage is unavailable.');
    return key;
  }

  async folder(game) {
    const folder = path.join(this.directory, this.key(game));
    await fs.mkdir(folder, { recursive: true });
    await this.verify(folder);
    return folder;
  }

  async getLimit(folder) {
    const stored = await fileText(path.join(folder, 'limit'), '1');
    const limit = Number(stored);
    if (!/^(?:0|[1-9]\d*)$/.test(stored) || !Number.isSafeInteger(limit * gigabyte)) {
      throw new Error('The game storage limit is invalid.');
    }
    return limit;
  }

  async limit(game) { return this.getLimit(await this.folder(game)); }

  async latest(game) {
    const folder = await this.folder(game);
    const legacy = path.join(this.legacy, this.key(game));
    const current = await this.#generation(folder) || await this.#generation(legacy);
    if (!current) throw new Error('This game has no completed save data yet.');
    await this.verify(current);
    return current;
  }

  async recovery(game) {
    const backup = await this.#generation(await this.folder(game), 'recovery');
    if (backup) await this.verify(backup);
    return backup;
  }

  async expand(game, previous, unlimited) {
    const folder = await this.folder(game);
    const actual = await this.getLimit(folder);
    if (actual === 0 || actual !== previous) return actual;
    const value = unlimited ? 0 : actual + 1;
    if (!Number.isSafeInteger(value * gigabyte)) throw new Error('The new game storage limit is too large.');
    await replace(path.join(folder, 'limit'), String(value));
    return value;
  }

  async #generation(folder, pointer = 'current') {
    const name = await fileText(path.join(folder, pointer), '');
    if (!name) return '';
    if (!generationName.test(name)) throw new Error('The game storage snapshot could not be verified.');
    return path.join(folder, name);
  }

  #locked(work) {
    const operation = this.#pending.then(work);
    this.#pending = operation.catch(() => {});
    return operation;
  }

  checkout(game) { return this.#locked(() => this.#checkout(game)); }

  async #checkout(game) {
    const folder = await this.folder(game);
    const keep = !this.#writers.has(folder);
    if (keep) this.#writers.add(folder);
    try {
      const current = await this.#generation(folder);
      let snapshot = current;
      if (!snapshot) {
        const old = path.join(this.legacy, this.key(game));
        if ((await fs.lstat(old).catch(() => null))?.isDirectory()) {
          await this.verify(old);
          snapshot = await this.#generation(old);
        }
      }
      if (snapshot) this.#references.set(snapshot, (this.#references.get(snapshot) || 0) + 1);
      try {
        return { folder, keep, current, snapshot, limit: await this.getLimit(folder) };
      } catch (error) {
        if (snapshot) await this.#releaseSnapshot(snapshot);
        throw error;
      }
    } catch (error) {
      if (keep) this.#writers.delete(folder);
      throw error;
    }
  }

  async #removeRetired(snapshot) {
    if (this.#retired.has(snapshot) && !this.#references.has(snapshot)) {
      await fs.rm(snapshot, { recursive: true, force: true }).catch(() => {});
      this.#retired.delete(snapshot);
    }
  }

  async #releaseSnapshot(snapshot) {
    const readers = this.#references.get(snapshot) - 1;
    if (readers) this.#references.set(snapshot, readers);
    else this.#references.delete(snapshot);
    await this.#removeRetired(snapshot);
  }

  publish(lease, captured, forcedSave = false) { return this.#locked(() => this.#publish(lease, captured, forcedSave)); }

  async #publish(lease, captured, forcedSave) {
    if (!lease.keep) return;
    const name = 'save-' + randomUUID();
    const generation = path.join(lease.folder, name);
    const recovery = await this.#generation(lease.folder, 'recovery');
    await fs.rename(captured, generation);
    try {
      if (forcedSave && lease.current) await replace(path.join(lease.folder, 'recovery'), path.basename(lease.current));
      await replace(path.join(lease.folder, 'current'), name);
    }
    catch (error) {
      await fs.rm(generation, { recursive: true, force: true }).catch(() => {});
      throw error;
    }
    if (!forcedSave && lease.current && lease.current !== recovery) this.#retired.add(lease.current);
    if (forcedSave && lease.current && recovery && recovery !== lease.current) {
      this.#retired.add(recovery);
      await this.#removeRetired(recovery);
    }
  }

  release(lease) { return this.#locked(() => this.#release(lease)); }

  async #release(lease) {
    if (lease.keep) this.#writers.delete(lease.folder);
    if (lease.snapshot) await this.#releaseSnapshot(lease.snapshot);
  }
}

module.exports = { GameStorage, gigabyte };
