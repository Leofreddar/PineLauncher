const fs = require('node:fs/promises');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { localWindowsPath, relativeTarget, inspectGame, selectSandbox, requireGameTarget, hashExecutable } = require('./platform.cjs');
const { diskUsage } = require('./import.cjs');

const supportFolder = /^(?:_?commonredist|_?redist(?:ributables)?|prerequisites|support|installers?|directx|vcredist|crashreportclient|engine)$/i;
const supportFile = /^(?:setup|install|unins(?:tall)?|uninstaller|applydreamm|unitycrashhandler|crashreport|crashpad|crashsender|vcredist|dxsetup|dxwebsetup|dotnet|easyanticheat|battleye|oalinst|ueprereq|steamcrash|update[r]?|patcher|configtool)(?:$|[._ -]|\d)/i;
const targetExtension = /\.(?:exe|com|cue|iso)$/i;
const normalize = value => String(value).normalize('NFKD').toLowerCase().replace(/[^a-z0-9]/g, '');
const removeFile = file => fs.rm(file, { force: true }).catch(() => {});

function inside(parent, child) {
  const relative = path.relative(parent, child);
  return !relative || (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep));
}

class InstallLocation {
  constructor(file, recommended, sandbox, protectedRoots) {
    this.file = file;
    this.recommended = recommended;
    this.sandbox = sandbox;
    this.protectedRoots = protectedRoots.filter(Boolean);
    this.folder = '';
  }

  async load() {
    const saved = await fs.readFile(this.file, 'utf8').then(JSON.parse).catch(() => null);
    if (typeof saved?.folder === 'string') {
      try { this.folder = localWindowsPath(saved.folder); } catch { /* Ask again if an old setting is invalid. */ }
    }
  }

  status() { return { folder: this.folder, recommended: this.recommended }; }

  async check(folder) {
    localWindowsPath(folder);
    if (this.protectedRoots.some(root => inside(folder, root) || inside(root, folder))) {
      throw new Error('Choose a dedicated games folder outside Windows, PineLauncher’s app files, and its temporary storage.');
    }
    // Validate the existing ancestor before creating a new folder beneath it.
    let ancestor = folder;
    while (!(await fs.lstat(ancestor).catch(error => {
      if (error.code === 'ENOENT') return null;
      throw error;
    }))) ancestor = path.dirname(ancestor);
    await this.sandbox.verifyFolder(ancestor);
    await fs.mkdir(folder, { recursive: true });
    await this.sandbox.verifyFolder(folder);
    const probe = path.join(folder, '.pine-write-' + randomUUID());
    try { await fs.writeFile(probe, '', { flag: 'wx' }); }
    catch { throw new Error('PineLauncher cannot write to this folder. Choose a folder your Windows account can use.'); }
    finally { await removeFile(probe); }
    return folder;
  }

  async set(folder) {
    await this.check(folder);
    const temporary = this.file + '.' + randomUUID() + '.tmp';
    try {
      await fs.writeFile(temporary, JSON.stringify({ folder }), { flag: 'wx' });
      await fs.rename(temporary, this.file);
      this.folder = folder;
      return this.status();
    } finally { await removeFile(temporary); }
  }

  require() {
    if (!this.folder) throw new Error('Choose where PineLauncher should install games first.');
    return this.check(this.folder);
  }
}

