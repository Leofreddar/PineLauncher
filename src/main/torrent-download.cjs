const { spawn } = require('node:child_process');
const fs = require('node:fs/promises');
const path = require('node:path');

const automaticPeerWait = 14000;
const selectedPeerWait = 60000;

function torrentLink(value) {
  if (typeof value !== 'string' || value.length > 12000 || !value.startsWith('magnet:?')) return '';
  try {
    const url = new URL(value);
    const hashes = url.searchParams.getAll('xt');
    if (hashes.length !== 1 || !/^urn:btih:(?:[a-f0-9]{40}|[a-z2-7]{32})$/i.test(hashes[0])) return '';
    const targets = new Set(url.searchParams.getAll('tr').filter(tracker => {
      try {
        const address = new URL(tracker);
        const host = address.hostname;
        return /^(https?|udp):$/.test(address.protocol) && !address.username && !address.password && !address.hash &&
          /^[a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,}$/i.test(host) && !/\.(?:local|localhost|test|internal)$/i.test(host);
      } catch { return false; }
    }));
    return 'magnet:?xt=' + hashes[0] + [...targets].slice(0, 16).map(tracker => '&tr=' + encodeURIComponent(tracker)).join('');
  } catch { return ''; }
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
        const peerWait = start?.interactive ? selectedPeerWait : automaticPeerWait;
        const expires = Date.now() + peerWait;
        const peerStatus = () => report({ message: 'Finding torrent peers (' + Math.max(0, Math.ceil((expires - Date.now()) / 1000)) + 's)…' });
        peerStatus();
        const child = spawn(binary, ['--no-conf=true', '--enable-rpc=false', '--dir=' + output, '--continue=true',
          '--check-integrity=true', '--seed-time=0', '--max-upload-limit=8K', '--bt-max-peers=24', '--bt-enable-lpd=false',
          '--auto-file-renaming=false', '--allow-overwrite=false', '--enable-color=false', '--summary-interval=2',
          '--enable-dht=true', '--bt-tracker-connect-timeout=8', '--bt-tracker-timeout=12',
          '--bt-stop-timeout=' + (start?.interactive ? 120 : 45),
          '--file-allocation=none', '--disk-cache=0', '--', magnet], { cwd: directory, windowsHide: true, signal, stdio: ['ignore', 'pipe', 'pipe'] });
        let detail = '';
        let failure;
        let received = false;
        const countdown = setInterval(peerStatus, 1000);
        const deadline = setTimeout(() => {
          failure = new Error('No torrent peers sent data in time.');
          child.kill();
        }, peerWait);
        const clearPeerWait = () => {
          clearInterval(countdown);
          clearTimeout(deadline);
        };
        const progress = text => {
          const part = [...text.matchAll(/([\d.]+)\s*(B|KiB|MiB|GiB|TiB)\/([\d.]+)\s*(B|KiB|MiB|GiB|TiB)/gi)].at(-1);
          if (!part) return;
          const unit = { b: 1, kib: 1024, mib: 1048576, gib: 1073741824, tib: 1099511627776 };
          const bytes = Math.round(Number(part[1]) * unit[part[2].toLowerCase()]);
          const total = Math.round(Number(part[3]) * unit[part[4].toLowerCase()]);
          if (total > 0 && BigInt(total) * 2n > available) {
            failure = new Error('Free disk space for the torrent and extracted game, then retry.');
            child.kill();
          } else if (total > 0 && (bytes > 0 || received)) {
            received = true;
            clearPeerWait();
            report({ overallBytes: bytes, overallTotal: total, bytes });
          }
        };
        child.stdout.setEncoding('utf8').on('data', data => {
          const text = detail.slice(-60) + data;
          detail = (detail + data).slice(-4096);
          progress(text);
        });
        child.stderr.setEncoding('utf8').on('data', data => { detail = (detail + data).slice(-4096); });
        child.on('error', error => {
          if (error.name === 'AbortError') return;
          clearPeerWait();
          reject(error);
        });
        child.on('close', code => {
          clearPeerWait();
          if (signal.aborted) reject(signal.reason);
          else if (failure) reject(failure);
          else if (code === 0) resolve();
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

module.exports = { downloadTorrent, torrentLink };
