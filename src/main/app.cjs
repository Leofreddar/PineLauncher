const { app, BrowserWindow, Menu, Tray, protocol, ipcMain, dialog, clipboard, shell, nativeImage, nativeTheme, powerMonitor, powerSaveBlocker, session } = require('electron');
const fs = require('node:fs/promises');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { Library, artworkId, categoryIcons, localId } = require('./library.cjs');
const { ImportGame, readArtwork, imageExtension } = require('./import.cjs');
const { Catalog, artworkUrl, artworkVariants, artworkRedirect, productPage, onlineId, configureSources, sourceFor } = require('./catalog.cjs');
const { loadSources } = require('./sources/index.cjs');
const { DownloadQueue } = require('./download.cjs');
const { DownloadManager } = require('./download-manager.cjs');
const { InstallLocation, Installer } = require('./installation.cjs');
const { downloadInBrowser } = require('./download-browser.cjs');
const steam = require('./steam-catalog.cjs');
const { scheme, linkFor, sharedGame, catalogLink } = require('./share.cjs');
const { inspectTarget, launcherTarget, requireGameTarget, hashExecutable } = require('./platform.cjs');
const { WindowsSandbox } = require('./sandbox/windows.cjs');
const { ExternalAccess } = require('./external-access.cjs');
const { Settings } = require('./settings.cjs');
const { Updates, scheduled } = require('./updates.cjs');
const { LauncherUpdates } = require('./launcher-updates.cjs');
const { DownloadNetwork } = require('./download-network.cjs');
const { showShortcutProgress, partition: shortcutPartition } = require('./shortcut-progress.cjs');

const appURL = 'pine-ui://app/index.html';
const ui = path.join(__dirname, '..', 'ui');
const mime = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png',
  '.jpg': 'image/jpeg', '.webp': 'image/webp'
};
const csp = "default-src 'none'; script-src 'self'; style-src 'self'; " +
  "img-src 'self' data:; font-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'";
let window;
let tray;
let quitting = false;
let downloadManager;
let gameSandbox;
let playGame;
let resumeTransfers;
const launcherUpdates = new LauncherUpdates(app.getVersion());
let pendingLink = fromArguments(process.argv);
let pendingShortcut = shortcutGame(process.argv);
let pendingWindow = !pendingShortcut;
let library;
const updateWindowTheme = () => window?.setTitleBarOverlay({ color: nativeTheme.shouldUseDarkColors ? '#141414' : '#f8f8f8',
  symbolColor: nativeTheme.shouldUseDarkColors ? '#b8b8b8' : '#444444', height: 63 });
const catalog = new Catalog();
const iconCache = new Map();
const shortcuts = new Map();

app.setName('PineLauncher');
app.enableSandbox();
protocol.registerSchemesAsPrivileged([{ scheme: 'pine-ui', privileges: { standard: true, secure: true } }]);

function fromArguments(argv) {
  for (const argument of argv) {
    const identity = argument.startsWith('--open-game=') ? argument.slice('--open-game='.length) : '';
    if (localId.test(identity) || onlineId.test(identity) || steam.steamId.test(identity)) return identity;
    const shared = sharedGame(argument);
    if (shared) return shared;
  }
  return null;
}
function shortcutGame(argv) {
  return argv.map(argument => /^--play-library=((?:local|web)-[a-f0-9]{64})$/.exec(argument)?.[1]).find(Boolean);
}
function launchEntry(id) {
  return library.find(id) || (onlineId.test(id) && library.snapshot().local.find(entry => entry.catalogId === id));
}
function quitWhenIdle() {
  if (!window && !shortcuts.size && !gameSandbox?.busy) app.quit();
}
function showMainWindow() {
  if (!window) { createWindow(); return; }
  if (window.isMinimized()) window.restore();
  window.show();
  window.focus();
}
function showTray() {
  if (tray) return;
  const image = nativeImage.createFromPath(path.join(ui, 'art', 'pine.png')).resize({ width: 16, height: 16 });
  tray = new Tray(image);
  tray.setToolTip('PineLauncher');
  tray.on('click', showMainWindow);
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: 'Open PineLauncher', click: showMainWindow },
    { label: 'Quit PineLauncher', click: () => app.quit() }
  ]));
}
async function playShortcut(id) {
  const game = launchEntry(id);
  const key = game?.id || id;
  const existing = shortcuts.get(key);
  if (existing) {
    if (!existing.progress.window.isDestroyed()) existing.progress.window.focus();
    return;
  }
  if (game && gameSandbox.gameBusy(key)) return;
  const progress = showShortcutProgress(game?.title || 'PineLauncher', path.join(ui, 'art', 'pine.png'));
  const attempt = { progress, starting: true };
  shortcuts.set(key, attempt);
  progress.window.once('closed', () => {
    if (!attempt.starting) shortcuts.delete(key);
    quitWhenIdle();
  });
  try {
    if (!game) throw new Error('This game is no longer in your Library.');
    await playGame(id, '', false, progress.window);
    progress.close();
  } catch (error) {
    progress.fail(error.message.slice(0, 330));
  } finally {
    attempt.starting = false;
    if (progress.window.isDestroyed()) shortcuts.delete(key);
    quitWhenIdle();
  }
}

