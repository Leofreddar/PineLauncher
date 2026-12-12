const releasePattern = /^\d{1,8}(?:\.\d{1,8}){1,5}$/;
const available = new Set(['done', 'cancelled']);

function newerVersion(installed, candidate) {
  if (!releasePattern.test(installed) || !releasePattern.test(candidate)) return false;
  const before = installed.split('.').map(Number);
  const after = candidate.split('.').map(Number);
  for (let i = 0; i < Math.max(before.length, after.length); i++) {
    const difference = (after[i] || 0) - (before[i] || 0);
    if (difference) return difference > 0;
  }
  return false;
}

function scheduled(preferences, date) {
  return preferences.updates === 'anytime' || preferences.updates === 'scheduled' && date.getHours() === preferences.hour;
}

class Updates {
  #running = false;
  #attempts = new Map();

  constructor({ games, provider, manager, canUpdate }) {
    Object.assign(this, { games, provider, manager, canUpdate });
  }

  async check(force = false, catalogId) {
    if (this.#running) return 0;
    this.#running = true;
    let queued = 0;
    const now = Date.now();
    try {
      const games = this.games().filter(game => game.catalogId && game.catalogPage && releasePattern.test(game.release) &&
        (!catalogId || catalogId === game.catalogId));
      const checkOne = async game => {
        if (!this.canUpdate(game)) return;
        const record = this.manager.record(game.catalogId);
        if (record && !available.has(record.phase) && !(force && record.phase === 'failed' && !record.setup && !record.extracted)) return;
        if (!force && now - (this.#attempts.get(game.catalogId) || 0) < 60 * 60 * 1000) return;
        this.#attempts.set(game.catalogId, now);
        const provider = this.provider(game.catalogPage);
        if (!provider?.pageAddress(game.catalogPage, provider.config.baseUrl)) return;
        const html = await provider.resolvePageAsync(game.catalogPage);
        const release = provider.release(html);
        if (newerVersion(game.release, release) && this.canUpdate(game)) {
          this.manager.enqueue({ id: game.catalogId, page: game.catalogPage, title: game.title, cover: game.catalogCover,
            downloadSize: provider.size?.(html) || null, release, previousRelease: game.release, update: true }, provider);
          queued++;
        }
      };
      for (let i = 0; i < games.length; i += 4) await Promise.allSettled(games.slice(i, i + 4).map(checkOne));
      return queued;
    } finally { this.#running = false; }
  }
}

module.exports = { Updates, newerVersion, releasePattern, scheduled };
