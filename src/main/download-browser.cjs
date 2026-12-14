const { BrowserWindow } = require('electron');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');
const { httpAddress } = require('./sources/resolver.cjs');
const { archivePattern: archive, archiveFilename, partNumber } = require('./archive.cjs');
const { browserArchiveAddress, browserTransfer, resumeBrowserTransfer } = require('./browser-transfer.cjs');
const { downloadMega, megaLink } = require('./mega-download.cjs');
const { downloadTorrent, torrentLink } = require('./torrent-download.cjs');
const { MirrorConnectionError, transientStatuses } = require('./download-network.cjs');
const { MirrorUnavailableError } = require('./mirror-availability.cjs');
const unreachableCodes = new Set([-7, -100, -101, -102, -105, -106, -109, -111, -118, -130, -137]);
class MirrorNoArchiveError extends Error {}

async function downloadInBrowser(input) {
  const transfer = await browserTransfer(input.directory, input.start);
  if (input.probe) {
    if (transfer.completed || transfer.resume) return;
    await requireAvailable(input);
    return browserDownload({ ...input, report: () => {} }, transfer);
  }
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
  await requireAvailable(input);
  await transfer.reset();
  const proxies = input.start.method === 'GET' ? input.network?.proxiesFor(String(input.start.url)) || [] : [];
  const attempt = async route => {
    for (const [index, proxy] of [null, ...proxies].entries()) {
      await input.control?.wait();
      try {
        return await browserDownload({ ...input, route, proxy, proxyIndex: index }, transfer);
      } catch (error) {
        input.control?.signal.throwIfAborted();
        if (!(error instanceof MirrorConnectionError) || index === proxies.length) throw error;
        await transfer.reset();
      }
    }
  };
  let result;
  try { result = await attempt(undefined); }
  catch (error) {
    if (!input.start.alternateRoute || !(error instanceof MirrorConnectionError || error instanceof MirrorNoArchiveError)) throw error;
    await transfer.reset();
    result = await attempt(input.start.alternateRoute);
  }
  if (result?.mega) return downloadMega(result.mega, input);
  if (result?.magnet) return downloadTorrent(input.aria, result.magnet, input);
  return result;
}

async function requireAvailable({ source, start, referer, control }) {
  if (await source.checkAvailability?.(start, start.referer || referer, control?.signal) === false) {
    throw new MirrorUnavailableError();
  }
}