function receive(id) {
  if (!id) return;
  if (window && !window.webContents.isLoadingMainFrame()) {
    window.webContents.send('pine:shared', id);
  } else {
    pendingLink = id;
  }
}

function registerLinks() {
  const args = process.defaultApp ? [path.resolve(process.argv[1])] : [];
  return app.setAsDefaultProtocolClient(scheme, process.execPath, args);
}

async function serveArtwork(value) {
  const sources = artworkVariants(value);
  const steamArtwork = !sources.length && steam.artworkUrl(value);
  if (steamArtwork) sources.push(steamArtwork);
  for (const src of sources) {
    try {
      const options = { signal: AbortSignal.timeout(9000), redirect: 'manual' };
      let address = src;
      let response;
      const visited = new Set();
      for (let hop = 0; hop < 4 && address && !visited.has(address); hop++) {
        visited.add(address);
        response = await catalogFetch(address, options);
        if (![301, 302, 303, 307, 308].includes(response.status)) break;
        const next = artworkRedirect(address, response.headers.get('location'));
        await response.body?.cancel();
        response = undefined;
        address = next;
      }
      if (!response) continue;
      const kind = response.headers.get('content-type')?.split(';')[0];
      const limit = 5 * 1024 * 1024;
      if (!response.ok || !/^image\/(?:jpeg|png|webp|avif)$/.test(kind) ||
          Number(response.headers.get('content-length')) > limit || !response.body) {
        await response.body?.cancel();
        continue;
      }
      const reader = response.body.getReader();
      const chunks = [];
      let total = 0;
      for (;;) {
        const { done, value: chunk } = await reader.read();
        if (done) break;
        total += chunk.byteLength;
        if (total > limit) {
          await reader.cancel();
          break;
        }
        chunks.push(chunk);
      }
      if (total > limit) continue;
      return new Response(Buffer.concat(chunks, total), { headers: {
        'Content-Type': kind, 'Cache-Control': 'private, max-age=3600', 'X-Content-Type-Options': 'nosniff'
      } });
    } catch { /* Try the provider’s thumbnail if the original is unavailable. */ }
  }
  return new Response(null, { status: 404 });
}

function catalogFetch(address, options) {
  return session.fromPartition('pine-catalog').fetch(address, options);
}

async function serve(request) {
  const url = new URL(request.url);
  if (request.method !== 'GET' || url.host !== 'app' || url.hash) return new Response(null, { status: 404 });
  if (url.pathname === '/store-art') return serveArtwork(url.searchParams.get('src'));
  if (url.pathname === '/lookup-art') {
    const id = url.searchParams.get('id');
    const game = onlineId.test(id || '') ? catalog.find(id) : null;
    const source = game?.coverLookup ? sourceFor(game.page) : null;
    const address = game?.cover || await source?.coverFor?.(game.title);
    return address ? serveArtwork(address) : new Response(null, { status: 404 });
  }
  if (url.search) return new Response(null, { status: 404 });
  let file;
  if (url.pathname.startsWith('/cover/')) {
    const name = url.pathname.slice(7);
    if (!artworkId.test(name)) return new Response(null, { status: 404 });
    file = path.join(library.artwork, name);
  } else if (/^\/(?:index\.html|app\.js|shortcut\.(?:html|js)|styles\.css|icons\.js|fontawesome\.js|art\/pine\.(?:svg|png))$/.test(url.pathname)) {
    file = path.join(ui, url.pathname.slice(1));
  } else {
    return new Response(null, { status: 404 });
  }
  try {
    return new Response(await fs.readFile(file), {
      headers: { 'Content-Type': mime[path.extname(file)], 'Content-Security-Policy': csp, 'X-Content-Type-Options': 'nosniff' }
    });
  } catch {
    return new Response(null, { status: 404 });
  }
}

