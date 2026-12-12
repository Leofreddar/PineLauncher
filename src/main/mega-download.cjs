const fs = require('node:fs/promises');
const path = require('node:path');
const { createWriteStream } = require('node:fs');
const { pipeline } = require('node:stream/promises');
const { createHash } = require('node:crypto');
const { File } = require('megajs');
const { archiveFilename, partNumber } = require('./archive.cjs');

function megaLink(value) {
  try {
    const url = new URL(value);
    if (url.origin !== 'https://mega.nz' || url.username || url.password || url.search) return '';
    const parts = /^\/file\/([A-Za-z0-9_-]{8})(?:%23([A-Za-z0-9_-]{43}))?$/i.exec(url.pathname);
    const key = parts?.[2] || url.hash.slice(1);
    return parts && /^[A-Za-z0-9_-]{43}$/.test(key) ? url.origin + '/file/' + parts[1] + '#' + key : '';
  } catch { return ''; }
}

async function downloadMega(link, { directory, space, control, report }, open = value => File.fromURL(value)) {
  const url = megaLink(link);
  if (!url) throw new Error('MEGA did not provide a public file and decryption key.');
  await control?.wait();
  const file = open(url);
  await file.loadAttributes();
  const name = archiveFilename(file.name);
  if (file.directory || !name || !Number.isSafeInteger(file.size) || file.size <= 0) throw new Error('MEGA did not provide a downloadable archive.');
  if (BigInt(file.size) * 2n > space) throw new Error('Free disk space for the MEGA archive and extracted game.');
  const target = path.join(directory, name);
  const partial = target + '.mega-part';
  const complete = target + '.mega-complete';
  const identity = createHash('sha256').update(url).digest('hex');
  const cache = await fs.readFile(complete, 'utf8').catch(() => '');
  const existing = await fs.lstat(target).catch(() => null);
  if (existing?.isFile() && existing.size === file.size && cache === identity) return [{ name, number: partNumber(name), bytes: file.size }];
  for (;;) {
    await control?.wait();
    const pause = new AbortController();
    const unlisten = control?.listen(value => { if (value) pause.abort(); });
    const signal = control ? AbortSignal.any([control.signal, pause.signal]) : pause.signal;
    try {
      await fs.rm(partial, { force: true });
      signal.throwIfAborted();
      const stream = file.download({ forceHttps: true, maxConnections: 2 });
      let updated = 0;
      stream.on('progress', info => {
        if (Date.now() - updated < 200) return;
        updated = Date.now();
        report({ overallBytes: info.bytesLoaded, overallTotal: file.size, bytes: info.bytesLoaded });
      });
      await pipeline(stream, createWriteStream(partial, { flags: 'wx' }), { signal });
      if ((await fs.lstat(partial)).size !== file.size) throw new Error('The MEGA archive ended before all bytes arrived.');
      await fs.rename(partial, target);
      await fs.writeFile(complete, identity, { flush: true });
      report({ overallBytes: file.size, overallTotal: file.size, bytes: file.size });
      return [{ name, number: partNumber(name), bytes: file.size }];
    } catch (error) {
      if (!pause.signal.aborted) throw error;
    } finally { unlisten?.(); }
  }
}

module.exports = { downloadMega, megaLink };
