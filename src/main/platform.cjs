const fs = require('node:fs/promises');
const { createReadStream } = require('node:fs');
const { createHash } = require('node:crypto');
const path = require('node:path');
const formats = require('../../formats.json');

const MACHINE = new Map([[0x014c, 'x86'], [0x8664, 'x64'], [0xaa64, 'arm64']]);

function readWindowsHeader(coff, optional, fileSize, offset) {
  if (coff.length !== 24 || coff.readUInt32LE(0) !== 0x4550) {
    throw new Error('The selected file has an invalid Windows executable header.');
  }

  const architecture = MACHINE.get(coff.readUInt16LE(4));
  const optionalSize = coff.readUInt16LE(20);
  const flags = coff.readUInt16LE(22);
  const magic = optional.length === 70 ? optional.readUInt16LE(0) : 0;
  if (!architecture || !(flags & 2) || flags & 0x2000 ||
      optionalSize < 70 || offset + 24 + optionalSize > fileSize ||
      magic !== (architecture === 'x86' ? 0x10b : 0x20b)) {
    throw new Error('Choose a native Windows game executable. Libraries and drivers are unsupported.');
  }
  const subsystem = optional.readUInt16LE(68);
  if (subsystem !== 2 && subsystem !== 3) {
    throw new Error('Choose a Windows desktop or console executable.');
  }
  return { platform: 'windows', architecture, format: 'pe' };
}

async function inspectTarget(file, includeIcon = false) {
  const stat = await fs.lstat(file).catch(() => null);
  if (!stat?.isFile()) throw new Error('The executable is missing or is a link. Select the original game file.');
  const handle = await fs.open(file, 'r');
  try {
    async function read(length, position) {
      const buffer = Buffer.alloc(length);
      const { bytesRead } = await handle.read(buffer, 0, length, position);
      return buffer.subarray(0, bytesRead);
    }
    const header = await read(64, 0);
    if (header.length >= 4) {
      const magic = header.readUInt32BE(0);
      if (magic === 0x7f454c46) return { platform: 'linux', format: 'elf' };
      if ([0xcafebabe, 0xcafebabf, 0xfeedface, 0xfeedfacf, 0xcefaedfe, 0xcffaedfe].includes(magic)) {
        return { platform: 'macos', format: 'mach-o' };
      }
    }
    if (header.length !== 64 || header.readUInt16LE(0) !== 0x5a4d ||
        path.extname(file).toLowerCase() !== '.exe') {
      throw new Error('Choose the native game executable (.exe). Shortcuts, URLs and scripts are unsupported.');
    }
    const offset = header.readUInt32LE(0x3c);
    if (offset < 64 || offset > stat.size - 94) {
      throw new Error('The selected file has an invalid Windows executable header.');
    }
    const coff = await read(24, offset);
    const target = readWindowsHeader(coff, await read(70, offset + 24), stat.size, offset);
    if (includeIcon) target.embeddedIcon = await hasEmbeddedIcon(coff, offset + 24, target.architecture === 'x86', read);
    return target;
  } finally {
    await handle.close();
  }
}

async function hasEmbeddedIcon(coff, optionalOffset, x86, read) {
  const optionalSize = coff.readUInt16LE(20);
  const sections = coff.readUInt16LE(6);
  const entry = x86 ? 112 : 128;
  if (!sections || sections > 96 || optionalSize < entry + 8) return false;
  const directory = await read(4, optionalOffset + entry - 20);
  if (directory.length < 4 || directory.readUInt32LE(0) < 3) return false;
  const resource = await read(8, optionalOffset + entry);
  if (resource.length !== 8 || resource.readUInt32LE(4) < 16) return false;
  const rva = resource.readUInt32LE(0);
  if (!rva) return false;
  const headers = await read(sections * 40, optionalOffset + optionalSize);
  for (let i = 0; i + 40 <= headers.length; i += 40) {
    const delta = rva - headers.readUInt32LE(i + 12);
    const room = headers.readUInt32LE(i + 16) - delta;
    if (delta < 0 || room < 16) continue;
    const position = headers.readUInt32LE(i + 20) + delta;
    const root = await read(16, position);
    if (root.length !== 16) return false;
    const named = root.readUInt16LE(12);
    const count = root.readUInt16LE(14);
    if (!count || count > 256 || 16 + (named + count) * 8 > Math.min(room, resource.readUInt32LE(4))) return false;
    const entries = await read(count * 8, position + 16 + named * 8);
    for (let j = 0; j + 8 <= entries.length; j += 8) {
      if (entries.readUInt32LE(j) === 14 && (entries.readUInt32LE(j + 4) >>> 31)) return true;
    }
    return false;
  }
  return false;
}