function createWindow() {
  window = new BrowserWindow({
    title: 'PineLauncher', width: 1440, height: 1000, minWidth: 850, minHeight: 610,
    backgroundColor: '#111111', show: false,
    titleBarStyle: 'hidden', titleBarOverlay: { color: '#141414', symbolColor: '#b8b8b8', height: 63 },
    icon: path.join(ui, 'art', 'pine.png'),
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'), sandbox: true, nodeIntegration: false,
      contextIsolation: true, webSecurity: true, spellcheck: false, devTools: !app.isPackaged, disableDialogs: true
    }
  });
  const contents = window.webContents;
  window.on('close', event => {
    if (quitting || !downloadManager?.hasBackgroundWork) return;
    showTray();
    event.preventDefault();
    window.hide();
  });
  window.on('app-command', (_event, command) => {
    if (['browser-backward', 'browser-forward'].includes(command)) {
      contents.send('pine:navigate', command.endsWith('backward') ? -1 : 1);
    }
  });
  contents.setWindowOpenHandler(() => ({ action: 'deny' }));
  contents.on('will-navigate', event => event.preventDefault());
  contents.on('will-attach-webview', event => event.preventDefault());
  contents.session.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
  contents.session.setPermissionCheckHandler(() => false);
  contents.session.webRequest.onBeforeRequest((request, callback) => {
    callback({ cancel: !request.url.startsWith('pine-ui://app/') && !request.url.startsWith('data:image/') });
  });
  window.once('ready-to-show', () => {
    updateWindowTheme(); window.show(); resumeTransfers?.();
    if (app.isPackaged) void launcherUpdates.background().then(offer => {
      if (offer && !contents.isDestroyed()) contents.send('pine:launcher-update', offer.version);
    });
  });
  window.on('closed', () => { window = undefined; });
  void window.loadURL(appURL);
}

function bind(channel, handler) {
  ipcMain.handle('pine:' + channel, async (event, ...args) => {
    const frame = event.senderFrame;
    if (event.sender !== window?.webContents || !frame || frame.parent || frame.url !== appURL) {
      return { error: 'This action is only available in PineLauncher.' };
    }
    try {
      return { value: await handler(...args) };
    } catch (error) {
      return { error: (error.message || 'PineLauncher could not finish this action.').slice(0, 330) };
    }
  });
}

async function localEntry(game) {
  const info = await fs.lstat(game.target).catch(() => null);
  const installed = info?.isFile() || false;
  let icon = '';
  if (installed) {
    const key = game.target + '|' + info.mtimeMs;
    if (!iconCache.has(key)) {
      iconCache.set(key, (async () => {
        const target = await inspectTarget(game.target, true);
        if (!target.embeddedIcon) return '';
        return (await app.getFileIcon(game.target, { size: 'large' })).toDataURL();
      })().catch(() => ''));
      if (iconCache.size > 200) iconCache.delete(iconCache.keys().next().value);
    }
    icon = await iconCache.get(key);
  }
  return { ...game, icon, cover: game.art ? 'cover/' + game.art : '', catalogCover: artworkUrl(game.catalogCover),
    catalogIcon: artworkUrl(game.catalogIcon),
    launchBlocked: launcherTarget(game.target),
    screenshots: game.screenshots.map(file => 'cover/' + file), installed, origin: 'local' };
}

async function data(installer, manager) {
  const { local, detached, saved, categories, order } = library.snapshot();
  const installed = await Promise.all(local.map(async game => ({ ...await localEntry(game), uninstallable: installer.canUninstall(game) })));
  const intact = (await Promise.all(detached.map(async game =>
    (await fs.lstat(game.target).catch(() => null))?.isFile() ? game.catalogId : null))).filter(Boolean);
  const cached = await manager.reusable(new Set([...intact, ...local.map(game => game.catalogId)]));
  const restorable = [...intact, ...cached];
  const incoming = pendingLink;
  pendingLink = null;
  return { local: installed, restorable, saved: saved.map(game => {
    const legacy = steam.steamId.test(game.id);
    return { ...game, uninstallable: manager.canUninstall(game.id), cover: legacy ? steam.artworkUrl(game.cover) : artworkUrl(game.cover),
      origin: legacy ? 'steam' : 'web', provider: legacy ? 'Steam' : sourceFor(game.page)?.displayName };
  }), categories, order, categoryIcons, sections: catalog.collections(), providers: catalog.hosts(), incoming };
}

