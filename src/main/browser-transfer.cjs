const fs = require('node:fs/promises');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { createWriteStream } = require('node:fs');
const { Readable, Transform } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const { archiveFilename, archivePattern } = require('./archive.cjs');
const { httpAddress, request } = require('./sources/resolver.cjs');

function browserArchiveAddress(source, url, start) {
  if (!url || !((source.config.archiveHosts || []).includes(url.hostname) ||
      (source.config.archiveDomains || []).some(domain => url.hostname.endsWith('.' + domain)))) return false;
  const rules = (source.browserArchivePaths || []).filter(rule => rule.host === url.hostname || rule.hostname?.test(url.hostname));
  if (rules.some(rule => rule.listingHosts)) {
    const listing = httpAddress(start.url, source.config.baseUrl, 8192);
    const file = listing?.pathname.replace(/^\/|\/$/g, '');
    return Boolean(listing && rules.some(rule => rule.listingHosts?.includes(listing.hostname) &&
      rule.path.exec(url.pathname)?.[1] === file));
  }
  const bound = rules.filter(rule => rule.fileParameter);
  if (bound.length) {
    const listing = httpAddress(start.url, source.config.baseUrl, 8192);
    return bound.some(rule => {
      const file = listing?.searchParams.get(rule.fileParameter);
      return listing?.hostname === rule.listingHost && file && rule.path.test(url.pathname) &&
        url.searchParams.getAll(rule.fileParameter).length === 1 && file === url.searchParams.get(rule.fileParameter);
    });
  }
  return archivePattern.test(url.pathname) || rules.some(rule => rule.path.test(url.pathname));
}

async function fileSize(file) {
  const info = await fs.lstat(file).catch(error => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  if (info && !info.isFile()) throw new Error('The transfer path is not a regular file.');
  return info?.size || 0;
}

async function browserTransfer(directory, start) {
  const identity = JSON.stringify([start.url, start.method, start.body?.toString()]);
  const key = createHash('sha256').update(identity).digest('hex').slice(0, 24);
  const partial = path.join(directory, key + '.partial');
  const marker = partial + '.json';
  const data = await fs.readFile(marker, 'utf8').then(JSON.parse).catch(() => null);
  const previous = data?.identity === identity ? data : null;
  const name = archiveFilename(previous?.name);
  const target = name && path.join(directory, name);
  const finalBytes = target && await fileSize(target);
  const completed = previous?.completed && finalBytes > 0 && finalBytes === previous.length ? { name, bytes: finalBytes } : null;
  const rawPartial = (await fileSize(partial)) || 0;
  const tempPartial = rawPartial ? 0 : await fileSize(partial + '.crdownload');
  const offset = rawPartial || tempPartial;
  const existing = rawPartial ? partial : partial + '.crdownload';
  const resume = !completed && name && Number.isSafeInteger(previous?.length) && offset > 0 && offset < previous.length &&
    /^"[^"\r\n]+"$/.test(previous.eTag) && Array.isArray(previous.urlChain) && previous.urlChain.length > 0 && previous.urlChain.length <= 8
    ? { name, length: previous.length, urlChain: previous.urlChain, mimeType: previous.mimeType, eTag: previous.eTag,
      offset, path: existing, startTime: previous.startTime } : null;
  return {
    partial, completed, resume,
    async save(value) {
      const temporary = marker + '.' + randomUUID() + '.tmp';
      try {
        await fs.writeFile(temporary, JSON.stringify({ ...value, identity }), { flag: 'wx', flush: true });
        await fs.rename(temporary, marker);
      } finally { await fs.rm(temporary, { force: true }).catch(() => {}); }
    },
    async reset() {
      await Promise.all([partial, partial + '.crdownload', marker].map(file => fs.rm(file, { force: true })));
    }
  };
}

async function resumeBrowserTransfer(input, checkpoint) {
  const { directory, source, start, referer, space, control, report } = input;
  const { resume } = checkpoint;
  const [last] = resume.urlChain.slice(-1);
  const site = new URL(source.config.baseUrl);
  const trusted = value => {
    const url = httpAddress(value, site, 8192);
    return url && (url.origin === site.origin || source.config.hosts.includes(url.hostname) || browserArchiveAddress(source, url, start));
  };
  if (!resume.urlChain.every(trusted) || BigInt(resume.length) * 2n > space) throw new Error('The saved link cannot be resumed.');
  for (;;) {
    await control?.wait();
    const offset = await fileSize(resume.path);
    const pause = new AbortController();
    const unsubscribe = control?.listen(paused => { if (paused) pause.abort(); });
    const signal = AbortSignal.any([AbortSignal.timeout(90 * 60 * 1000), pause.signal, ...(control ? [control.signal] : [])]);
    try {
      if (offset > resume.length || offset < resume.offset) throw new Error('The downloaded bytes changed on disk.');
      if (offset < resume.length) {
        const response = await request(input.network?.fetch || fetch, new URL(last), referer, { signal,
          headers: { Range: 'bytes=' + offset + '-', 'If-Range': resume.eTag, 'Accept-Encoding': 'identity' } });
        const range = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(response.headers.get('content-range') || '');
        if (response.status !== 206 || !range || +range[1] !== offset || +range[2] !== resume.length - 1 ||
          +range[3] !== resume.length || response.headers.get('etag') !== resume.eTag || !response.body ||
          /text\/html|application\/(?:json|xhtml\+xml)/i.test(response.headers.get('content-type') || '')) {
          await response.body?.cancel();
          throw new Error('The mirror did not accept the saved range.');
        }
        let written = offset;
        const monitor = new Transform({
          transform(chunk, _encoding, callback) {
            written += chunk.length;
            if (written > resume.length) return callback(new Error('The mirror exceeded the agreed file size.'));
            report({ overallBytes: written, overallTotal: resume.length, bytes: written });
            callback(null, chunk);
          }
        });
        await pipeline(Readable.fromWeb(response.body), monitor, createWriteStream(resume.path, { flags: 'a' }), { signal });
        if (written !== resume.length) throw new Error('The resumed transfer ended before the complete file arrived.');
      }
      await fs.rename(resume.path, path.join(directory, resume.name));
      await checkpoint.save({ name: resume.name, length: resume.length, completed: true });
      return { name: resume.name, bytes: resume.length };
    } catch (error) {
      if (!pause.signal.aborted) throw error;
    } finally { unsubscribe?.(); }
  }
}

module.exports = { browserArchiveAddress, browserTransfer, resumeBrowserTransfer };