async function findTargets(root, title, host) {
  const titleKey = normalize(title.replace(/\s+\(.*$/, ''));
  const targets = [];
  const pending = [{ folder: root, depth: 0 }];
  let count = 0;
  while (pending.length) {
    const { folder, depth } = pending.pop();
    for await (const entry of await fs.opendir(folder)) {
      if (++count > 200000) throw new Error('The extracted folder contains too many files.');
      const location = path.join(folder, entry.name);
      if (entry.isDirectory() && depth < 10 && !supportFolder.test(entry.name)) pending.push({ folder: location, depth: depth + 1 });
      if (!entry.isFile() || !targetExtension.test(entry.name) || supportFile.test(path.parse(entry.name).name)) continue;
      try {
        requireGameTarget(location);
        const detected = await inspectGame(location);
        selectSandbox(host, detected);
        const name = path.parse(entry.name).name;
        const unity = detected.platform === 'windows' &&
          (await fs.lstat(path.join(folder, name + '_Data')).catch(() => null))?.isDirectory();
        const score = (unity ? 16 : 0) + (titleKey && normalize(name) === titleKey ? 8 : 0) +
          (/-win(?:64|32)-shipping$/i.test(name) ? 4 : 0);
        targets.push({ relative: relativeTarget(root, location), score, architecture: detected.architecture });
      } catch { /* Ignore unsupported executables, other platform binaries and auxiliary files. */ }
    }
  }
  return targets.sort((a, b) => b.score - a.score || a.relative.localeCompare(b.relative));
}

class Installer {
  constructor(location, sandbox, library) {
    this.location = location;
    this.sandbox = sandbox;
    this.library = library;
  }

  async targets(root, title) {
    await this.sandbox.verifyFolder(root);
    return findTargets(root, title, await this.sandbox.verifyHost());
  }

  rememberPending(game, message) {
    return this.library.setSaved({ ...game, installIssue: message }, true);
  }

  canUninstall(game) {
    if (!game.installSession || !/ - [a-f0-9]{8}$/i.test(path.basename(game.root))) return false;
    if (game.managedRoot) return path.relative(game.managedRoot, game.root) === '';
    return Boolean(this.location.folder) && !path.relative(this.location.folder, path.dirname(game.root));
  }

  async uninstall(game, recycle) {
    if (!this.canUninstall(game)) throw new Error('This game’s install folder is outside PineLauncher’s managed installs.');
    localWindowsPath(game.root);
    relativeTarget(game.root, game.target);
    await this.sandbox.verifyFolder(game.root);
    await recycle(game.root);
    await this.library.remove(game.id, game.root);
  }

  async installedId(session) {
    const game = this.library.findInstall(session);
    if (!game || !(await fs.lstat(game.target).catch(() => null))?.isFile()) return null;
    await this.sandbox.verifyFolder(game.root);
    return game.id;
  }

  async install(game, root, candidate) {
    const existing = await this.installedId(game.session);
    if (existing) return existing;
    const destination = await this.location.require();
    if (inside(root, destination) || inside(destination, root)) throw new Error('Choose an install location separate from the downloads folder.');
    const name = game.title.replace(/[^\p{L}\p{N} _-]/gu, '').trim().slice(0, 40) || 'Game';
    const token = randomUUID();
    const final = path.join(destination, name + ' - ' + token.slice(0, 8));
    const temporary = path.join(destination, '.install-' + token);
    let published = false;
    try {
      const digest = await hashExecutable(path.join(root, candidate.relative));
      await this.sandbox.publish(root, temporary);
      if (await hashExecutable(path.join(temporary, candidate.relative)) !== digest) {
        throw new Error('The launch file changed during installation. Retry installation.');
      }
      const storageBytes = await diskUsage(temporary);
      await fs.rename(temporary, final);
      published = true;
      const id = await this.library.install({
        id: 'local-' + digest, title: game.title, target: path.join(final, candidate.relative), root: final,
        architecture: candidate.architecture, storageBytes, provider: game.provider, catalogId: game.page ? game.id : '',
        ...(game.art ? { art: game.art } : {}),
        catalogCover: game.cover || game.screenshots?.[0], catalogIcon: game.icon,
        catalogPage: game.page, installSession: game.session, managedRoot: final, release: game.release || '',
        requirements: 'Storage: ' + (storageBytes / 1024 ** 3).toFixed(2) + ' GiB'
      });
      return id;
    } catch (error) {
      if (published) await fs.rm(final, { recursive: true, force: true }).catch(() => {});
      throw error;
    } finally {
      await fs.rm(temporary, { recursive: true, force: true }).catch(() => {});
    }
  }
}

module.exports = { InstallLocation, Installer, findTargets };