async function inspectGame(file) {
  const extension = path.extname(file).toLowerCase().slice(1);
  if (formats[extension] === 'appcontainer') return inspectTarget(file);
  if (formats[extension] === 'paired-cue') throw new Error('Choose the matching .cue file for a BIN/CUE disc.');
  if (formats[extension] !== 'dosbox') throw new Error('Unsupported game format. Choose an EXE, DOS COM/BAT, ISO or CUE.');
  const info = await fs.lstat(file).catch(() => null);
  if (!info?.isFile() || !info.size) throw new Error('The game image is missing or is a link.');
  if (extension === 'com' && info.size > 65280) throw new Error('The file is larger than a DOS COM program.');
  if (extension === 'iso') {
    const handle = await fs.open(file, 'r');
    try {
      const descriptors = Buffer.alloc(32 * 2048);
      const { bytesRead } = await handle.read(descriptors, 0, descriptors.length, 16 * 2048);
      let iso9660 = false;
      for (let offset = 0; offset + 6 <= bytesRead; offset += 2048) {
        if (descriptors.toString('ascii', offset + 1, offset + 6) === 'CD001') { iso9660 = true; break; }
      }
      if (!iso9660) throw new Error('This image could not be opened as a DOS disc. For Windows setup, import an ISO that contains the installer files.');
    } finally { await handle.close(); }
  }
  if (extension === 'cue') {
    if (info.size > 64 * 1024) throw new Error('The CUE file is too large.');
    const contents = await fs.readFile(file, 'utf8');
    const entries = [...contents.matchAll(/^\s*FILE\s+(?:"([^"]+)"|(\S+))\s+[A-Z0-9_]+\s*$/gim)];
    if (!entries.length || entries.length !== (contents.match(/^\s*FILE\b/gim) || []).length) {
      throw new Error('The CUE file contains an unsupported disc layout.');
    }
    for (const [, quoted, bare] of entries) {
      const name = quoted || bare;
      if (path.basename(name) !== name || /[\\/:<>|?*]/.test(name) ||
          !(await fs.lstat(path.join(path.dirname(file), name)).catch(() => null))?.isFile()) {
        throw new Error('Place the CUE file and each track together in a dedicated local game folder.');
      }
    }
  }
  return { platform: 'dos', architecture: 'x86', format: extension };
}

function selectSandbox(host, target) {
  if (host.platform !== 'win32' || host.architecture !== 'x64' || !(host.build >= 19045)) {
    throw new Error('Sandbox play requires Windows 10 22H2 or Windows 11 on x64.');
  }
  if (target.platform === 'dos' && formats[target.format] === 'dosbox') return 'dosbox';
  if (target.platform !== 'windows' || !['x86', 'x64'].includes(target.architecture)) {
    throw new Error('This sandbox supports native Windows x86 and x64 game executables.');
  }
  return 'appcontainer';
}

function launcherTarget(file, executable = process.execPath) {
  const normalize = value => path.win32.normalize(value).toLowerCase();
  return normalize(file) === normalize(executable) || path.win32.basename(file).toLowerCase() === 'pinelauncher.exe';
}

function requireGameTarget(file) {
  if (launcherTarget(file)) {
    throw new Error('This entry points to PineLauncher.exe. Import the game’s own executable from its installation folder.');
  }
}

function relativeTarget(root, target) {
  const relative = path.relative(root, target);
  if (!relative || path.isAbsolute(relative) || relative === '..' || relative.startsWith('..' + path.sep)) {
    throw new Error('Select a dedicated game folder that contains the executable.');
  }
  return relative;
}

function localWindowsPath(file) {
  if (!/^[a-z]:\\[^\\]/i.test(file) || path.win32.normalize(file) !== file ||
      /[\x00-\x1f<>:"/|?*]/.test(file.slice(2))) {
    throw new Error('Choose a file or folder on a local Windows drive.');
  }
  const components = file.slice(3).split('\\');
  if (components.some(part => !part || /[. ]$/.test(part) ||
      /^(?:CON|PRN|AUX|NUL|COM[1-9¹²³]|LPT[1-9¹²³])(?:\s*\.|$)/i.test(part))) {
    throw new Error('The path contains a Windows reserved filename or a trailing dot or space.');
  }
  return file;
}

async function hashExecutable(file) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

module.exports = { inspectTarget, inspectGame, selectSandbox, relativeTarget, localWindowsPath, hashExecutable, launcherTarget, requireGameTarget };