async function browserDownload({ source, start, referer, directory, space, report, control, proxy, proxyIndex, probe, route }, transfer) {
  control?.signal.throwIfAborted();
  referer = start.referer || referer;
  const site = new URL(source.config.baseUrl);
  const win = new BrowserWindow({
    show: false,
    webPreferences: {
      partition: 'pine-download-' + randomUUID(), sandbox: true, contextIsolation: true,
      nodeIntegration: false, webviewTag: false, navigateOnDragDrop: false, devTools: false,
      backgroundThrottling: false, disableDialogs: true
    }
  });
  const contents = win.webContents;
  const session = contents.session;
  try {
    if (proxy) await session.setProxy({ mode: 'fixed_servers', proxyRules: proxy });
    control?.signal.throwIfAborted();
  } catch (error) {
    win.destroy();
    control?.signal.throwIfAborted();
    throw new MirrorConnectionError('PineLauncher could not use this download proxy.');
  }
  const pages = new Set([site.hostname, ...source.config.hosts]);
  const frames = new Set(source.browserFrames || []);
  const resources = new Set([...pages, ...frames, ...(source.config.browserResources || [])]);
  const blobHosts = new Set(source.config.browserBlobHosts || []);
  const completedSteps = new Set();
  const prepared = new Set();
  const steps = source.browserSteps || [];
  const availability = source.browserAvailability || [];
  const verification = source.browserVerification || [];
  const mirror = start.mirror || source.displayName;
  const connection = (route ? 'Trying the alternate ' + mirror + ' server' : 'Connecting to ' + mirror) +
    (proxy ? ' via proxy ' + proxyIndex + '…' : '…');
  const connectTimeout = probe ? 9500 : (!start.interactive && start.automaticTimeout) || start.timeout || 70000;
  let state = '';
  let inspecting = false;
  let active;
  let finished = false;
  let settle;
  let deadline;
  let unsubscribe;
  let connectUntil;
  let connectLimit;
  let lastCooldown;
  let verificationSince = 0;
  let received = 0;
  let responded = false;

  const address = value => httpAddress(value, site, 8192);
  const blobAddress = value => {
    try { return value.startsWith('blob:') && blobHosts.has(new URL(new URL(value).origin).hostname); }
    catch { return false; }
  };
  const archiveAddress = url => browserArchiveAddress(source, url, start);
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
    setImmediate(() => {
      if (!win.isDestroyed()) {
        if (error && active && ['progressing', 'interrupted'].includes(active.getState())) active.cancel();
        win.destroy();
      }
      if (error) settle.reject(error instanceof Error ? error : new Error(error));
      else settle.resolve(parts);
    });
  };
  const setStatus = (message, needsVerification = false) => {
    if (message === state) return;
    state = message;
    report({ message, needsVerification });
  };
  const waitStatus = () => {
    if (responded && start.mirror) setStatus('Checking ' + mirror + ' for an archive…');
  };
  const stop = message => finish(message);
  const cancel = () => stop('Download cancelled.');
  const handoff = (value, fromPage = contents.getURL()) => {
    const host = address(value)?.hostname;
    if (['mega.nz', 'mega.co.nz'].includes(host) && pages.has(host)) {
      const mega = megaLink(value);
      if (mega) finish(null, probe ? undefined : { mega });
      else stop('The MEGA mirror did not provide a public archive and decryption key.');
      return true;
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
  const connectDeadline = until => {
    clearTimeout(deadline);
    connectUntil = until;
    deadline = setTimeout(() => {
      if (probe) return finish();
      stop(responded ? new MirrorNoArchiveError('The host did not provide an archive.') : new MirrorConnectionError('The download host did not respond.'));
    }, Math.max(0, until - Date.now()));
  };
  const startDeadline = () => {
    clearTimeout(deadline);
    if (control?.paused) return;
    if (active) {
      deadline = setTimeout(() => {
        if (active.getState() === 'completed') return;
        stop(mirror + ' stopped sending data.');
      }, 25000);
      return;
    }
    const now = Date.now();
    connectLimit = now + connectTimeout;
    lastCooldown = undefined;
    connectDeadline(now + Math.min(connectTimeout, 16000));
  };

  session.setPermissionCheckHandler(() => false);
  session.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
  contents.on('will-attach-webview', event => event.preventDefault());
  contents.on('will-prevent-unload', event => event.preventDefault());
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
      stop(unreachableCodes.has(code) ? new MirrorConnectionError('The download host is unreachable.') :
        'The download host is unavailable. Try again later.');
    }
  });
  contents.on('render-process-gone', () => stop('The background download session ended. Try again.'));
  session.webRequest.onBeforeRedirect(details => {
    if (details.resourceType !== 'mainFrame' || finished || handoff(details.redirectURL, details.url)) return;
    const from = address(details.url);
    const to = address(details.redirectURL);
    if (to && availability.some(rule => rule.host === to.hostname && rule.exact && rule.path === to.pathname && !rule.title && !rule.heading)) {
      stop(new MirrorUnavailableError());
      return;
    }
    if (from && from.hostname !== site.hostname && to?.origin === site.origin && address(start.url)?.origin !== site.origin) {
      stop(mirror + ' redirected back to the catalog without a file.');
    }
  });
  session.webRequest.onResponseStarted(details => {
    if (active || finished) return;
    const url = address(details.url);
    const downloadRequest = details.resourceType === 'xhr' && url &&
      source.browserResponsePaths?.find(rule => rule.host === url.hostname && rule.path.test(url.pathname));
    if (details.resourceType !== 'mainFrame' && !downloadRequest) return;
    responded = true;
    if (details.statusCode === 204 && downloadRequest?.redirectHeader) {
      const location = Object.entries(details.responseHeaders || {})
        .find(([name]) => name.toLowerCase() === downloadRequest.redirectHeader)?.[1]?.[0];
      const target = location && httpAddress(location, url, 8192);
      if (target && !pages.has(target.hostname) && !archiveAddress(target)) {
        stop(new MirrorNoArchiveError('The mirror returned an unrecognized file route.'));
      }
    } else if ([404, 410].includes(details.statusCode) && start.alternateRoute && archiveAddress(url)) {
      stop(new MirrorNoArchiveError('The file server could not find this archive.'));
    } else if ([404, 410].includes(details.statusCode)) {
      stop(new MirrorUnavailableError(details.statusCode));
    } else if (details.statusCode === 403 && Object.entries(details.responseHeaders || {}).some(([key, values]) =>
      key.toLowerCase() === 'cf-mitigated' && values.some(value => value.toLowerCase() === 'challenge'))) {
      stop(url.hostname + ' returned a browser verification page. Try another mirror or retry later.');
    } else if (transientStatuses.has(details.statusCode) || proxy && details.statusCode === 407) {
      stop(new MirrorConnectionError('The download route returned HTTP ' + details.statusCode + '.'));
    } else if ([401, 403, 429, 500].includes(details.statusCode)) stop('The download mirror returned HTTP ' + details.statusCode + '.');
  });

  session.webRequest.onBeforeRequest((request, callback) => {
    const url = address(request.url);
    const type = request.resourceType;
    const permitted = blobAddress(request.url) || url && ((type === 'mainFrame' || type === 'subFrame' || type === 'other' || type === 'xhr') && archiveAddress(url) ||
      (type === 'mainFrame' ? pages.has(url.hostname) :
        type === 'subFrame' ? frames.has(url.hostname) || pages.has(url.hostname) : resources.has(url.hostname)));
    if (permitted && type === 'mainFrame' && !active) responded = false;
    callback({ cancel: !permitted || ['mega.nz', 'mega.co.nz'].includes(url?.hostname) });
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
    if (probe) {
      event.preventDefault();
      queueMicrotask(() => finish());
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
    const checks = availability.filter(rule => rule.host === url.hostname &&
      (rule.exact ? url.pathname === rule.path : url.pathname.startsWith(rule.path)));
    const prompts = verification.filter(rule => rule.host === url.hostname && url.pathname === rule.path);
    const candidates = steps.map((step, index) => ({ ...step, index })).filter(step => step.route === route && !completedSteps.has(step.index) &&
      url.pathname.startsWith(step.path) && (!step.host || url.hostname === step.host))
      .map(step => ({ ...step, prepared: prepared.has(step.index) }));
    if (!candidates.length && !checks.length && !prompts.length) return waitStatus();
    inspecting = true;
    try {
      const result = await contents.mainFrame.executeJavaScript(`((candidates, checks, prompts, page, probe) => {
        if (location.href !== page) return {};
        const headings = [...document.querySelectorAll('h1,h2,h3,[role="alert"]')]
          .filter(heading => heading.getClientRects().length).map(heading => heading.textContent.trim());
        if (checks.some(rule => (!rule.title || new RegExp(rule.title, 'i').test(document.title.trim())) &&
            (!rule.heading || headings.some(value => new RegExp(rule.heading, 'i').test(value))))) return { unavailable: true };
        if (prompts.some(rule => document.querySelector(rule.selector)?.getClientRects().length &&
            !document.querySelector(rule.response)?.value)) return { waitingForVerification: true };
        let cooldown;
        for (const step of candidates) {
          if (step.documentReady && document.readyState !== 'complete') continue;
          const challenge = step.challenge && document.querySelector(step.challenge);
          if (step.interactive || challenge && !document.querySelector(step.response)?.value) return { verification: true };
          const buttons = [...document.querySelectorAll(step.button)].filter(button => !step.text ||
            button.textContent.trim() === step.text);
          const button = buttons.length === 1 && buttons[0];
          if (!button || button.disabled || button.getAttribute('aria-disabled') === 'true' ||
              step.visible && !button.getClientRects().length) {
            if (step.cooldown && document.querySelector(step.cooldown)?.getClientRects().length) {
              const label = step.countdown && document.querySelector(step.countdown)?.textContent.trim();
              const time = label && /^(?:(\\d{1,2}):)?(\\d{1,3})(?:\\s*s)?$/i.exec(label);
              cooldown = time ? 60 * Number(time[1] || 0) + Number(time[2]) : null;
            }
            continue;
          }
          if (probe && step.host === location.hostname && !step.follow) return { reachable: true };
          if (step.prepare && !button.getAttribute('href')) {
            if (!step.prepared && document.readyState === 'complete') {
              button.dispatchEvent(new PointerEvent(step.prepare, { bubbles: true }));
              return { prepared: step.index };
            }
            continue;
          }
          if (button.href && button.protocol === 'magnet:') return { handoff: button.href };
          if (step.follow) return { index: step.index, follow: button.href };
          button.click();
          return { index: step.index };
        }
        return { cooldown };
      })(${JSON.stringify(candidates)}, ${JSON.stringify(checks)}, ${JSON.stringify(prompts)}, ${JSON.stringify(url.href)}, ${Boolean(probe)})`);
      if (finished || active) return;
      if (result.unavailable) return stop(new MirrorUnavailableError());
      if (result.reachable) return finish();
      if (result.handoff && handoff(result.handoff)) return;
      if (result.waitingForVerification) {
        verificationSince ||= Date.now();
        if (Date.now() - verificationSince > 3000) stop(mirror + ' requires verification. Try another mirror.');
        return;
      }
      verificationSince = 0;
      if (Number.isInteger(result.prepared)) prepared.add(result.prepared);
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
        if (!probe && result.cooldown !== lastCooldown) {
          lastCooldown = result.cooldown;
          const until = result.cooldown === null ? connectLimit : Math.min(connectLimit, Date.now() + result.cooldown * 1000 + 8000);
          if (until > connectUntil) connectDeadline(until);
        }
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
