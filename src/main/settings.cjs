const fs = require('node:fs/promises');
const { randomUUID } = require('node:crypto');
const { proxyEndpoints } = require('./download-network.cjs');

const defaults = { theme: 'dark', motion: 'system', updates: 'anytime', hour: 2, keepAwake: true, downloadProxies: [] };

function settings(value = {}) {
  return {
    theme: ['dark', 'light', 'system'].includes(value?.theme) ? value.theme : defaults.theme,
    motion: ['system', 'reduced'].includes(value?.motion) ? value.motion : defaults.motion,
    updates: ['anytime', 'scheduled', 'manual'].includes(value?.updates) ? value.updates : defaults.updates,
    hour: Number.isInteger(value?.hour) && value.hour >= 0 && value.hour < 24 ? value.hour : defaults.hour,
    keepAwake: typeof value?.keepAwake === 'boolean' ? value.keepAwake : defaults.keepAwake,
    downloadProxies: proxyEndpoints(value?.downloadProxies)
  };
}

class Settings {
  #pending = Promise.resolve();
  value = { ...defaults };
  constructor(file) { this.file = file; }
  async load() {
    this.value = settings(await fs.readFile(this.file, 'utf8').then(JSON.parse).catch(() => null));
  }
  save(value) {
    proxyEndpoints(value?.downloadProxies, true);
    const updated = settings(value);
    const task = this.#pending.then(async () => {
      const temporary = this.file + '.' + randomUUID() + '.tmp';
      try {
        await fs.writeFile(temporary, JSON.stringify(updated), { flag: 'wx' });
        await fs.rename(temporary, this.file);
        this.value = updated;
        return updated;
      } finally { await fs.rm(temporary, { force: true }).catch(() => {}); }
    });
    this.#pending = task.catch(() => {});
    return task;
  }
}

module.exports = { Settings };
