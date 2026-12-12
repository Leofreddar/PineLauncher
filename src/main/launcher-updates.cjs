const { newerVersion } = require('./updates.cjs');

const repository = 'Leofreddar/PineLauncher';
const latest = 'https://api.github.com/repos/' + repository + '/releases/latest';
const releasePage = 'https://github.com/' + repository + '/releases/tag/';

class LauncherUpdates {
  #checked;
  #offer = null;

  constructor(version, fetcher = fetch) {
    this.version = version;
    this.fetcher = fetcher;
  }

  async check() {
    this.#offer = null;
    const response = await this.fetcher(latest, { redirect: 'error', signal: AbortSignal.timeout(10000),
      headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'PineLauncher' } });
    if (response.status === 404) return null;
    if (!response.ok) throw new Error('GitHub releases are temporarily unavailable.');
    const release = await response.json();
    const version = /^v(\d{1,8}\.\d{1,8}\.\d{1,8})$/.exec(release.tag_name)?.[1];
    const url = version && releasePage + release.tag_name;
    const installer = Array.isArray(release.assets) && release.assets.find(asset => asset?.state === 'uploaded' && asset.name === 'PineLauncher-Setup.exe' &&
      asset.browser_download_url === 'https://github.com/' + repository + '/releases/download/' + release.tag_name + '/PineLauncher-Setup.exe' &&
      /^sha256:[a-f0-9]{64}$/i.test(asset.digest) && Number.isSafeInteger(asset.size) && asset.size > 0);
    this.#offer = version && installer && !release.draft && !release.prerelease && release.html_url === url && newerVersion(this.version, version)
      ? { version, url } : null;
    return this.#offer;
  }

  background() {
    if (this.#checked) return this.#checked;
    this.#checked = this.check().catch(() => null);
    return this.#checked;
  }

  url(version) {
    if (!this.#offer || version !== this.#offer.version) throw new Error('Check for a newer PineLauncher release first.');
    return this.#offer.url;
  }
}

module.exports = { LauncherUpdates };
