const { execFile, spawn } = require('node:child_process');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { GameStorage, gigabyte } = require('./storage.cjs');
const { inspectGame, selectSandbox, localWindowsPath, relativeTarget, hashExecutable, requireGameTarget } = require('../platform.cjs');

const defaultRunner = path.join(__dirname, '..', '..', '..', 'native', 'PineRunner.exe');
const exitSummary = message => /\bE007\b/.test(message) ?
  'The app timed out creating its WebView2 window (E007).' : message.split(/\r?\n/, 1)[0];

function stage(source, destination, runner = defaultRunner, signal) {
  return helper(runner, ['--stage', source, destination], 'STAGED', signal);
}

function helper(runner, args, expected, signal) {
  return new Promise((resolve, reject) => {
    execFile(runner, args, {
      windowsHide: true, timeout: 45 * 60 * 1000, maxBuffer: 128 * 1024, signal
    }, (error, stdout, stderr) => {
      if (error || stdout.trim() !== expected) {
        return reject(new Error(stderr.split(/\r?\n/).find(line => line && !line.startsWith('#<')) ||
          'Could not prepare the folder. Check PineLauncher’s access and available disk space.'));
      }
      resolve();
    });
  });
}

function run(binary, args, onExit, windowRequired = false, focusOwner = '') {
  const child = spawn(binary, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, PINELAUNCHER_FOCUS_OWNER: focusOwner } });
  let stdout = '';
  let stderr = '';
  let started;
  let completed;
  const start = new Promise((resolve, reject) => { started = { resolve, reject, ok: false }; });
  const done = new Promise(resolve => { completed = resolve; });
  child.stdout.on('data', data => {
    stdout = (stdout + data).slice(-4096);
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
    completed({ code, stderr, failure, storageBytes, captured: /^STORAGE_CAPTURED$/m.test(stdout) });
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
      active.push({ id, stopping: [...sessions].every(session => session.stopping) });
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

  async launch(game, verifyTarget, clipboardWrite = false, focusOwner = '', readOnlyInstall = false) {
    requireGameTarget(game.target);
    this.#active++;
    const activity = { preparing: new AbortController() };
    const signal = activity.preparing.signal;
    const sessions = this.#running.get(game.id) || new Set();
    sessions.add(activity);
    this.#running.set(game.id, sessions);
    this.onSessions?.(this.states());
    const finished = () => {
      sessions.delete(activity);
      if (!sessions.size) this.#running.delete(game.id);
      this.onSessions?.(this.states());
      this.#finished();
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
      if (readOnlyInstall && (adapter !== 'appcontainer' ||
          !game.installSession || path.relative(game.root, game.managedRoot || '') || !/\.exe$/i.test(game.target))) {
        throw new Error('Play without a copy is available for PineLauncher-managed Windows games.');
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
          throw new Error('Free disk space on the sandbox drive or choose Play without a copy under Game options.');
        }
      }
      directory = await fs.mkdtemp(path.join(this.sessions, 'play-'));
      signal.throwIfAborted();
      if (!readOnlyInstall) await stage(game.root, directory, this.runner, signal);
      const launchFile = readOnlyInstall ? game.target : path.join(directory, 'game', executable);
      selectSandbox(host, await inspectGame(launchFile));
      if ('local-' + await hashExecutable(launchFile) !== game.id) {
        throw new Error('The executable has changed. Import it again before playing.');
      }
      const args = adapter === 'dosbox' ? await this.dosArguments(directory, launchFile) : [directory, launchFile];
      if (readOnlyInstall) args.push(game.managedRoot);
      signal.throwIfAborted();
      activity.directory = directory;
      const mode = readOnlyInstall ? '--play-installed' : clipboardWrite ? '--play-storage-clipboard-write' : '--play-storage';
      const child = run(this.runner, [mode,
        String(lease.limit * gigabyte), lease.keep ? 'keep' : 'temporary',
        lease.snapshot || '-', ...args], (message, code) => {
        if (activity.stopping && code === 249) return;
        this.onExit?.({ id: game.id, message: exitSummary(message) });
      }, true, focusOwner);
      const cleanup = directory;
      const session = lease;
      handedOff = true;
      void child.done.then(async ({ captured, storageBytes }) => {
        try {
          if (captured) await this.storage.publish(session, path.join(cleanup, 'captured-storage'));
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

  async tool(directory, binary, args, signal) {
    await this.verifyHost();
    signal?.throwIfAborted();
    const child = run(this.runner, [directory, binary, ...args]);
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

