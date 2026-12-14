const { execFile, spawn } = require('node:child_process');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { GameStorage, gigabyte } = require('./storage.cjs');
const { inspectGame, selectSandbox, localWindowsPath, relativeTarget, hashExecutable, requireGameTarget } = require('../platform.cjs');

const defaultRunner = path.join(__dirname, '..', '..', '..', 'native', 'PineRunner.exe');
function exitSummary(message) {
  if (/\bE007\b/.test(message)) return 'The app timed out creating its WebView2 window (E007).';
  return message.split(/\r?\n/, 1)[0];
}

function stage(source, destination, runner = defaultRunner, signal, onBytes, singleFile = false) {
  return helper(runner, [singleFile ? '--stage-file' : '--stage', source, destination], 'STAGED', signal, onBytes);
}

function helper(runner, args, expected, signal, onBytes) {
  return new Promise((resolve, reject) => {
    const child = execFile(runner, args, {
      windowsHide: true, timeout: 45 * 60 * 1000, maxBuffer: 512 * 1024, signal
    }, (error, stdout, stderr) => {
      if (error || stdout.trim().split(/\r?\n/).at(-1) !== expected) {
        return reject(new Error(stderr.split(/\r?\n/).find(line => line && !line.startsWith('#<')) ||
          'Could not prepare the folder. Check PineLauncher’s access and available disk space.'));
      }
      resolve();
    });
    if (onBytes) {
      let tail = '';
      child.stdout.setEncoding('utf8').on('data', data => {
        const lines = (tail + data).split(/\r?\n/);
        tail = lines.pop().slice(-80);
        const bytes = Number(/^COPIED_BYTES (\d+)$/.exec(lines.at(-1))?.[1]);
        if (Number.isSafeInteger(bytes)) onBytes(bytes);
      });
    }
  });
}

function run(binary, args, onExit, windowRequired = false, focusOwner = '', onPreferencesUnavailable, onPercent) {
  const child = spawn(binary, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, PINELAUNCHER_FOCUS_OWNER: focusOwner, PINELAUNCHER_ARCHIVE_PROGRESS: onPercent ? '1' : '' } });
  let stdout = '';
  let stderr = '';
  let started;
  let completed;
  let preferencesReported = false;
  let lastPercent = -1;
  const start = new Promise((resolve, reject) => { started = { resolve, reject, ok: false }; });
  const done = new Promise(resolve => { completed = resolve; });
  child.stdout.on('data', data => {
    stdout = (stdout + data).slice(-4096);
    if (onPercent) {
      const percent = Number([...stdout.matchAll(/^PROGRESS (\d{1,3})\r?\n/gm)].at(-1)?.[1]);
      if (percent > lastPercent && percent <= 100) onPercent(lastPercent = percent);
    }
    const preferenceNotice = /^PREFERENCES_(?:UNAVAILABLE|MIGRATABLE ([^\r\n]+))\r?\n/m.exec(stdout);
    if (!preferencesReported && preferenceNotice) {
      preferencesReported = true;
      onPreferencesUnavailable?.(preferenceNotice[1]);
    }
    const ready = windowRequired ? /^VISIBLE \d+/m : /^STARTED \d+/m;
    if (!started.ok && ready.test(stdout)) {
      started.ok = true;
      started.resolve();
    }
  });
  child.stderr.on('data', data => { stderr = (stderr + data).slice(-8192); });
  child.once('error', error => {
    started.reject(new Error('Could not start the PineLauncher AppContainer helper: ' + error.message));
  });
  child.once('close', (code, signal) => {
    const failure = code !== 0 || !started.ok;
    const message = stderr.trim() || 'The sandboxed program exited (code ' + (signal || code) + ').';
    if (!started.ok) started.reject(new Error(message.trim()));
    if (started.ok && failure) onExit?.(message.trim(), code);
    const storageBytes = code === 247 ? Number(/^STORAGE_LIMIT (\d+)$/m.exec(stdout)?.[1]) : 0;
    const forcedSave = code === 249 && /^STORAGE_STOP_CAPTURED\r?$/m.test(stdout);
    completed({ code, stderr, failure, storageBytes, forcedSave, captured: forcedSave || /^STORAGE_CAPTURED\r?$/m.test(stdout) });
  });
  return { start, done, stop: () => child.kill() };
}

class WindowsSandbox {
  #active = 0;
  #running = new Map();
  constructor(directory, runner, onExit, dosbox) {
    this.sessions = directory && path.join(directory, 'appcontainer-sessions');
    this.runner = runner || defaultRunner;
    this.onExit = onExit;
    this.dosbox = dosbox;
    this.storage = new GameStorage(directory, folder => this.verifyFolder(folder));
  }

