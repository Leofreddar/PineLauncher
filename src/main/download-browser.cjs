const { BrowserWindow } = require('electron');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');
const { httpAddress } = require('./sources/resolver.cjs');
const { archivePattern: archive, archiveFilename, partNumber } = require('./archive.cjs');
const { browserTransfer, resumeBrowserTransfer } = require('./browser-transfer.cjs');
const { downloadMega, megaLink } = require('./mega-download.cjs');
const { downloadTorrent, torrentLink } = require('./torrent-download.cjs');

async function downloadInBrowser(input) {
  const transfer = await browserTransfer(input.directory, input.start);
  if (transfer.completed) {
    if (2n * BigInt(transfer.completed.bytes) > input.space) throw new Error('Free disk space for the archive and extracted game.');
    input.report({ overallBytes: transfer.completed.bytes, overallTotal: transfer.completed.bytes, bytes: transfer.completed.bytes });
    return [{ ...transfer.completed, number: partNumber(transfer.completed.name) }];
  }
  if (transfer.resume) {
    try {
      const part = await resumeBrowserTransfer(input, transfer);
      return [{ ...part, number: partNumber(part.name) }];
    }
    catch (error) {
      input.control?.signal.throwIfAborted();
      input.report({ message: 'Restarting this part. ' + error.message });
    }
  }
  await transfer.reset();
  const result = await browserDownload(input, transfer);
  if (result?.mega) return downloadMega(result.mega, input);
  if (result?.magnet) return downloadTorrent(input.aria, result.magnet, input);
  return result;
}

