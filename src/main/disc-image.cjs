const fs = require('node:fs/promises');
const path = require('node:path');
const { inspectTarget } = require('./platform.cjs');

async function containsWindowsProgram(directory, depth = 0) {
  for await (const entry of await fs.opendir(directory)) {
    const file = path.join(directory, entry.name);
    if (entry.isFile() && /\.exe$/i.test(entry.name) && (await inspectTarget(file).catch(() => null))?.platform === 'windows') return true;
    if (entry.isDirectory() && depth < 2 && await containsWindowsProgram(file, depth + 1)) return true;
  }
  return false;
}

async function expandWindowsDisc(output, sandbox, session, archiver, signal, report) {
  const entries = await fs.readdir(output, { withFileTypes: true });
  const folders = entries.filter(entry => entry.isDirectory());
  const findIso = items => items.filter(entry => entry.isFile() && /\.iso$/i.test(entry.name));
  let base = output;
  let images = findIso(entries);
  if (!images.length && folders.length === 1) {
    base = path.join(output, folders[0].name);
    images = findIso(await fs.readdir(base, { withFileTypes: true }));
  }
  if (images.length !== 1) return null;
  const file = path.join(base, images[0].name);
  const content = await unpackWindowsDisc(file, base, sandbox, session, archiver, signal, report);
  if (content) await fs.rm(file);
  return content;
}

async function unpackWindowsDisc(file, output, sandbox, session, archiver, signal, report = () => {}) {
  signal?.throwIfAborted();
  const stats = await fs.stat(file, { bigint: true });
  const space = await fs.statfs(output, { bigint: true });
  if (space.bavail * space.bsize < stats.size) throw new Error('Free enough disk space to extract the disc image.');
  const content = await fs.mkdtemp(path.join(output, 'disc-files-'));
  let usable = false;
  try {
    report();
    try {
      await sandbox.tool(session, archiver, ['x', '-y', '-o' + content, '--', file], signal);
    } catch (error) {
      signal?.throwIfAborted();
      if (/cannot open.*archive|not an archive/i.test(error.message)) return null;
      throw error;
    }
    await sandbox.verifyFolder(content);
    usable = await containsWindowsProgram(content);
    return usable ? content : null;
  } finally {
    if (!usable) await fs.rm(content, { recursive: true, force: true });
  }
}

module.exports = { expandWindowsDisc, unpackWindowsDisc };