  get busy() { return this.#active > 0; }

  gameBusy(id) { return Boolean(this.#running.get(id)?.size); }

  states() {
    const active = [];
    for (const [id, sessions] of this.#running) {
      active.push({ id, stopping: [...sessions].every(session => session.stopping), ready: [...sessions].some(session => session.ready),
        percent: Math.max(...[...sessions].map(session => session.percent || 0)) });
    }
    return active;
  }

  async stop(id) {
    const sessions = [...(this.#running.get(id) || [])].filter(session => !session.stopping);
    await Promise.all(sessions.map(async session => {
      session.stopping = true;
      if (!session.directory) {
        session.preparing.abort();
        return;
      }
      await fs.writeFile(path.join(session.directory, 'stop-requested'), '', { flag: 'wx' }).catch(error => {
        if (!['ENOENT', 'EEXIST'].includes(error.code)) { session.stopping = false; throw error; }
      });
    }));
    this.onSessions?.(this.states());
    return sessions.length > 0;
  }

  async stopAndWait(id) {
    const sessions = [...(this.#running.get(id) || [])];
    await this.stop(id);
    await Promise.all(sessions.map(session => session.finished));
    return sessions.length > 0;
  }

  #finished() {
    if (--this.#active === 0) this.onIdle?.();
  }

  async verifyHost() {
    const host = { platform: process.platform, architecture: process.arch, build: Number(os.release().split('.')[2]) };
    selectSandbox(host, { platform: 'windows', architecture: 'x64' });
    if (!this.sessions) throw new Error('PineLauncher could not find a local folder for sandbox play.');
    localWindowsPath(this.sessions);
    if (!(await fs.lstat(this.runner).catch(() => null))?.isFile()) {
      throw new Error('The AppContainer helper is missing. Re-extract the full PineLauncher Windows build.');
    }
    return host;
  }

  verifyFolder(folder) { return helper(this.runner, ['--check-folder', folder], 'VERIFIED'); }
  publish(source, destination) { return helper(this.runner, ['--publish', source, destination], 'COPIED'); }

  async migratePreferences(game, identity) {
    requireGameTarget(game.target);
    if ('local-' + await hashExecutable(game.target) !== game.id) {
      throw new Error('The executable has changed. Import it again before moving preferences.');
    }
    const folder = await this.storage.folder(game);
    await helper(this.runner, ['--migrate-preferences', game.target, identity, path.join(folder, 'unity-migrated.bin')], 'MIGRATED');
  }

  async launch(game, verifyTarget, clipboardWrite = false, focusOwner = '', readOnlyInstall = false) {
    requireGameTarget(game.target);
    this.#active++;
    let complete;
    const activity = { preparing: new AbortController(), finished: new Promise(resolve => { complete = resolve; }) };
    const signal = activity.preparing.signal;
    const sessions = this.#running.get(game.id) || new Set();
    sessions.add(activity);
    this.#running.set(game.id, sessions);
    this.onSessions?.(this.states());
    const setPercent = percent => {
      if (percent <= (activity.percent || 0)) return;
      activity.percent = percent;
      this.onSessions?.(this.states());
    };
    const finished = () => {
      sessions.delete(activity);
      if (!sessions.size) this.#running.delete(game.id);
      this.onSessions?.(this.states());
      this.#finished();
      complete();
    };
    let directory;
    let lease;
    let handedOff = false;
    try {
      await verifyTarget?.();
      signal.throwIfAborted();
      const host = await this.verifyHost();
      localWindowsPath(game.target);
      localWindowsPath(game.root);
      const executable = relativeTarget(game.root, game.target);
      const adapter = selectSandbox(host, await inspectGame(game.target));
      const standalone = game.singleFile && adapter === 'appcontainer' && !readOnlyInstall;
      setPercent(12);
      if (readOnlyInstall && (adapter !== 'appcontainer' ||
          !game.installSession || path.relative(game.root, game.managedRoot || '') || !/\.exe$/i.test(game.target))) {
        throw new Error('The read-only launch target is outside a managed Windows installation.');
      }
      signal.throwIfAborted();
      lease = await this.storage.checkout(game);
      if (!lease.keep) this.onExit?.({ id: game.id, notice: true,
        message: 'Another session is saving this game. Changes from this extra session will be temporary.' });

      await fs.mkdir(this.sessions, { recursive: true });
      if ((await fs.realpath(this.sessions)).toLowerCase() !== this.sessions.toLowerCase()) {
        throw new Error('The staging directory uses a filesystem link.');
      }
      if (!readOnlyInstall && game.managedRoot && Number.isSafeInteger(game.storageBytes) && game.storageBytes > 0) {
        const disk = await fs.statfs(this.sessions, { bigint: true });
        if (disk.bavail * disk.bsize < BigInt(game.storageBytes) + 2n * 1024n ** 3n) {
          throw new Error('Free space on the sandbox drive for the isolated game copy.');
        }
      }
      directory = await fs.mkdtemp(path.join(this.sessions, 'play-'));
      signal.throwIfAborted();
      setPercent(20);
      if (!readOnlyInstall) await stage(standalone ? game.target : game.root, directory, this.runner, signal, bytes => {
        if (game.storageBytes > 0) setPercent(20 + Math.min(60, Math.floor(60 * bytes / game.storageBytes)));
      }, standalone);
      setPercent(82);
      const launchFile = readOnlyInstall ? game.target : path.join(directory, 'game', standalone ? path.basename(game.target) : executable);
      selectSandbox(host, await inspectGame(launchFile));
      if ('local-' + await hashExecutable(launchFile) !== game.id) {
        throw new Error('The executable has changed. Import it again before playing.');
      }
      const seed = path.join(lease.folder, 'unity-migrated.bin');
      const optionalFile = file => fs.lstat(file).catch(error => {
        if (error.code !== 'ENOENT') throw error;
        return null;
      });
      const seeded = await optionalFile(seed);
      if (seeded?.isFile() && seeded.size <= 2 * 1024 * 1024) {
        const saved = lease.snapshot && await optionalFile(path.join(lease.snapshot, 'unity-preferences.bin'));
        if (!saved || seeded.mtimeMs > saved.mtimeMs)
          await fs.copyFile(seed, path.join(directory, 'unity-migrated.bin'));
      }
      const args = adapter === 'dosbox' ? await this.dosArguments(directory, launchFile) : [directory, launchFile];
      if (readOnlyInstall) args.push(game.managedRoot);
      signal.throwIfAborted();
      activity.directory = directory;
      setPercent(94);
      const mode = readOnlyInstall ? '--play-installed' : clipboardWrite ? '--play-storage-clipboard-write' : '--play-storage';
      const child = run(this.runner, [mode,
        String(lease.limit * gigabyte), lease.keep ? 'keep' : 'temporary',
        lease.snapshot || '-', ...args], (message, code) => {
        if (activity.stopping && code === 249) return;
        this.onExit?.({ id: game.id, message: exitSummary(message) });
      }, true, focusOwner, identity => this.onExit?.({ id: game.id, notice: true, preferencesMigration: identity,
        message: 'Windows already has preferences for this game. The sandbox kept them separate.' }));
      const cleanup = directory;
      const session = lease;
      handedOff = true;
      void child.done.then(async ({ captured, storageBytes, forcedSave }) => {
        try {
          if (captured) await this.storage.publish(session, path.join(cleanup, 'captured-storage'), forcedSave);
        } catch (error) {
          this.onExit?.({ id: game.id, message: 'Game storage could not be saved. The previous save was kept. ' + error.message });
        } finally {
          await this.storage.release(session);
          await fs.rm(cleanup, { recursive: true, force: true }).catch(() => {});
          if (storageBytes) this.onStorageLimit?.(game, storageBytes, session.limit);
          finished();
        }
      });
      await child.start;
      activity.ready = true;
      setPercent(100);
      return true;
    } catch (error) {
      if (activity.stopping) return false;
      if (handedOff) throw new Error(exitSummary(error.message));
      throw error;
    } finally {
      if (!handedOff) {
        if (directory) await fs.rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => {});
        if (lease) await this.storage.release(lease);
        finished();
      }
    }
  }

  async tool(directory, binary, args, signal, onPercent) {
    await this.verifyHost();
    signal?.throwIfAborted();
    const child = run(this.runner, [directory, binary, ...(onPercent ? ['-bsp1', '-bso0'] : []), ...args],
      undefined, false, '', undefined, onPercent);
    signal?.addEventListener('abort', child.stop, { once: true });
    try {
      await child.start;
      const result = await child.done;
      signal?.throwIfAborted();
      if (result.failure) throw new Error('Tool exit ' + result.code + '. ' + result.stderr.trim());
      return result;
    } finally {
      signal?.removeEventListener('abort', child.stop);
      if (signal?.aborted) await child.done;
    }
  }

  async dosArguments(directory, target) {
    if (!this.dosbox || !(await fs.lstat(path.join(this.dosbox, 'dosbox.exe')).catch(() => null))?.isFile()) {
      throw new Error('The DOSBox Staging tools are missing. Re-extract the full Windows download.');
    }
    const tools = path.join(directory, 'tools');
    await fs.cp(this.dosbox, tools, { recursive: true, errorOnExist: true });
    const disc = /\.(iso|cue)$/i.test(target);
    const basename = path.basename(target);
    if (!disc && !/^[a-z0-9][a-z0-9_-]{0,7}\.(?:com|bat)$/i.test(basename)) {
      throw new Error('DOS launch files need an 8.3 name, for example GAME.COM.');
    }
    const dosStorage = path.join(directory, 'scratch', 'DOS');
    if (disc) await fs.mkdir(dosStorage, { recursive: true });
    const commands = disc ? ['mount c "' + dosStorage + '"', 'imgmount d "' + target + '" -t cdrom', 'config -securemode', 'd:'] :
      ['mount c "' + path.dirname(target) + '"', 'config -securemode', 'c:',
        (/\.bat$/i.test(basename) ? 'call ' : '') + basename, 'exit'];
    const config = path.join(tools, 'pine.conf');
    await fs.writeFile(config, '[autoexec]\r\n' + commands.join('\r\n') + '\r\n');
    return [directory, path.join(tools, 'dosbox.exe'), '--noprimaryconf', '--nolocalconf', '--conf', config];
  }
}

module.exports = { WindowsSandbox, stage, run };

