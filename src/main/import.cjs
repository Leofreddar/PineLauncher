const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { randomUUID } = require('node:crypto');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { inspectGame, relativeTarget, localWindowsPath, hashExecutable, requireGameTarget } = require('./platform.cjs');

const artworkLimit = 12 * 1024 * 1024;

function imageExtension(bytes) {
  if (bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) return 'png';
  if (bytes.length >= 3 && bytes.subarray(0, 3).equals(Buffer.from('ffd8ff', 'hex'))) return 'jpg';
  if (bytes.length >= 12 && bytes.toString('ascii', 0, 4) === 'RIFF' &&
      bytes.toString('ascii', 8, 12) === 'WEBP') return 'webp';
  throw new Error('Choose PNG, JPEG or WebP artwork.');
}

async function readArtwork(file) {
  const stat = await fs.lstat(file);
  if (!stat.isFile() || stat.size > artworkLimit) throw new Error('Choose an artwork file under 12 MB.');
  const handle = await fs.open(file, 'r');
  try {
    const buffer = Buffer.alloc(stat.size + 1);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    if (bytesRead !== stat.size) throw new Error('The artwork changed. Select it again.');
    return buffer.subarray(0, bytesRead);
  } finally {
    await handle.close();
  }
}

async function validateSelection(target, root) {
  requireGameTarget(target);
  if (process.platform === 'win32') {
    localWindowsPath(target);
    localWindowsPath(root);
  }
  relativeTarget(root, target);
  const detected = await inspectGame(target);
  if (!['windows', 'dos'].includes(detected.platform) || !['x86', 'x64'].includes(detected.architecture)) {
    throw new Error('Choose a Windows x86/x64 executable or a DOS input.');
  }
  return detected;
}

async function diskUsage(root) {
  const pending = [root];
  let bytes = 0;
  while (pending.length) {
    const directory = pending.pop();
    for await (const entry of await fs.opendir(directory)) {
      const file = path.join(directory, entry.name);
      if (entry.isDirectory()) pending.push(file);
      if (entry.isFile()) bytes += (await fs.lstat(file)).size;
    }
  }
  return bytes;
}

async function machineRequirements(bytes) {
  const details = ['OS: Windows ' + os.release() + ' (' + os.arch() + ')',
    'Processor: ' + (os.cpus()[0]?.model || os.arch()),
    'Memory: ' + (os.totalmem() / 1024 ** 3).toFixed(1) + ' GiB'];
  if (process.platform === 'win32' && process.env.SystemRoot) {
    const shell = path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const output = await promisify(execFile)(shell, ['-NoProfile', '-NonInteractive', '-Command',
      'Get-CimInstance Win32_VideoController | Select-Object -ExpandProperty Name'], { windowsHide: true, timeout: 4000 })
      .then(result => result.stdout.trim().split(/\r?\n/).join(', ')).catch(() => '');
    if (output) details.push('Graphics: ' + output);
  }
  details.push('Storage: ' + (bytes / 1024 ** 3).toFixed(2) + ' GiB (' + bytes.toLocaleString('en-US') + ' bytes)');
  return details.join('\n');
}

class ImportGame {
  constructor(dialog, library) {
    this.dialog = dialog;
    this.library = library;
    this.selection = null;
    this.requirePrepared = async () => {};
    this.sourceForFile = () => null;
    this.installDisc = async () => null;
  }

  async chooseTarget(window, defaultPath) {
    const result = await this.dialog.showOpenDialog(window, {
      title: 'Choose a game executable or image', properties: ['openFile', 'dontAddToRecent'],
      defaultPath,
      filters: [{ name: 'Windows and DOS games', extensions: ['exe', 'com', 'bat', 'iso', 'cue'] }]
    });
    if (result.canceled) return null;
    return this.setTarget(result.filePaths[0]);
  }

