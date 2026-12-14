const { spawn } = require('node:child_process');
const fs = require('node:fs/promises');
const { networkInterfaces } = require('node:os');
const path = require('node:path');

const base32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

function v1Hash(value) {
  if (/^[a-f\d]{40}$/i.test(value)) return value.toLowerCase();
  if (!/^[a-z2-7]{32}$/i.test(value)) return '';
  const bytes = Buffer.alloc(20);
  let bits = 0;
  let pending = 0;
  let offset = 0;
  for (const char of value.toUpperCase()) {
    pending = (pending << 5) | base32.indexOf(char);
    bits += 5;
    if (bits < 8) continue;
    bits -= 8;
    bytes[offset++] = pending >> bits;
  }
  return bytes.toString('hex');
}

function torrentLink(value) {
  if (typeof value !== 'string' || value.length > 12000 || !/^magnet:\?/i.test(value)) return '';
  try {
    const url = new URL(value);
    if (url.hash) return '';
    const hashes = new Set();
    for (const topic of url.searchParams.getAll('xt')) {
      if (/^urn:btmh:1220[a-f\d]{64}$/i.test(topic)) continue;
      const hash = /^urn:btih:/i.test(topic) && v1Hash(topic.slice(9));
      if (!hash) return '';
      hashes.add(hash);
    }
    if (hashes.size !== 1) return '';
    const targets = new Set(url.searchParams.getAll('tr').filter(tracker => {
      try {
        const address = new URL(tracker);
        const host = address.hostname;
        return /^(https?|udp):$/.test(address.protocol) && !address.username && !address.password && !address.hash &&
          /^[a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,}$/i.test(host) && !/\.(?:local|localhost|test|internal)$/i.test(host);
      } catch { return false; }
    }));
    return 'magnet:?xt=urn:btih:' + [...hashes][0] + [...targets].slice(0, 24).map(tracker => '&tr=' + encodeURIComponent(tracker)).join('');
  } catch { return ''; }
}

