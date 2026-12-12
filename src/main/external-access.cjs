const fs = require('node:fs/promises');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const { localWindowsPath, relativeTarget } = require('./platform.cjs');

const textTypes = ['txt', 'log', 'ini', 'cfg', 'json', 'md', 'csv', 'xml'];

class ExternalAccess {
  #pending;

  constructor(shell, dialog, verifyFolder) {
    this.shell = shell;
    this.dialog = dialog;
    this.verifyFolder = verifyFolder;
  }

  async #validateText(root, file) {
    localWindowsPath(file);
    relativeTarget(root, file);
    await this.verifyFolder(path.dirname(file));
    const info = await fs.lstat(file);
    if (!info.isFile() || info.size > 8 * 1024 * 1024 ||
        !textTypes.includes(path.extname(file).slice(1).toLowerCase()) ||
        path.relative(file, await fs.realpath(file))) {
      throw new Error('Choose a regular text file under 8 MB from this game’s folder.');
    }
  }

  async request(window, game, root, kind) {
    if (!['explorer', 'notepad'].includes(kind)) throw new Error('This Windows app is unavailable.');
    await this.verifyFolder(root);
    let target = root;
    if (kind === 'notepad') {
      const selected = await this.dialog.showOpenDialog(window, {
        title: 'Choose a text file from ' + game.title, defaultPath: root,
        properties: ['openFile', 'dontAddToRecent'], filters: [{ name: 'Text files', extensions: textTypes }]
      });
      if (selected.canceled) return null;
      [target] = selected.filePaths;
      await this.#validateText(root, target);
    }
    const current = { token: randomUUID(), root, target, kind, expires: Date.now() + 120000 };
    this.#pending = current;
    return { token: current.token, game: game.title, target, kind };
  }

  async decide(token, allow) {
    const current = this.#pending;
    if (!current || current.token !== token || typeof allow !== 'boolean') return false;
    this.#pending = undefined;
    if (!allow || Date.now() > current.expires) return false;
    if (current.kind === 'explorer') {
      await this.verifyFolder(current.target);
      const error = await this.shell.openPath(current.target);
      if (error) throw new Error(error);
      return true;
    }
    await this.#validateText(current.root, current.target);
    const editor = path.join(process.env.SystemRoot, 'System32', 'notepad.exe');
    await new Promise((resolve, reject) => {
      const child = spawn(editor, [current.target], { detached: true, stdio: 'ignore' });
      child.once('error', reject);
      child.once('spawn', () => { child.unref(); resolve(); });
    });
    return true;
  }
}

module.exports = { ExternalAccess };