  async setTarget(value) {
    if (typeof value !== 'string') throw new Error('Enter the full path to a game executable or image.');
    const target = value.trim().replace(/^"([^"]+)"$/, '$1');
    if (!path.isAbsolute(target)) throw new Error('Enter the full path to a game executable or image.');
    await this.requirePrepared(target);
    const root = path.dirname(target);
    const disc = path.extname(target).toLowerCase() === '.iso';
    const detected = disc ? null : await validateSelection(target, root);
    if (disc) {
      localWindowsPath(target);
      if (!(await fs.lstat(target).catch(() => null))?.isFile()) throw new Error('Choose a local ISO file.');
    }
    const singleFile = detected?.platform === 'windows';
    this.selection = { target, root, art: null, disc, singleFile };
    return {
      target, root, architecture: detected?.architecture, disc, singleFile,
      title: path.basename(target, path.extname(target)).replace(/[_-]+/g, ' ')
    };
  }

  async chooseFolder(window) {
    const selection = this.selection;
    if (!selection) throw new Error('Choose the executable first.');
    if (selection.disc) throw new Error('Choose an install location under Downloads.');
    const result = await this.dialog.showOpenDialog(window, {
      title: 'Include the game folder', defaultPath: selection.root,
      properties: ['openDirectory', 'dontAddToRecent']
    });
    if (result.canceled || this.selection !== selection) return null;
    const [root] = result.filePaths;
    await validateSelection(selection.target, root);
    selection.root = root;
    selection.singleFile = false;
    return root;
  }

  async chooseArtwork(window) {
    const selection = this.selection;
    if (!selection) throw new Error('Choose the executable first.');
    const result = await this.dialog.showOpenDialog(window, {
      title: 'Choose game artwork', properties: ['openFile', 'dontAddToRecent'],
      filters: [{ name: 'Game artwork', extensions: ['png', 'jpg', 'jpeg', 'webp'] }]
    });
    if (result.canceled || this.selection !== selection) return null;
    const [file] = result.filePaths;
    const bytes = await readArtwork(file);
    const extension = imageExtension(bytes);
    selection.art = { bytes, extension };
    return { name: path.basename(file), preview: 'data:image/' + (extension === 'jpg' ? 'jpeg' : extension) +
      ';base64,' + bytes.toString('base64') };
  }

  async commit(value) {
    const selection = this.selection;
    if (!selection) throw new Error('Choose an executable.');
    const title = typeof value === 'string' ? value.trim() : '';
    if (!title || title.length > 100) throw new Error('Enter a game title of up to 100 characters.');
    this.selection = null;
    let art = '';
    try {
      await this.requirePrepared(selection.target);
      if (selection.art) {
        art = randomUUID() + '.' + selection.art.extension;
        await fs.writeFile(path.join(this.library.artwork, art), selection.art.bytes, { flag: 'wx' });
      }
      if (selection.disc) {
        const installed = await this.installDisc(selection.target, title, art);
        if (installed) return installed;
      }
      const detected = await validateSelection(selection.target, selection.root);
      const digest = await hashExecutable(selection.target);
      const storageBytes = selection.singleFile ? (await fs.stat(selection.target)).size : await diskUsage(selection.root);
      const source = this.sourceForFile(selection.target);
      const { id, obsoleteArtwork } = await this.library.import({
        id: 'local-' + digest, title, art, target: selection.target,
        root: selection.root, architecture: detected.architecture, storageBytes, singleFile: selection.singleFile,
        ...(source ? { catalogId: source.id, catalogPage: source.page, provider: source.provider } : {}),
        requirements: await machineRequirements(storageBytes)
      });
      if (obsoleteArtwork) {
        await fs.rm(path.join(this.library.artwork, obsoleteArtwork), { force: true }).catch(() => {});
      }
      return id;
    } catch (error) {
      if (art) await fs.rm(path.join(this.library.artwork, art), { force: true }).catch(() => {});
      this.selection ??= selection;
      throw error;
    }
  }

  async relocate(window, game) {
    const result = await this.dialog.showOpenDialog(window, {
      title: 'Choose the game’s new installation folder', defaultPath: game.root,
      properties: ['openDirectory', 'dontAddToRecent']
    });
    if (result.canceled) return false;
    const [root] = result.filePaths;
    const target = path.join(root, relativeTarget(game.root, game.target));
    await validateSelection(target, root);
    await this.requirePrepared(target);
    if ('local-' + await hashExecutable(target) !== game.id) {
      throw new Error('This executable differs from the original. Import the new version as a separate entry.');
    }
    await this.library.relocate(game.id, game.target, target, root);
    return true;
  }
}

module.exports = { ImportGame, imageExtension, readArtwork, diskUsage };