function peerProgress(line) {
  const status = /\[#[a-f\d]{6}\s+([\d.]+)([KMGT])?i?B\/([\d.]+)([KMGT])?i?B(?:\(\d+%\))?\s+([^\]]+)\]/i.exec(line);
  if (!status) return null;
  const speed = /\bDL:([\d.]+)([KMGT])?i?B/i.exec(status[5]);
  const peers = /\bCN:(\d+)\b/.exec(status[5]);
  const units = (amount, suffix) => Math.round(Number(amount) * 1024 ** (' KMGT'.indexOf(suffix?.[0]?.toUpperCase() || ' ')));
  return { bytes: units(status[1], status[2]), total: units(status[3], status[4]),
    speed: speed ? units(speed[1], speed[2]) : 0, peers: Number(peers?.[1] || 0) };
}

function torrentArguments(output, directory, interactive, interfaces = networkInterfaces()) {
  const globalIPv6 = Object.values(interfaces).flat().find(address => address.family === 'IPv6' && !address.internal && /^[23][\da-f]{3}:/i.test(address.address));
  return ['--no-conf=true', '--no-netrc=true', '--enable-rpc=false', '--dir=' + output, '--continue=true', '--auto-save-interval=2',
    '--check-integrity=true', '--seed-time=0', '--max-upload-limit=48K', '--bt-max-peers=55', '--bt-enable-lpd=false',
    '--enable-peer-exchange=true', '--bt-request-peer-speed-limit=1M', '--bt-force-encryption=false',
    '--auto-file-renaming=false', '--allow-overwrite=false', '--enable-color=false', '--summary-interval=1',
    '--human-readable=false', '--show-console-readout=false', '--enable-dht=true',
    '--enable-dht6=' + Boolean(globalIPv6), ...(globalIPv6 ? ['--dht-listen-addr6=' + globalIPv6.address,
      '--dht-file-path6=' + path.join(directory, 'dht6.dat')] : []),
    '--bt-tracker-connect-timeout=8', '--bt-tracker-timeout=12', '--bt-stop-timeout=' + (interactive ? 120 : 60),
    '--stop-with-process=' + process.pid, '--file-allocation=none', '--disk-cache=8M'];
}

async function downloadTorrent(binary, link, { directory, space, control, report, start }) {
  const magnet = torrentLink(link);
  if (!magnet) throw new Error('The torrent page did not return a valid BitTorrent magnet.');
  if (!binary || !(await fs.lstat(binary).catch(() => null))?.isFile()) throw new Error('Use the complete Windows build with aria2 to download torrents.');
  const output = path.join(directory, 'files');
  await fs.mkdir(output, { recursive: true });
  if (path.relative(await fs.realpath(output), output)) throw new Error('The torrent directory uses a filesystem link.');
  const disk = await fs.statfs(output, { bigint: true });
  const available = space ?? disk.bavail * disk.bsize;
  for (;;) {
    await control?.wait();
    const pause = new AbortController();
    const unlisten = control?.listen(value => { if (value) pause.abort(); });
    const signal = control ? AbortSignal.any([control.signal, pause.signal]) : pause.signal;
    try {
      await new Promise((resolve, reject) => {
        signal.throwIfAborted();
        const interactive = Boolean(start?.interactive);
        const began = Date.now();
        let expires = began + (interactive ? 60000 : 22000);
        let connected = false;
        const peerStatus = () => report({ message: (connected ? 'Connecting to torrent peers' : 'Finding torrent peers') +
          ' (' + Math.max(0, Math.ceil((expires - Date.now()) / 1000)) + 's)…' });
        const child = spawn(binary, [...torrentArguments(output, directory, interactive), '--', magnet],
          { cwd: directory, windowsHide: true, signal, stdio: ['ignore', 'pipe', 'pipe'] });
        let detail = '';
        let stdout = '';
        let pendingProgress;
        let payloadTotal;
        let failure;
        let received = false;
        peerStatus();
        const countdown = setInterval(() => {
          if (Date.now() < expires) return peerStatus();
          failure = new Error('No torrent peers sent game data in time.');
          clearInterval(countdown);
          child.kill();
        }, 1000);
        const progress = (part, metadata) => {
          if (failure) return;
          const { bytes, total, peers, speed } = part;
          if (!connected && peers > 0) {
            connected = true;
            expires = began + (interactive ? 95000 : 43000);
          }
          if (metadata || !Number.isSafeInteger(total) || !Number.isSafeInteger(bytes)) return;
          if (total > 0) payloadTotal = total;
          if (total > 0 && BigInt(total) * 2n > available) {
            failure = new Error('Free disk space for the torrent and extracted game, then retry.');
            child.kill();
          } else if (total > 0 && (bytes > 0 || received)) {
            received = true;
            clearInterval(countdown);
            report({ overallBytes: bytes, overallTotal: total, bytes, speed, peers });
          }
        };
        child.stdout.setEncoding('utf8').on('data', data => {
          detail = (detail + data).slice(-4096);
          const lines = (stdout + data).split(/[\r\n]/);
          stdout = lines.pop().slice(-2048);
          for (const line of lines) {
            if (pendingProgress && line.startsWith('FILE: ')) {
              progress(pendingProgress, line.startsWith('FILE: [MEMORY]'));
            }
            pendingProgress = peerProgress(line);
          }
        });
        child.stderr.setEncoding('utf8').on('data', data => { detail = (detail + data).slice(-4096); });
        child.on('error', error => {
          if (error.name === 'AbortError') return;
          clearInterval(countdown);
          reject(error);
        });
        child.on('close', code => {
          clearInterval(countdown);
          if (signal.aborted) reject(signal.reason);
          else if (failure) reject(failure);
          else if (code === 0) {
            if (payloadTotal) report({ overallBytes: payloadTotal, overallTotal: payloadTotal, bytes: payloadTotal });
            resolve();
          }
          else reject(new Error(/no peers|timeout|stall|no connection/i.test(detail) ?
            'The torrent stopped making progress. Try again when more peers are available.' : 'aria2 could not finish this torrent (exit ' + code + ').'));
        });
      });
      return { torrent: output };
    } catch (error) {
      if (!pause.signal.aborted) throw error;
    } finally { unlisten?.(); }
  }
}

module.exports = { downloadTorrent, torrentLink, peerProgress, torrentArguments };