function browserDownload({ source, start, referer, directory, space, report, control }, transfer) {
  control?.signal.throwIfAborted();
  const site = new URL(source.config.baseUrl);
  const win = new BrowserWindow({
    show: false,
    webPreferences: {
      partition: 'pine-download-' + randomUUID(), sandbox: true, contextIsolation: true,
      nodeIntegration: false, webviewTag: false, navigateOnDragDrop: false, devTools: false,
      backgroundThrottling: false
    }
  });
  const contents = win.webContents;
  const session = contents.session;
  const pages = new Set([site.hostname, ...source.config.hosts]);
  const frames = new Set(source.browserFrames || []);
  const resources = new Set([...pages, ...frames, ...(source.config.browserResources || [])]);
  const archiveHosts = new Set(source.config.archiveHosts || []);
  const archiveDomains = source.config.archiveDomains || [];
  const blobHosts = new Set(source.config.browserBlobHosts || []);
  const completedSteps = new Set();
  const steps = source.browserSteps || [];
  const mirror = start.mirror || source.displayName;
  const connection = 'Connecting to ' + mirror + '…';
  const connectTimeout = (!start.interactive && start.automaticTimeout) || start.timeout || 70000;
  let state = '';
  let inspecting = false;
  let active;
  let finished = false;
  let settle;
  let deadline;
  let unsubscribe;
  let connectUntil;
  let received = 0;

  const address = value => httpAddress(value, site, 8192);
  const blobAddress = value => {
    try { return value.startsWith('blob:') && blobHosts.has(new URL(new URL(value).origin).hostname); }
    catch { return false; }
  };
  const archiveAddress = url => url && archive.test(url.pathname) &&
    (archiveHosts.has(url.hostname) || archiveDomains.some(domain => url.hostname.endsWith('.' + domain)));
  const allowed = value => {
    const url = address(value);
    return blobAddress(value) || url && (pages.has(url.hostname) || archiveAddress(url));
  };
  const finish = (error, parts) => {
    if (finished) return;
    finished = true;
    clearInterval(poll);
    clearTimeout(deadline);
    unsubscribe?.();
    control?.signal.removeEventListener('abort', cancel);
    if (!win.isDestroyed()) win.destroy();
    if (error) settle.reject(new Error(error));
    else settle.resolve(parts);
  };
  const setStatus = (message, needsVerification = false) => {
    if (message === state) return;
    state = message;
    report({ message, needsVerification });
  };
  const waitStatus = () => {
    if (start.mirror) setStatus('Waiting for ' + mirror + ' (' + Math.max(0, Math.ceil((connectUntil - Date.now()) / 1000)) + 's until timeout)…');
  };
  const stop = message => finish(message);
  const cancel = () => { active?.cancel(); stop('Download cancelled.'); };
  const handoff = (value, fromPage = contents.getURL()) => {
    if (start.transfer === 'mega') {
      const mega = megaLink(value);
      if (mega && pages.has('mega.nz')) { finish(null, { mega }); return true; }
    }
    if (start.transfer === 'torrent') {
      const magnet = torrentLink(value);
      const from = address(fromPage);
      if (magnet && from && source.torrentPages?.some(entry =>
        entry.host === from.hostname && entry.paths.includes(from.pathname))) {
        finish(null, { magnet });
        return true;
      }
    }
    return false;
  };
  const startDeadline = () => {
    clearTimeout(deadline);
    if (control?.paused) return;
    if (active) {
      deadline = setTimeout(() => {
        if (active.getState() === 'completed') return;
        active.cancel();
        stop(mirror + ' stopped sending data.');
      }, 25000);
      return;
    }
    connectUntil = Date.now() + connectTimeout;
    deadline = setTimeout(() => stop('No archive link became available before the connection timed out.'), connectTimeout);
  };

  session.setPermissionCheckHandler(() => false);
  session.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
  contents.on('will-attach-webview', event => event.preventDefault());
  contents.setWindowOpenHandler(details => {
    if (handoff(details.url)) return { action: 'deny' };
    const target = address(details.url);
    if (archiveAddress(target) && !active && !details.postBody) {
      void contents.loadURL(target.href, { httpReferrer: contents.getURL() }).catch(() => {});
    }
    return { action: 'deny' };
  });
  const stopUnknownNavigation = (event, legacyUrl) => {
    if (event.isMainFrame === false) return;
    const value = event.url || legacyUrl;
    if (handoff(value)) { event.preventDefault(); return; }
    if (allowed(value)) return;
    event.preventDefault();
    const url = address(value);
    if (url && !active && archive.test(url.pathname)) {
      queueMicrotask(() => stop('Unconfigured archive mirror: ' + url.hostname + '.'));
    }
  };
  contents.on('will-navigate', stopUnknownNavigation);
  contents.on('will-redirect', stopUnknownNavigation);
  contents.on('did-fail-load', (_event, code, _description, value, mainFrame) => {
    if (mainFrame && code !== -3 && !active && allowed(value)) {
      stop('The download host is unavailable. Try again later.');
    }
  });
  contents.on('render-process-gone', () => stop('The background download session ended. Try again.'));
  session.webRequest.onBeforeRedirect(details => {
    if (details.resourceType === 'mainFrame' && !finished) handoff(details.redirectURL, details.url);
  });
  session.webRequest.onResponseStarted(details => {
    if (!active && details.resourceType === 'mainFrame' && [404, 410, 429, 500, 502, 503, 504].includes(details.statusCode)) {
      stop('The download mirror returned HTTP ' + details.statusCode + '.');
    }
  });

  session.webRequest.onBeforeRequest((request, callback) => {
    const url = address(request.url);
    const type = request.resourceType;
    const permitted = blobAddress(request.url) || url && ((type === 'mainFrame' || type === 'subFrame' || type === 'other' || type === 'xhr') && archiveAddress(url) ||
      (type === 'mainFrame' ? pages.has(url.hostname) :
        type === 'subFrame' ? frames.has(url.hostname) || pages.has(url.hostname) : resources.has(url.hostname)));
    callback({ cancel: !permitted });
  });

  session.on('will-download', (event, item, sender) => {
    const name = archiveFilename(item.getFilename());
    const total = item.getTotalBytes();
    const chain = item.getURLChain();
    const initiator = item.getInitiatorOrigin?.();
    if (sender !== contents || active || !chain.length || !chain.every(allowed) ||
        (initiator && initiator !== 'null' && !allowed(initiator))) {
      event.preventDefault();
      return;
    }
    if (!name) {
      event.preventDefault();
      queueMicrotask(() => stop('The download mirror did not return a supported archive filename.'));
      return;
    }
    if (!Number.isSafeInteger(total) || total < 0 || BigInt(total) * 2n > space) {
      event.preventDefault();
      queueMicrotask(() => stop('Free more disk space for the archive and extracted game.'));
      return;
    }
    active = item;
    startDeadline();
    const partial = transfer.partial;
    let retries = 0;
    item.setSavePath(partial);
    const checkpoint = transfer.save({ name, length: total, urlChain: chain, mimeType: item.getMimeType(),
      eTag: item.getETag(), startTime: item.getStartTime() }).catch(error => console.error(error.message));
    if (control?.paused) item.pause();
    const update = () => report({
      part: 1, parts: 1, bytes: item.getReceivedBytes(), total,
      speed: item.getCurrentBytesPerSecond?.() || 0, overallBytes: item.getReceivedBytes(), overallTotal: total
    });
    update();
    item.on('updated', (_event, status) => {
      const current = item.getReceivedBytes();
      if (current > received) {
        received = current;
        startDeadline();
      }
      if (BigInt(item.getReceivedBytes()) * 2n > space) {
        stop('The transfer exceeded the available space for this archive.');
        return;
      }
      update();
      if (status === 'interrupted' && !control?.paused && item.canResume() && retries++ < 2) item.resume();
    });
    item.once('done', async (_event, status) => {
      if (finished) return;
      clearTimeout(deadline);
      try {
        control?.signal.throwIfAborted();
        await checkpoint;
        const bytes = status === 'completed' ? (await fs.stat(partial)).size : 0;
        if (!bytes || total && bytes !== total || BigInt(bytes) * 2n > space) {
          throw new Error('The transfer was incomplete. Retry the download.');
        }
        await fs.rename(partial, path.join(directory, name));
        await transfer.save({ name, length: bytes, completed: true });
        finish(null, [{ name, number: partNumber(name), bytes }]);
      } catch (error) {
        if (control?.signal.aborted) await transfer.reset().catch(() => {});
        stop(error.message);
      }
    });
  });

  const poll = setInterval(async () => {
    if (finished || active || control?.paused || inspecting) return;
    const url = address(contents.getURL());
    if (!url) return waitStatus();
    const candidates = steps.map((step, index) => ({ ...step, index })).filter(step => !completedSteps.has(step.index) &&
      url.pathname.startsWith(step.path) && (!step.host || url.hostname === step.host));
    if (!candidates.length) return waitStatus();
    inspecting = true;
    try {
      const result = await contents.mainFrame.executeJavaScript(`((candidates, page) => {
        if (location.href !== page) return {};
        let cooldown;
        for (const step of candidates) {
          const challenge = step.challenge && document.querySelector(step.challenge);
          if (step.interactive || challenge && !document.querySelector(step.response)?.value) return { verification: true };
          const buttons = [...document.querySelectorAll(step.button)].filter(button => !step.text ||
            button.textContent.trim() === step.text);
          const button = buttons.length === 1 && buttons[0];
          if (!button || button.disabled || button.getAttribute('aria-disabled') === 'true' ||
              step.visible && !button.getClientRects().length) {
            if (step.cooldown && document.querySelector(step.cooldown)) {
              const label = step.countdown && document.querySelector(step.countdown)?.textContent.trim();
              const seconds = label && /(?:^|\\s)(\\d{1,3})$/.exec(label)?.[1];
              cooldown = seconds ? Number(seconds) : null;
            }
            continue;
          }
          if (button.href && button.protocol === 'magnet:') return { handoff: button.href };
          if (step.follow) return { index: step.index, follow: button.href };
          button.click();
          return { index: step.index };
        }
        return { cooldown };
      })(${JSON.stringify(candidates)}, ${JSON.stringify(url.href)})`);
      if (finished || active) return;
      if (result.handoff && handoff(result.handoff)) return;
      if (Number.isInteger(result.index)) {
        completedSteps.add(result.index);
        const follow = candidates.find(step => step.index === result.index)?.follow;
        if (follow) {
          const target = address(result.follow);
          if (!target || target.hostname !== follow.host || target.pathname !== follow.path || !allowed(target.href)) {
            return stop('The download route changed.');
          }
          void contents.loadURL(target.href, { httpReferrer: url.href }).catch(() => {});
        }
        setStatus(connection);
      } else if (result.verification) {
        stop(mirror + ' requires verification. Try another mirror.');
      } else if (result.cooldown !== undefined) {
        setStatus('Waiting for download cooldown on ' + mirror +
          (result.cooldown === null ? '…' : ' (' + result.cooldown + 's)…'));
      } else waitStatus();
    } catch { /* A navigation can replace the document before the timer checks it. */ }
    finally { inspecting = false; }
  }, 600);
  return new Promise((resolve, reject) => {
    settle = { resolve, reject };
    control?.signal.addEventListener('abort', cancel, { once: true });
    startDeadline();
    unsubscribe = control?.listen(paused => {
      if (finished) return;
      if (paused) {
        clearTimeout(deadline);
        active?.pause();
      } else if (active) {
        if (active.isPaused() || active.canResume()) active.resume();
        startDeadline();
      } else startDeadline();
    });
    win.once('closed', () => stop('The background download closed before completion.'));
    setStatus(connection);
    if (handoff(start.url)) return;
    const request = { httpReferrer: referer };
    if (start.method === 'POST' && start.body) Object.assign(request, {
      postData: [{ type: 'rawData', bytes: Buffer.from(start.body.toString()) }],
      extraHeaders: 'Content-Type: application/x-www-form-urlencoded\r\nOrigin: ' + new URL(referer).origin + '\r\n'
    });
    contents.loadURL(start.url, request).catch(() => {});
  });
}

module.exports = { downloadInBrowser, archiveFilename };
