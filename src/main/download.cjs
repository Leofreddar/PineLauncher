const path = require('node:path');
const fs = require('node:fs/promises');
const { createWriteStream } = require('node:fs');
const { Readable, Transform } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const { createHash, randomUUID } = require('node:crypto');
const { archiveFilename, partNumber } = require('./archive.cjs');
const { expandWindowsDisc, unpackWindowsDisc } = require('./disc-image.cjs');
const { localWindowsPath } = require('./platform.cjs');
const { newerVersion } = require('./updates.cjs');
const { checkMultipart, raceMirrors } = require('./mirror-availability.cjs');

const sessionId = /^(?:web-[a-f0-9]{64}|dl-[a-f0-9]{32})$/;
const pauseTransfer = new Error('Transfer paused');

class ArchiveSecurityError extends Error {
  constructor() {
    super('Windows security blocked a file. If your security software clears the file, retry to use the archive already on disk.');
  }
}

function offerId(offer) {
  return createHash('sha256').update(JSON.stringify(offer.map(({ url, method, body }) => [url, method, body?.toString()])))
    .digest('hex').slice(0, 24);
}

function uniqueArchives(parts) {
  const groups = new Map();
  for (const part of parts) {
    const key = part.name.toLowerCase().replace(/\.part\d+(\.rar)?$|\.\d{3}$/, '$1')
      .replace(/\.r\d{2}$/i, '.rar').replace(/\.z\d{2}$/i, '.zip');
    const group = groups.get(key) || [];
    group.push(part);
    groups.set(key, group);
  }
  return (groups.values().next().value || []).sort((a, b) => {
    const priority = part => /\.(?:rar|zipx?)$/i.test(part.name) && !/\.part\d+\.rar$/i.test(part.name) ? -1 : part.number;
    return priority(a) - priority(b);
  });
}
async function size(file) {
  const stat = await fs.lstat(file).catch(error => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  if (stat && !stat.isFile()) throw new Error('The transfer file uses a filesystem link or is not a regular file.');
  return stat?.size || 0;
}
async function discard(...files) {
  await Promise.all(files.map(file => fs.rm(file, { force: true })));
}

async function downloadPart(source, part, referer, directory, report, pausedSignal, limit = Infinity) {
  const final = path.join(directory, part.name);
  const partial = final + '.part';
  const marker = partial + '.json';
  const completed = final + '.complete.json';
  const receipt = await fs.readFile(completed, 'utf8').then(JSON.parse).catch(() => null);
  if (receipt?.url === part.url && receipt.bytes > 0 && receipt.bytes <= limit &&
      await size(final) === receipt.bytes && (!part.size || receipt.bytes === part.size)) {
    report(receipt.bytes, receipt.bytes, 0);
    return receipt.bytes;
  }
  await discard(final, completed);
  let offset = await size(partial);
  let validator = await fs.readFile(marker, 'utf8').then(JSON.parse).catch(() => null);
  if (!/^"[^"\r\n]+"$/.test(validator?.etag) || validator.url !== part.url) {
    offset = 0;
    validator = null;
  }
  const headers = { 'Accept-Encoding': 'identity', ...(offset ? { Range: 'bytes=' + offset + '-', 'If-Range': validator.etag } : {}) };
  const timeout = AbortSignal.timeout(90 * 60 * 1000);
  const signal = pausedSignal ? AbortSignal.any([timeout, pausedSignal]) : timeout;
  const response = await source.downloadPartAsync(part, referer, { headers, signal });
  const type = response.headers.get('content-type') || '';
  if (![200,206].includes(response.status) || !response.body || /text\/html|application\/(?:json|xhtml\+xml)/i.test(type)) {
    await response.body?.cancel();
    if (response.status === 416) await discard(partial, marker);
    throw new Error('The host did not return archive bytes (HTTP ' + response.status + ').');
  }

  let length = Number(response.headers.get('content-length')) || null;
  const etag = response.headers.get('etag');
  if (response.status === 206) {
    const contentRange = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(response.headers.get('content-range') || '');
    if (!offset || !contentRange || +contentRange[1] !== offset || etag !== validator?.etag ||
        +contentRange[2] + 1 !== +contentRange[3]) {
      await response.body.cancel();
      await discard(partial, marker);
      throw new Error('The host returned a mismatched resume range.');
    }
    length = +contentRange[3];
  } else {
    offset = 0;
  }
  if (length && length > limit) {
    await response.body.cancel();
    throw new Error('Free disk space for the archive and extracted game, then retry.');
  }
  if (!offset) {
    await discard(marker, partial);
    if (/^"[^"\r\n]+"$/.test(etag)) await fs.writeFile(marker, JSON.stringify({ etag, url: part.url }), { flag: 'wx', flush: true });
  }

  let written = offset;
  const started = Date.now();
  let tick = 0;
  const track = new Transform({
    transform(chunk, _encoding, callback) {
      written += chunk.length;
      if (written > limit) return callback(new Error('The transfer exceeded the available space for this archive.'));
      const elapsed = Math.max(1, Date.now() - started);
      if (Date.now() - tick > 175) {
        report(written, length, Math.round((written - offset) * 1000 / elapsed));
        tick = Date.now();
      }
      callback(null, chunk);
    }
  });
  await pipeline(Readable.fromWeb(response.body), track, createWriteStream(partial, { flags: offset ? 'a' : 'w' }), { signal });
  if ((length && written !== length) || (part.size && written !== part.size)) {
    await discard(partial, marker);
    throw new Error('The downloaded size did not match the file size.');
  }
  await fs.writeFile(completed, JSON.stringify({ bytes: written, url: part.url }), { flag: 'wx', flush: true });
  await fs.rename(partial, final);
  await discard(marker);
  report(written, length || written, 0);
  return written;
}

