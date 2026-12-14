const path = require('node:path');
const fs = require('node:fs/promises');
const { safeUrl } = require('./resolver.cjs');
const factories = { igg: require('./igg.cjs'), ocean: require('./ocean.cjs'), sunlocked: require('./sunlocked.cjs'),
  steamrip: require('./steamrip.cjs'), custom: require('./custom.cjs') };

function buildSources(settings, fetcher = fetch, officialFetcher = fetcher) {
  if (!Array.isArray(settings)) throw new Error('sources.json must contain a source array.');
  const result = new Map();
  for (const config of settings) {
    if (!config || !Object.hasOwn(factories, config.id) || !config.enabled) continue;
    const validHosts = values => Array.isArray(values) &&
      values.every(host => typeof host === 'string' && /^[a-z0-9.-]+$/.test(host));
    if (result.has(config.id) || typeof config.displayName !== 'string' || !validHosts(config.hosts) ||
        (config.artworkHosts !== undefined && !validHosts(config.artworkHosts)) ||
        (config.browserResources !== undefined && !validHosts(config.browserResources)) ||
        (config.browserFrames !== undefined && !validHosts(config.browserFrames)) ||
        (config.browserBlobHosts !== undefined && !validHosts(config.browserBlobHosts)) ||
        (config.archiveHosts !== undefined && !validHosts(config.archiveHosts)) ||
        (config.archiveDomains !== undefined && !validHosts(config.archiveDomains))) {
      throw new Error('Invalid source settings for ' + config.id + '.');
    }
    const base = safeUrl(config.baseUrl, config.baseUrl, config);
    if (!base || base.pathname !== '/' || base.search) throw new Error('Set a root origin in sources.json for ' + config.id + '.');
    result.set(config.id, factories[config.id](config, fetcher, officialFetcher));
  }
  return result;
}
async function loadSources(portableDirectory, fetcher = fetch, officialFetcher = fetcher) {
  const bundled = path.join(__dirname, '..', '..', '..', 'sources.json');
  const override = portableDirectory ? path.join(portableDirectory, 'sources.json') : bundled;
  const defaults = JSON.parse(await fs.readFile(bundled, 'utf8'));
  if (override === bundled) return buildSources(defaults, fetcher, officialFetcher);
  const raw = await fs.readFile(override, 'utf8').catch(error => {
    if (error.code !== 'ENOENT') throw error;
    return null;
  });
  if (raw === null) return buildSources(defaults, fetcher, officialFetcher);
  const settings = JSON.parse(raw);
  if (!Array.isArray(settings)) return buildSources(settings, fetcher, officialFetcher);
  return buildSources(settings.map(item => item && { ...defaults.find(source => source.id === item.id), ...item }), fetcher, officialFetcher);
}
module.exports = { loadSources, buildSources };

