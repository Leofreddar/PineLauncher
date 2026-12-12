const { localId } = require('./library.cjs');
const { onlineId, productPage: catalogPage, sourceFor } = require('./catalog.cjs');
const { steamId, productPage: steamPage } = require('./steam-catalog.cjs');

const scheme = 'pinelauncher';

function linkFor(id, entry) {
  if (typeof id !== 'string') throw new Error('This game has no share link.');
  if (steamId.test(id)) return steamPage(id);
  if (onlineId.test(id) && entry?.id === id) {
    const page = catalogPage(entry);
    return scheme + '://catalog/' + sourceFor(page).id + '/' + Buffer.from(new URL(page).pathname).toString('base64url');
  }
  if (localId.test(id)) return scheme + ':' + id;
  throw new Error('This game has no share link.');
}

function sharedGame(value) {
  if (typeof value !== 'string' || value.length > 700) return null;
  if (catalogLink(value)) return value;
  return /^pinelauncher:(?:\/\/)?((?:local-[a-f0-9]{64})|(?:steam-[1-9]\d{0,9}))\/?$/.exec(value)?.[1] || null;
}

function catalogLink(value) {
  const match = typeof value === 'string' && /^pinelauncher:\/\/catalog\/([a-z0-9-]{1,30})\/([A-Za-z0-9_-]{1,600})\/?$/.exec(value);
  if (!match) return null;
  const path = Buffer.from(match[2], 'base64url').toString('utf8');
  return /^\/[a-z0-9_-]+(?:\.html|\/)?$/i.test(path) && Buffer.from(path).toString('base64url') === match[2]
    ? { providerId: match[1], pathname: path } : null;
}

module.exports = { scheme, linkFor, sharedGame, catalogLink };