async function transferPart(source, part, referer, directory, report, control, limit) {
  if (!control) return downloadPart(source, part, referer, directory, report, undefined, limit);
  for (;;) {
    await control.wait();
    const abort = new AbortController();
    const unsubscribe = control.listen(paused => { if (paused) abort.abort(pauseTransfer); });
    try {
      return await downloadPart(source, part, referer, directory, report,
        AbortSignal.any([abort.signal, control.signal]), limit);
    } catch (error) {
      if (abort.signal.reason !== pauseTransfer) throw error;
    } finally { unsubscribe(); }
  }
}

class DownloadQueue {
  #mirrorStarts = new Map();

  constructor(directory, archiver, sandbox, onProgress, browser) {
    this.directory = directory;
    this.archiver = archiver;
    this.sandbox = sandbox;
    this.onProgress = onProgress;
    this.browser = browser;
  }

  outputFor(id) {
    if (!sessionId.test(id)) throw new Error('Invalid download folder.');
    return path.join(this.directory, id, 'scratch', 'extracted');
  }

  async discard(id, recycle) {
    if (!sessionId.test(id)) throw new Error('The download folder is unavailable.');
    const root = path.join(this.directory, id);
    if (!(await fs.lstat(root).catch(() => null))?.isDirectory()) return;
    await this.sandbox.verifyFolder(root);
    if (recycle) await recycle(root);
    else await fs.rm(root, { force: true, recursive: true, maxRetries: 5, retryDelay: 100 });
  }