async function handlers(preferences, network) {
  const importer = new ImportGame(dialog, library);
  const localData = process.env.LOCALAPPDATA;
  const runner = app.isPackaged ? path.join(process.resourcesPath, 'PineRunner.exe') : undefined;
  const dosbox = app.isPackaged ? path.join(process.resourcesPath, 'dosbox') :
    path.join(__dirname, '..', '..', 'native', 'dosbox');
  const sandbox = new WindowsSandbox(localData && path.join(localData, 'PineLauncher'), runner, message => {
    window?.webContents.send('pine:play-exit', message);
  }, dosbox);
  const external = new ExternalAccess(shell, dialog, folder => sandbox.verifyFolder(folder));
  gameSandbox = sandbox;
  sandbox.onIdle = quitWhenIdle;
  sandbox.onSessions = states => {
    window?.webContents.send('pine:game-sessions', states);
    for (const { id, percent } of states) shortcuts.get(id)?.progress.report(percent);
  };
  const maintenance = new Set();
  const archiver = app.isPackaged ? path.join(process.resourcesPath, 'seven-zip', '7z.exe') :
    path.join(process.env.ProgramFiles || 'C:\\Program Files', '7-Zip', '7z.exe');
  const aria = app.isPackaged ? path.join(process.resourcesPath, 'aria2', 'aria2c.exe') :
    path.join(__dirname, '..', '..', 'native', 'aria2', 'aria2c.exe');
  const downloads = new DownloadQueue(path.join(localData || app.getPath('userData'), 'PineLauncher', 'downloads'),
    archiver, sandbox, undefined, input => downloadInBrowser({ ...input, aria, network }));
  const installLocation = new InstallLocation(path.join(app.getPath('userData'), 'install-location.json'),
    path.join(localData || app.getPath('userData'), 'PineLauncher', 'Games'), sandbox,
    [downloads.directory, sandbox.sessions, sandbox.storage.directory, sandbox.storage.legacy, app.getPath('userData'), process.env.SystemRoot,
      process.env.ProgramFiles, process.env['ProgramFiles(x86)'], app.isPackaged && path.dirname(process.execPath)]);
  await installLocation.load();
  const installer = new Installer(installLocation, sandbox, library);
  let wakeLock;
  const updateWakeLock = () => {
    if (preferences.value.keepAwake && manager.working && wakeLock === undefined) {
      wakeLock = powerSaveBlocker.start('prevent-app-suspension');
    } else if ((!preferences.value.keepAwake || !manager.working) && wakeLock !== undefined) {
      powerSaveBlocker.stop(wakeLock);
      wakeLock = undefined;
    }
  };
  const manager = new DownloadManager(path.join(app.getPath('userData'), 'downloads.json'), downloads,
    records => { updateWakeLock(); window?.webContents.send('pine:downloads', records); }, installer);
  downloadManager = manager;
  await manager.load();
  resumeTransfers = () => {
    if (!installLocation.folder) return;
    manager.restore((game, providerId) => {
      try {
        const source = sourceFor(productPage(game));
        return source?.id === providerId ? source : null;
      } catch { return null; }
    });
  };
  let resumeTimer;
  powerMonitor.on('suspend', () => {
    clearTimeout(resumeTimer);
    manager.setSleeping(true);
  });
  powerMonitor.on('resume', () => {
    clearTimeout(resumeTimer);
    resumeTimer = setTimeout(() => manager.setSleeping(false), 2000);
  });
  app.on('before-quit', event => {
    if (quitting) return;
    quitting = true;
    event.preventDefault();
    manager.setSleeping(true);
    void manager.flush().finally(() => app.quit());
  });
  if (installLocation.folder) void manager.finishPrevious().catch(error => console.error(error.message));
  importer.requirePrepared = file => downloads.requirePrepared(file);
  importer.sourceForFile = file => manager.sourceForFile(file);
  importer.installDisc = async (file, title, art) => {
    await installLocation.require();
    const disc = await downloads.readDisc(file);
    if (!disc) return null;
    try {
      const game = { session: disc.session, title, art };
      await downloads.prepare(game, disc.output, async () => true);
      const targets = await installer.targets(disc.output, title);
      if (!targets.length) throw new Error('Setup did not leave a playable executable in the extracted disc folder.');
      let candidate = targets[0];
      if (targets.length > 1 && targets[0].score - targets[1].score < 4) {
        const selection = await dialog.showOpenDialog(window, { title: 'Choose the game’s launch file',
          defaultPath: disc.output, properties: ['openFile', 'dontAddToRecent'], filters: [{ name: 'Executables', extensions: ['exe'] }] });
        candidate = selection.canceled ? null : targets.find(target => !path.relative(selection.filePaths[0], path.join(disc.output, target.relative)));
        if (!candidate) throw new Error('Choose a game executable from the extracted disc files.');
      }
      return await installer.install(game, disc.output, candidate);
    } finally { await downloads.discard(disc.session).catch(error => console.error(error.message)); }
  };
  nativeTheme.themeSource = preferences.value.theme;
  nativeTheme.on('updated', updateWindowTheme);
  const updates = new Updates({ games: () => library.snapshot().local, provider: sourceFor, manager,
    canUpdate: game => Boolean(installLocation.folder) && library.find(game.id)?.target === game.target &&
      !sandbox.gameBusy(game.id) && !maintenance.has(game.id) });
  const updateCheck = () => {
    if (window && scheduled(preferences.value, new Date())) void updates.check().catch(error => console.error(error.message));
  };
  setTimeout(updateCheck, 30000).unref();
  setInterval(updateCheck, 15 * 60 * 1000).unref();
  bind('settings', () => preferences.value);
  bind('save-settings', async options => {
    const value = await preferences.save(options);
    nativeTheme.themeSource = value.theme;
    updateWindowTheme();
    updateWakeLock();
    updateCheck();
    return value;
  });
  bind('check-updates', () => updates.check(true));
  bind('check-launcher-update', async () => (await launcherUpdates.check())?.version || null);
  bind('open-launcher-update', version => shell.openExternal(launcherUpdates.url(version)));
  bind('library', () => data(installer, manager));
  bind('catalog', (id, offset, term, filters) => catalog.page(id, offset, typeof term === 'string' ? term.trim() : '', filters));
  const saved = id => library.snapshot().saved.find(item => item.id === id);
  const installedListing = id => {
    const installed = library.snapshot().local.find(item => item.catalogId === id && item.catalogPage) || library.detached(id);
    return installed && { id, title: installed.title, page: installed.catalogPage, cover: installed.catalogCover,
      provider: installed.provider, origin: 'web' };
  };
  const listing = id => catalog.find(id) || steam.find(id) || saved(id) || manager.game(id) || installedListing(id);
  bind('detail', id => steam.steamId.test(id) ? steam.detail(id) :
    onlineId.test(id) ? catalog.detail(listing(id)) : null);
  bind('resolve-shared', link => {
    const shared = catalogLink(link);
    if (!shared) throw new Error('This PineLauncher link is invalid.');
    return catalog.shared(shared.providerId, shared.pathname);
  });
  bind('downloads', () => manager.snapshot());
  bind('download-move', (id, anchor, after) => manager.move(id, anchor, after));
  bind('download-requeue', id => manager.requeue(id));
  bind('download-start-now', id => manager.startNow(id));
  bind('download-cancel', id => manager.cancel(id));
  const clearDownload = async id => {
    const record = manager.record(id);
    const installed = record?.localId && library.find(record.localId);
    if (record?.phase === 'done' && installed && !installed.catalogPage && record.game.page) {
      await library.edit(installed.id, { catalogPage: record.game.page });
    }
    return manager.clear(id);
  };
  bind('download-clear', clearDownload);
  bind('download-clear-recent', async () => {
    for (const record of manager.snapshot().filter(item => item.canClear)) await clearDownload(record.game.id);
    return manager.snapshot();
  });
  bind('game-sessions', () => sandbox.states());
  bind('stop', id => sandbox.stop(id));
  bind('install-location', () => installLocation.status());
  bind('set-install-location', async choice => {
    let folder = installLocation.recommended;
    if (choice === 'choose') {
      const selected = await dialog.showOpenDialog(window, { title: 'Choose a dedicated games folder',
        defaultPath: installLocation.folder || folder, properties: ['openDirectory', 'createDirectory', 'dontAddToRecent'] });
      if (selected.canceled) return null;
      [folder] = selected.filePaths;
    } else if (choice !== 'recommended') throw new Error('Choose an install location.');
    const first = !installLocation.folder;
    const result = await installLocation.set(folder);
    if (first) {
      resumeTransfers();
      void manager.finishPrevious().catch(error => console.error(error.message));
    }
    return result;
  });
  bind('download', async (id, mirror = '', afterCurrent = false) => {
    await installLocation.require();
    const installed = library.find(id) || library.snapshot().local.find(game => game.catalogId === id);
    if (installed) {
      if (installed.catalogId && manager.record(installed.catalogId)?.update && await updates.check(true, installed.catalogId)) return manager.snapshot();
      throw new Error('No newer release is available to queue for this game.');
    }
    const entry = listing(id);
    const url = productPage(entry);
    const provider = sourceFor(url);
    if (!provider) throw new Error('The download source is disabled.');
    if (typeof mirror !== 'string' || (mirror && !/^[\w. -]{1,35}$/.test(mirror))) throw new Error('Choose a listed mirror.');
    if (library.detached(id) && (await fs.lstat(library.detached(id).target).catch(() => null))?.isFile()) {
      throw new Error('Add this game back to Library to use its existing installation.');
    }
    return manager.enqueue({ ...entry, mirror }, provider, afterCurrent === true);
  });
  bind('download-setup', async id => {
    await installLocation.require();
    await manager.setup(id);
    return true;
  });
  bind('download-install', async (id, choose) => {
    await installLocation.require();
    const record = manager.record(id);
    if (!record?.extracted) throw new Error('No extracted download is waiting for installation.');
    let target;
    if (choose === true) {
      const root = await downloads.requireExtracted(record.session);
      const result = await dialog.showOpenDialog(window, {
        title: 'Choose the downloaded game’s launch file', defaultPath: root, properties: ['openFile', 'dontAddToRecent'],
        filters: [{ name: 'Supported game launch files', extensions: ['exe', 'com', 'cue', 'iso'] }]
      });
      if (result.canceled) return false;
      [target] = result.filePaths;
    }
    return manager.install(id, target);
  });
  bind('download-open-files', async id => {
    const record = manager.record(id);
    if (!record?.extracted) throw new Error('The extracted folder is unavailable.');
    return shell.openPath(await downloads.requireExtracted(record.session));
  });
  bind('download-pause', (id, paused) => {
    if (typeof paused !== 'boolean') throw new Error('Invalid download action.');
    return manager.setPaused(id, paused);
  });
  bind('pick-executable', id => {
    const list = manager.snapshot();
    const ready = list.find(item => (!id || item.game.id === id) && item.phase === 'done');
    return importer.chooseTarget(window, ready ? downloads.outputFor(ready.session) : undefined);
  });
  bind('set-executable', value => importer.setTarget(value));
  bind('library-relocate', id => {
    const game = library.find(id);
    if (!game) throw new Error('This game is unavailable in your library.');
    return importer.relocate(window, game);
  });
  bind('pick-folder', () => importer.chooseFolder(window));
  bind('pick-artwork', () => importer.chooseArtwork(window));
  bind('import', title => importer.commit(title));
  bind('library-text', async (id, field, value) => {
    if (!['title', 'description', 'requirements'].includes(field) || typeof value !== 'string') throw new Error('Invalid game information.');
    const updated = await library.edit(id, { [field]: value.trim() });
    return updated[field];
  });
  bind('library-open', id => {
    const game = library.find(id);
    if (!game) throw new Error('The game is unavailable.');
    return external.request(window, game, game.root, 'explorer');
  });
  bind('library-notepad', id => {
    const game = library.find(id);
    if (!game) throw new Error('The game is unavailable.');
    return external.request(window, game, game.root, 'notepad');
  });
  bind('external-decision', (token, allowed) => external.decide(token, allowed));
  bind('library-remove', async id => {
    if (library.find(id)) await library.detach(id);
    else {
      const entry = saved(id);
      if (!entry) return false;
      await library.setSaved(entry, false);
    }
    return true;
  });
  bind('library-uninstall', async (id, confirmed) => {
    if (confirmed !== true) return false;
    const game = library.find(id) || library.detached(id);
    const pending = !game && manager.canUninstall(id) && manager.record(id);
    if (!pending && (!game || !installer.canUninstall(game))) throw new Error('Only PineLauncher-managed game files can be uninstalled.');
    const maintenanceId = game?.id || id;
    if (sandbox.gameBusy(maintenanceId) || maintenance.has(maintenanceId)) throw new Error('Stop this game before uninstalling.');
    if (game?.catalogId && manager.hasActive(game.catalogId)) throw new Error('Cancel this game’s download before uninstalling.');
    if (pending) {
      if (manager.record(id) !== pending) throw new Error('The download changed. Reopen the game.');
      await manager.uninstall(id, pathname => shell.trashItem(pathname), key => library.setSaved(pending.game, false));
      return true;
    }
    if (sandbox.gameBusy(game.id) || maintenance.has(maintenanceId) || manager.hasActive(game.catalogId) ||
        (library.find(id) || library.detached(id)) !== game) throw new Error('The game changed. Reopen its page and try again.');
    maintenance.add(maintenanceId);
    try {
      await installer.uninstall(game, pathname => shell.trashItem(pathname));
      if (game.catalogId) await manager.forgetInstall(game.catalogId, game.installSession, pathname => shell.trashItem(pathname)).catch(error => console.error(error.message));
    }
    finally { maintenance.delete(maintenanceId); }
    return true;
  });
  bind('desktop-shortcut', async (id = '') => {
    if (!app.isPackaged) throw new Error('Create desktop shortcuts from the Windows build.');
    const game = id && (library.find(id) || saved(id));
    if (id && !game) throw new Error('Add this game to your Library first.');
    let label = game ? (game.title.replace(/[\x00-\x1f<>:"/\\|?*]/g, ' ').trim().slice(0, 80).replace(/[. ]+$/, '') || 'Game') : 'PineLauncher';
    if (/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(label)) label = '_' + label;
    const args = game ? (game.target ? '--play-library=' + (game.catalogId || game.id) : '--open-game=' + game.id) : '';
    let filename = path.join(app.getPath('desktop'), label + '.lnk');
    if (await fs.lstat(filename).catch(() => null)) {
      let existing;
      try { existing = shell.readShortcutLink(filename); } catch { /* Leave an existing shortcut alone. */ }
      if (existing?.target?.toLowerCase() !== process.execPath.toLowerCase() || (existing?.args || '') !== args) {
        filename = path.join(app.getPath('desktop'), label + ' - ' + randomUUID().slice(0, 8) + '.lnk');
      }
    }
    let icon = process.execPath;
    if (game?.target && (await inspectTarget(game.target).catch(() => null))?.platform === 'windows') icon = game.target;
    if (game?.art && artworkId.test(game.art)) {
      const art = nativeImage.createFromPath(path.join(library.artwork, game.art));
      if (!art.isEmpty()) {
        const png = art.resize({ width: 128, height: 128, quality: 'best' }).toPNG();
        const header = Buffer.from([0, 0, 1, 0, 1, 0, 128, 128, 0, 0, 1, 0, 32, 0, 0, 0, 0, 0, 22, 0, 0, 0]);
        header.writeUInt32LE(png.length, 14);
        icon = path.join(library.artwork, path.parse(game.art).name + '.ico');
        await fs.writeFile(icon, Buffer.concat([header, png]));
      }
    }
    if (!shell.writeShortcutLink(filename, 'create', { target: process.execPath, args, cwd: path.dirname(process.execPath),
      icon, iconIndex: 0, description: game?.target ? 'Play ' + game.title + ' in isolation' : 'Open PineLauncher' })) {
      throw new Error('Windows could not create the desktop shortcut.');
    }
    return true;
  });
  bind('library-images', async (id, type) => {
    const game = library.find(id);
    if (!game || !['icon', 'screenshots'].includes(type)) throw new Error('The game is unavailable.');
    const result = await dialog.showOpenDialog(window, { title: type === 'icon' ? 'Set game icon' : 'Add screenshots',
      properties: type === 'icon' ? ['openFile'] : ['openFile', 'multiSelections'],
      filters: [{ name: 'Images', extensions: ['png', 'jpg', 'jpeg', 'webp'] }] });
    if (result.canceled) return false;
    const added = [];
    for (const pathname of result.filePaths.slice(0, type === 'icon' ? 1 : Math.max(0, 16 - game.screenshots.length))) {
      const bytes = await readArtwork(pathname);
      const name = randomUUID() + '.' + imageExtension(bytes);
      await fs.writeFile(path.join(library.artwork, name), bytes, { flag: 'wx' });
      added.push(name);
    }
    if (type === 'icon' && added.length) await library.edit(id, { art: added[0] });
    else if (added.length) await library.edit(id, { screenshots: [...game.screenshots, ...added] });
    return true;
  });
  bind('library-category', (action, id, label, icon) => library.category(action, id, label, icon));
  bind('library-move', (id, category, before) => library.move(id, category, before));
  bind('save', async (id, value) => {
    if (!(onlineId.test(id) || steam.steamId.test(id)) || typeof value !== 'boolean') throw new Error('This entry cannot be saved.');
    const game = listing(id);
    if (!game) throw new Error('This game is unavailable.');
    const previous = value && library.detached(id);
    if (previous && (await fs.lstat(previous.target).catch(() => null))?.isFile()) {
      await sandbox.verifyFolder(previous.root);
      await downloads.requirePrepared(previous.target);
      if ('local-' + await hashExecutable(previous.target) !== previous.id) throw new Error('The installed executable changed. Import it again.');
      return library.restore(id, previous.target);
    }
    if (value) {
      const restored = await manager.reuse(id);
      if (restored) return restored;
    }
    await library.setSaved(game, value);
  });
  async function storageStatus(game, used = 0) {
    const [limit, backup] = await Promise.all([sandbox.storage.limit(game), sandbox.storage.recovery(game)]);
    return { id: game.id, title: game.title, limit, used, hasRecovery: Boolean(backup) };
  }
  sandbox.onStorageLimit = (game, used, limit) => {
    if (!window) return;
    void storageStatus(game, used).then(status => {
      if (status.limit === limit) window?.webContents.send('pine:storage-limit', status);
    }).catch(error => {
      window?.webContents.send('pine:play-exit', { id: game.id, message: error.message });
    });
  };
  bind('game-storage', async id => {
    const game = library.find(id);
    if (!game) throw new Error('This game is unavailable.');
    return storageStatus(game);
  });
  bind('game-storage-expand', async (id, current, choice) => {
    const game = library.find(id);
    if (!game || !Number.isSafeInteger(current) || current < 1 || !['increase', 'unlimited'].includes(choice)) {
      throw new Error('This game’s storage choice is unavailable.');
    }
    return sandbox.storage.expand(game, current, choice === 'unlimited');
  });
  bind('open-game-storage', async (id, recovery) => {
    const game = library.find(id);
    if (!game) throw new Error('This game is unavailable.');
    const folder = recovery === true ? await sandbox.storage.recovery(game) : await sandbox.storage.latest(game);
    if (!folder) throw new Error('This game has no recovery copy.');
    return external.request(window, game, folder, 'explorer');
  });
  bind('migrate-preferences', async (id, identity) => {
    const game = library.find(id);
    if (!game || typeof identity !== 'string' || identity.length > 200) throw new Error('The settings location is unavailable.');
    if (maintenance.has(id)) return false;
    maintenance.add(id);
    try {
      await sandbox.stopAndWait(id);
      if (library.find(id)?.target !== game.target) throw new Error('The game’s launch target changed.');
      await sandbox.migratePreferences(game, identity);
    }
    finally { maintenance.delete(id); }
    return true;
  });
  playGame = async (id, permission = '', confirmed = false, focusWindow = window) => {
    const game = launchEntry(id);
    if (!game) throw new Error('Import a local executable before choosing Play.');
    if (!['', 'clipboard-write'].includes(permission)) throw new Error('This sandbox permission is unavailable.');
    if (maintenance.has(game.id)) throw new Error('PineLauncher is finishing a change to this game.');
    requireGameTarget(game.target);
    if (sandbox.gameBusy(game.id)) return false;
    if (permission) {
      if (!window || confirmed !== true || sandbox.gameBusy(game.id) || library.find(game.id)?.target !== game.target) return false;
    }
    const handle = focusWindow && !focusWindow.isDestroyed() ? focusWindow.getNativeWindowHandle() : undefined;
    const focusOwner = handle?.length === 8 ? handle.readBigUInt64LE().toString() : '';
    return sandbox.launch(game, () => downloads.requirePrepared(game.target), permission === 'clipboard-write',
      focusOwner);
  };
  bind('play', (id, permission, confirmed) => playGame(id, permission, confirmed));
  function shareLink(id) {
    const game = library.find(id);
    const key = game?.catalogId && game.catalogPage ? game.catalogId : id;
    return linkFor(key, onlineId.test(key) ? listing(key) : undefined);
  }
  bind('share', id => {
    const online = onlineId.test(id) || steam.steamId.test(id);
    if (!online && !library.find(id)) throw new Error('This game is unavailable.');
    if (!steam.steamId.test(id) && !registerLinks()) throw new Error('Windows could not register the PineLauncher link handler.');
    const link = shareLink(id);
    clipboard.writeText(link);
    return link;
  });
  bind('open-link', value => {
    const link = sharedGame(typeof value === 'string' ? value.trim() : '');
    if (!link) throw new Error('Paste a valid PineLauncher link.');
    return link;
  });
  bind('open-store', async id => {
    if (steam.steamId.test(id)) return shell.openExternal(steam.productPage(id));
    const entry = listing(id);
    const page = productPage(entry);
    const provider = sourceFor(page);
    const source = provider?.externalPage ? provider.externalPage(entry) ||
      provider.externalPage(await catalog.detail(entry)) : page;
    if (!source) throw new Error('The exact game page is unavailable.');
    return shell.openExternal(source);
  });
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', (_event, args) => {
    const id = shortcutGame(args);
    if (id) {
      if (playGame) void playShortcut(id);
      else pendingShortcut = id;
      return;
    }
    pendingWindow = true;
    if (playGame) showMainWindow();
    receive(fromArguments(args));
  });
  app.on('window-all-closed', quitWhenIdle);
  app.whenReady().then(async () => {
    Menu.setApplicationMenu(null);
    library = new Library(app.getPath('userData'));
    await library.load();
    const preferences = new Settings(path.join(app.getPath('userData'), 'settings.json'));
    await preferences.load();
    const network = new DownloadNetwork(() => preferences.value.downloadProxies);
    configureSources(await loadSources(app.isPackaged ? path.dirname(process.execPath) : null, network.fetch, catalogFetch));
    protocol.handle('pine-ui', serve);
    session.fromPartition(shortcutPartition).protocol.handle('pine-ui', serve);
    await handlers(preferences, network);
    if (app.isPackaged) registerLinks();
    if (!pendingShortcut || pendingWindow) { if (!window) createWindow(); }
    if (pendingShortcut) void playShortcut(pendingShortcut);
  }).catch(async error => {
    console.error('PineLauncher could not open:', error.message);
    try {
      if (!window) window = new BrowserWindow({ width: 640, height: 320, title: 'PineLauncher', backgroundColor: '#141414',
        webPreferences: { sandbox: true, nodeIntegration: false, contextIsolation: true, disableDialogs: true } });
      const message = error.message.slice(0, 600).replace(/[&<>]/g, character => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[character]);
      const html = '<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" ' +
        'content="default-src \'none\'; style-src \'unsafe-inline\'"><title>PineLauncher</title>' +
        '<style>body{background:#141414;color:#fafafa;font:16px system-ui;margin:32px}h1{font-size:24px}p{overflow-wrap:anywhere}</style>' +
        '<h1>PineLauncher could not open</h1><p>' + message + '</p>';
      await window.loadURL('data:text/html;base64,' + Buffer.from(html).toString('base64'));
      window.show();
    } catch { app.quit(); }
  });
}