  #rankMirrors(source, offers, payload, stored) {
    const saved = new Set(stored.filter(entry => entry.isFile() &&
      (archiveFilename(entry.name) || /\.(?:partial|crdownload|aria2)$/i.test(entry.name)))
      .map(entry => path.relative(payload, entry.parentPath).split(path.sep)[0]));
    return offers.map((offer, index) => {
      const start = offer[0];
      const score = this.#mirrorStarts.get(source.id + ':' + start.mirror);
      return { offer, rank: saved.has(offerId(offer)) ? -2 : start.transfer === 'torrent' ? -1 :
        score && Date.now() - score.at < 30 * 60 * 1000 ? score.delay : 10000 + index * 3500 };
    }).sort((a, b) => a.rank - b.rank).map(entry => entry.offer);
  }

  async download(game, source, control, progress = this.onProgress) {
    const report = event => progress?.({ id: game.id, ...event });
    await control?.wait();
    const html = await source.resolvePageAsync(game.page, control?.signal);
    const release = source.release?.(html) || '';
    if (game.previousRelease && !newerVersion(game.previousRelease, release)) {
      throw new Error('The provider no longer lists a newer release.');
    }
    let browserOffers = this.browser && (source.browserOffers?.(html, game.page) ||
      [source.browserStart?.(html, game.page)].filter(Boolean).map(start => [start]));
    if (game.mirror) {
      browserOffers = browserOffers?.filter(offer => offer[0]?.mirror === game.mirror);
      if (!browserOffers?.length) throw new Error('This game no longer lists that mirror.');
    } else if (game.update) browserOffers = browserOffers?.filter(offer => offer[0]?.transfer !== 'torrent');
    const useNamedMirrors = browserOffers?.some(offer => offer[0]?.mirror);
    const parts = game.mirror || useNamedMirrors ? [] : uniqueArchives(await source.extractPartsAsync(html, game.page, Boolean(browserOffers?.length), control?.signal));
    if (!parts.length && !browserOffers?.length) throw new Error('This listing did not provide an archive PineLauncher can download.');
    const advertised = source.size?.(html);
    if (!(await fs.lstat(this.archiver).catch(() => null))?.isFile()) {
      throw new Error('Install 64-bit 7-Zip in its default location or use the bundled Windows build.');
    }
    await this.sandbox.verifyHost();
    const output = this.outputFor(game.session || game.id);
    const session = path.dirname(path.dirname(output));
    const payload = path.join(session, 'game');
    const tools = path.join(session, 'tools');
    await fs.mkdir(session, { recursive: true });
    if ((await fs.realpath(session)).toLowerCase() !== session.toLowerCase()) {
      throw new Error('The download directory uses a filesystem link.');
    }
    await fs.mkdir(payload, { recursive: true });
    await fs.mkdir(tools, { recursive: true });
    for (const directory of [payload, tools]) {
      if ((await fs.realpath(directory)).toLowerCase() !== directory.toLowerCase()) {
        throw new Error('The download directory uses a filesystem link.');
      }
    }
    const disk = await fs.statfs(session, { bigint: true });
    const stored = await fs.readdir(payload, { withFileTypes: true, recursive: true });
    const cached = await Promise.all(stored.filter(item => item.isFile() &&
      (archiveFilename(item.name) || /\.(?:part|partial|crdownload)$/i.test(item.name)))
      .map(item => fs.lstat(path.join(item.parentPath, item.name), { bigint: true })));
    const space = disk.bavail * disk.bsize + cached.reduce((sum, item) => sum + item.size, 0n);
    if (advertised && space < BigInt(advertised) * 2n) {
      throw new Error('Free disk space for the archive and extracted game, then retry.');
    }
    await fs.rm(path.join(session, 'ready'), { force: true });
    const tool = await this.stageArchiver(tools);
    const discFiles = async () => {
      await this.sandbox.verifyFolder(output);
      const disc = await expandWindowsDisc(output, this.sandbox, session, tool, control?.signal,
        () => report({ phase: 'extracting', message: 'Reading disc image…' }));
      const discMarker = path.join(session, 'disc-folder');
      if (disc) await fs.writeFile(discMarker, path.relative(output, disc));
      else await fs.rm(discMarker, { force: true });
      return output;
    };

    const unpack = async (part, directory = payload) => {
      await control?.wait();
      const archive = path.join(directory, part.name);
      const archiveOperation = async (phase, message, args) => {
        const update = operationPercent => report({ phase, message, release, operationPercent });
        update(0);
        try { await this.sandbox.tool(session, tool, args, control?.signal, update); }
        catch (error) {
          if (/failed \(22[56]\)|0x(?:800700e[12]|c000090[67])|ERROR_VIRUS_(?:INFECTED|DELETED)|operation did not complete successfully because the file contains a virus|file contains a virus and cannot be opened/i.test(error.message)) {
            throw new ArchiveSecurityError();
          }
          throw error;
        }
        update(100);
      };
      await archiveOperation('checking', 'Checking archive…', ['t', '-y', '--', archive]);
      await fs.mkdir(path.dirname(output), { recursive: true });
      await this.sandbox.verifyFolder(path.dirname(output));
      await fs.rm(output, { recursive: true, force: true });
      await fs.mkdir(output);
      await archiveOperation('extracting', 'Extracting files…', ['x', '-y', '-o' + output, '--', archive]);
      return discFiles();
    };
    if (!parts.length) {
      const ranked = game.mirror ? browserOffers : this.#rankMirrors(source, browserOffers, payload, stored);
      const ordered = [...new Map(ranked.map(offer => [offerId(offer), offer])).values()];
      const cachedOffers = new Set(stored.filter(entry => entry.isFile() && /\.(?:partial|crdownload|mega-part|mega-complete|aria2|json|rar|zip|7z)$/i.test(entry.name))
        .map(entry => path.relative(payload, entry.parentPath).split(path.sep)[0]));
      return raceMirrors(ordered, control, async (offer, control, update, claim) => {
        const key = offerId(offer);
        const directory = path.join(payload, key);
        await fs.mkdir(directory, { recursive: true });
        await this.sandbox.verifyFolder(directory);
        control.signal.throwIfAborted();
        const incoming = [];
        let received = 0;
        const first = offer[0];
        const mirrorKey = source.id + ':' + first.mirror;
        const startedAt = Date.now();
        let started = false;
        const recordStart = delay => {
          if (!first.mirror || first.transfer === 'torrent' || control?.paused) return;
          const previous = this.#mirrorStarts.get(mirrorKey);
          this.#mirrorStarts.set(mirrorKey, { at: Date.now(), delay: previous ? Math.round((delay * 2 + previous.delay) / 3) : delay });
        };
        let checking = false;
        try {
          if (offer.length > 1) {
            update({ message: 'Checking archive parts on ' + first.mirror + '…' });
            await checkMultipart(offer, (start, signal) => this.browser({ source, start, probe: true,
              referer: start.referer || game.page, directory, space,
              control: { signal, get paused() { return control?.paused; }, listen: listener => control?.listen(listener) } }),
            control?.signal);
          }
          for (const start of offer) {
            await control?.wait();
            const batch = await this.browser({ source, start: { ...start, interactive: Boolean(game.mirror) },
              referer: start.referer || game.page, directory,
              space: space - 2n * BigInt(received), control, report: event => {
                if (!started && event.overallBytes > 0) {
                  started = true;
                  recordStart(Date.now() - startedAt);
                }
                update(event.message ? event : { ...event, overallBytes: received + event.overallBytes,
                  overallTotal: offer.length === 1 ? event.overallTotal : advertised || null });
              } });
            claim();
            if (start.transfer === 'torrent' && batch?.torrent) {
              const files = batch.torrent;
              if (files !== path.join(directory, 'files')) throw new Error('The torrent output is unavailable.');
              await this.sandbox.verifyFolder(files);
              const entries = await fs.readdir(files, { withFileTypes: true });
              const filesOnly = entries.filter(entry => entry.isFile());
              const archives = filesOnly.map(entry => archiveFilename(entry.name)).filter(Boolean)
                .map(name => ({ name, number: partNumber(name) }));
              if (archives.length && !entries.some(entry => entry.isDirectory()) && !filesOnly.some(entry => /\.(?:exe|iso|cue|com)$/i.test(entry.name))) {
                const parts = uniqueArchives(archives);
                return await unpack(parts[0], files);
              }
              report({ phase: 'extracting', message: 'Preparing torrent files…', release });
              await fs.mkdir(path.dirname(output), { recursive: true });
              await this.sandbox.verifyFolder(path.dirname(output));
              await fs.rm(output, { recursive: true, force: true });
              await this.sandbox.publish(files, output);
              return await discFiles();
            }
            for (const part of batch) {
              if (start.number > 0 && part.number > 0 && start.number !== part.number) {
                throw new Error('The mirror returned an unexpected archive part.');
              }
              if (incoming.some(item => item.name.toLowerCase() === part.name.toLowerCase())) {
                throw new Error('The mirror returned the same archive part twice.');
              }
              incoming.push(part);
              received += part.bytes || 0;
            }
          }
          const selected = uniqueArchives(incoming);
          if (!selected.length || selected.length !== incoming.length) throw new Error('The mirror did not offer one complete archive.');
          checking = true;
          return await unpack(selected[0], directory);
        } catch (error) {
          control.signal.throwIfAborted();
          if (error instanceof ArchiveSecurityError) throw error;
          if (!started && !checking) recordStart(45000);
          if (checking) await discard(...incoming.map(part => path.join(directory, part.name)));
          throw error;
        }
      }, { parallel: !game.mirror && ordered.every(offer => offer[0].method === 'GET' && offer[0].mirror),
        saved: offer => cachedOffers.has(offerId(offer)), report, fatal: error => error instanceof ArchiveSecurityError });
    }

    let latest;
    for (let retry = 0; retry < 3; retry++) {
      let totalWritten = 0;
      let validating = false;
      try {
        for (const [index, part] of parts.entries()) {
          const partProgress = (bytes, total, speed) => report({
            part: index + 1, parts: parts.length, bytes, total, speed,
            overallBytes: totalWritten + bytes, overallTotal: parts.length === 1 && total ? total : advertised
          });
          totalWritten += await transferPart(source, part, game.page, payload, partProgress, control,
            Math.min(Number(space / 2n), Number.MAX_SAFE_INTEGER) - totalWritten);
        }
        validating = true;
        // Listing sizes are typically rounded. Response Content-Length is checked exactly per part.
        if (advertised && Math.abs(totalWritten - advertised) > Math.max(16 * 1024 * 1024, advertised * 0.12)) {
          throw new Error('The complete download differs from the advertised size.');
        }
        return await unpack(parts[0]);
      } catch (error) {
        control?.signal.throwIfAborted();
        if (error instanceof ArchiveSecurityError) throw error;
        latest = error;
        if (validating && retry < 2) {
          for (const part of parts) await discard(path.join(payload, part.name), path.join(payload, part.name + '.complete.json'));
        }
      }
    }
    throw new Error('Download failed after three attempts. ' + latest.message);
  }

  async stageArchiver(tools) {
    const tool = path.join(tools, path.basename(this.archiver));
    if (!(await fs.lstat(this.archiver).catch(() => null))?.isFile()) {
      throw new Error('Use the packaged Windows build or install 64-bit 7-Zip in its default location.');
    }
    await fs.copyFile(this.archiver, tool);
    const dll = path.join(path.dirname(this.archiver), '7z.dll');
    if ((await fs.lstat(dll).catch(() => null))?.isFile()) await fs.copyFile(dll, path.join(tools, '7z.dll'));
    return tool;
  }

  async readDisc(file) {
    localWindowsPath(file);
    const original = await fs.lstat(file, { bigint: true });
    if (!original.isFile() || original.size === 0n || path.relative(file, await fs.realpath(file))) {
      throw new Error('Choose a local disc image file.');
    }
    await this.sandbox.verifyHost();
    await fs.mkdir(this.directory, { recursive: true });
    await this.sandbox.verifyFolder(this.directory);
    const space = await fs.statfs(this.directory, { bigint: true });
    if (space.bavail * space.bsize < original.size * 2n) throw new Error('Free enough disk space for the disc copy and its extracted files.');
    const id = 'dl-' + randomUUID().replace(/-/g, '');
    const output = this.outputFor(id);
    const session = path.dirname(path.dirname(output));
    await fs.mkdir(session);
    const input = path.join(session, 'game');
    const tools = path.join(session, 'tools');
    try {
      await Promise.all([fs.mkdir(input), fs.mkdir(tools), fs.mkdir(output, { recursive: true })]);
      const copy = path.join(input, 'installation.iso');
      await fs.copyFile(file, copy);
      const tool = await this.stageArchiver(tools);
      const disc = await unpackWindowsDisc(copy, output, this.sandbox, session, tool);
      if (!disc) { await this.discard(id); return null; }
      await fs.writeFile(path.join(session, 'disc-folder'), path.relative(output, disc));
      return { session: id, output };
    } catch (error) {
      await this.discard(id).catch(() => {});
      throw error;
    }
  }

  sessionForFile(file) {
    const relative = path.relative(this.directory, file);
    if (!relative || path.isAbsolute(relative) || relative === '..' || relative.startsWith('..' + path.sep)) return null;
    const [id, scratch, tree, ...target] = relative.split(path.sep);
    return sessionId.test(id) && scratch === 'scratch' && tree === 'extracted' && target.length ? id : '';
  }

  async requirePrepared(file) {
    const id = this.sessionForFile(file);
    if (id === null) return;
    if (!id || !(await fs.lstat(path.join(this.directory, id, 'ready')).catch(() => null))?.isFile()) {
      throw new Error('Finish downloading and any required setup before importing this game.');
    }
  }

  async requireExtracted(id) {
    const output = this.outputFor(id);
    await this.requirePrepared(path.join(output, 'placeholder'));
    await this.sandbox.verifyFolder(output);
    return output;
  }

  async legacyReady() {
    const folders = await fs.readdir(this.directory, { withFileTypes: true }).catch(error => {
      if (error.code === 'ENOENT') return [];
      throw error;
    });
    const ready = [];
    for (const folder of folders.filter(entry => entry.isDirectory() && /^web-[a-f0-9]{64}$/.test(entry.name)).slice(0, 60)) {
      const session = path.join(this.directory, folder.name);
      if (!(await fs.lstat(path.join(session, 'ready')).catch(() => null))?.isFile()) continue;
      try {
        await this.requireExtracted(folder.name);
        const payload = path.join(session, 'game');
        await this.sandbox.verifyFolder(payload);
        const name = (await fs.readdir(payload, { withFileTypes: true })).find(item => item.isFile() && archiveFilename(item.name))?.name;
        if (name) ready.push({ session: folder.name, title: name.replace(/\.(?:zipx?|rar|7z)(?:\.\d{3})?$/i, '')
          .replace(/[._-]v?\d[\d._-]*.*$/i, '').replace(/[._]+/g, ' ').slice(0, 100) });
      } catch { /* Leave unverifiable legacy files alone. */ }
    }
    return ready;
  }

  async findSetup(output) {
    const directories = [output];
    const disc = await fs.readFile(path.join(path.dirname(path.dirname(output)), 'disc-folder'), 'utf8')
      .catch(error => { if (error.code === 'ENOENT') return ''; throw error; });
    if (disc) {
      const parts = disc.split(path.sep);
      if (path.isAbsolute(disc) || parts.some(part => !part || part === '.' || part === '..')) throw new Error('The disc files are unavailable.');
      const folder = path.join(output, disc);
      await this.sandbox.verifyFolder(folder);
      directories.unshift(folder);
      const nested = (await fs.readdir(folder, { withFileTypes: true })).filter(item => item.isDirectory());
      if (nested.length === 1) directories.push(path.join(folder, nested[0].name));
    }
    const folders = (await fs.readdir(output, { withFileTypes: true })).filter(item => item.isDirectory());
    if (folders.length === 1) directories.push(path.join(output, folders[0].name));
    const expected = new Set(['applydreamm.bat', 'applydreamm.cmd', 'applydreamm.exe', 'setup.bat', 'setup.cmd', 'setup.exe', 'install.exe']);
    for (const folder of directories) {
      const entries = (await fs.readdir(folder, { withFileTypes: true }))
        .filter(item => item.isFile() && expected.has(item.name.toLowerCase()));
      const preferred = entries.find(item => /^applydreamm/i.test(item.name)) || entries[0];
      if (preferred) return path.join(folder, preferred.name);
    }
    return null;
  }

  async prepare(game, output, approve) {
    const expected = this.outputFor(game.session || game.id);
    if (output !== expected || (await fs.realpath(output)).toLowerCase() !== expected.toLowerCase()) {
      throw new Error('The extracted folder is unavailable.');
    }
    const session = path.dirname(path.dirname(expected));
    const setup = await this.findSetup(output);
    if (setup) {
      if (!await approve(setup)) throw new Error('Setup was cancelled. This download is not ready to import.');
      const script = /\.(?:cmd|bat)$/i.test(setup);
      const binary = script ? path.join(process.env.SystemRoot, 'System32', 'cmd.exe') : setup;
      await this.sandbox.tool(session, binary, script ? [setup] : []);
    }
    await fs.writeFile(path.join(session, 'ready'), '');
  }
}

module.exports = { DownloadQueue, downloadPart, transferPart, uniqueArchives, sessionId };

