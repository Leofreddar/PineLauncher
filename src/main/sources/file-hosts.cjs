const { request, readHtml } = require('./resolver.cjs');

const gofile = {
  label: 'GoFile', hosts: ['gofile.io'], path: /^\/d\/[a-z\d]+$/i,
  steps: [{ host: 'gofile.io', path: '/d/', button: 'button.btn-secondary', text: 'Download' }],
  availability: [
    { host: 'gofile.io', path: '/', title: '^Content not found [·–-] Gofile$' },
    { host: 'gofile.io', path: '/', heading: '^This content does not exist[.!]?$' }
  ]
};
const rapidgator = {
  availability: [{ host: 'rapidgator.net', path: '/', heading: '^(?:404 )?File not found$' }]
};
const googleDriveHost = 'drive.google.com';
const googleFile = /^[A-Za-z0-9_-]{10,100}$/;
const googleDrive = {
  hosts: [googleDriveHost],
  direct(url) {
    const file = /^\/file\/d\/([\w-]+)(?:\/view)?\/?$/.exec(url.pathname)?.[1] ||
      (['/uc', '/open'].includes(url.pathname) && url.searchParams.get('id'));
    if (url.hostname !== googleDriveHost || !file || !googleFile.test(file)) return null;
    const direct = new URL('/uc', url.origin);
    direct.searchParams.set('id', file);
    direct.searchParams.set('export', 'download');
    const key = url.searchParams.get('resourcekey');
    if (key && googleFile.test(key)) direct.searchParams.set('resourcekey', key);
    return direct;
  },
  archivePaths: [{ host: 'drive.usercontent.google.com', path: /^\/download$/, fileParameter: 'id', listingHost: googleDriveHost }],
  steps: [{ host: 'drive.usercontent.google.com', path: '/download', button: '#download-form input[type="submit"]', visible: true }],
  availability: [{ host: 'drive.usercontent.google.com', path: '/download', title: '^Error 404 \\(Not Found\\)' }]
};
const onefichier = {
  label: '1Fichier', hosts: ['1fichier.com'], path: /^\/$/, query: /^\?[a-z\d]+$/i, timeout: 85000,
  availability: [{ host: '1fichier.com', path: '/', heading: '^The requested file does not exist[.!]?$' }],
  steps: [
    { host: '1fichier.com', path: '/', button: '#f1 button#dlw:not(:disabled)',
      cooldown: '#f1 button#dlw:disabled', countdown: '#f1 button#dlw' },
    { host: '1fichier.com', path: '/', button: 'a.ok.btn-orange[href]', text: 'Start your download', visible: true }
  ],
  archivePaths: [{ hostname: /^a-\d{1,3}\.1fichier\.com$/i, path: /^\/[a-z\d]{6,64}$/i }]
};
const buzzheavierHosts = ['bzzhr.to', 'bzzhr.co', 'buzzheavier.com'];
const fileditchHosts = ['fileditchfiles.st', 'fileditchfiles.me', 'itsfileditchfiles.st'];
const fileditchFullPath = /^\/(?:b?alpha|beta|charlie)\d+\/[a-z\d]+\/[^/]+$/i;

function fileditchPath(url) {
  if (url.pathname !== '/file.php') return fileditchFullPath.test(url.pathname) ? url.pathname : '';
  const entries = [...url.searchParams];
  if (entries.length !== 1 || entries[0][0] !== 'f') return '';
  const value = '/' + entries[0][1].replace(/^\//, '');
  if (!fileditchFullPath.test(value) || /[\\%?#]|\/(?:\.|\.\.)(?:\/|$)/.test(value)) return '';
  return value;
}

async function fileditchStatus(url, fetcher, referer, signal) {
  const file = fileditchPath(url);
  if (!file || !fileditchHosts.includes(url.hostname)) return null;
  const endpoint = new URL(url);
  if (url.hostname === 'fileditchfiles.me') endpoint.hostname = 'fileditchfiles.st';
  endpoint.pathname = '/api' + file;
  endpoint.search = '';
  const timeout = AbortSignal.timeout(3000);
  try {
    const response = await request(fetcher, endpoint, referer, {
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout, headers: { Accept: 'application/json' }
    });
    const result = JSON.parse(await readHtml(response));
    return typeof result.status === 'boolean' ? result.status : null;
  } catch {
    signal?.throwIfAborted();
    return null;
  }
}
const steamripHosts = [
  { ...gofile, timeout: 24000 },
  { label: 'Pixeldrain', hosts: ['pixeldrain.com'], path: /^\/u\/[a-z\d]+$/i,
    direct(url) {
      url.pathname = '/api/file/' + url.pathname.split('/').at(-1);
      url.search = 'download';
    } },
  { label: 'BuzzHeavier', hosts: buzzheavierHosts, path: /^\/[a-z\d]{12}\/?$/i, timeout: 18000,
    alternateRoute: 'second-mirror',
    steps: buzzheavierHosts.flatMap(host => [
      { host, path: '/', button: 'a.download-btn[hx-get]', visible: true, documentReady: true },
      { host, path: '/', route: 'second-mirror', button: 'a.link-button[hx-get]', text: 'Slow? Try mirror 2', visible: true, documentReady: true }
    ]),
    responsePaths: buzzheavierHosts.map(host => ({ host, path: /^\/[a-z\d]{12}\/download$/i, redirectHeader: 'hx-redirect' })),
    archivePaths: [{ hostname: /^(?:[a-z\d-]+\.)+(?:bzzhr\.(?:to|co)|buzzheavier\.com)$/i },
      ...['fafda.to', 'dl.xh.ax', 'dl.fetchrr.io'].map(host => ({ host }))]
      .map(server => ({ ...server, path: /^\/d\/([a-z\d]{12})$/i, listingHosts: buzzheavierHosts })) },
  { label: 'FileDitch', hosts: fileditchHosts, path: /^\/(?:(?:b?alpha|beta|charlie)\d+\/[a-z\d]+\/[^/]+|[a-z\d]{6,12}|file\.php)\/?$/i,
    accept: url => url.pathname === '/file.php' ? Boolean(fileditchPath(url)) : !url.search, timeout: 18000,
    status: fileditchStatus,
    steps: fileditchHosts.map(host => ({ host, path: '/', button: 'a.btn-main[download]', prepare: 'pointerenter', visible: true })),
    responsePaths: fileditchHosts.map(host => ({ host, path: /^\/v\/s$/ })),
    availability: fileditchHosts.flatMap(host => [
      { host, path: '/', title: '^File (?:unreachable|not found|was removed)(?:[ ]*[-|·][ ]*FileDitch)?$' },
      { host, path: '/', heading: '^File (?:unreachable|not found|was removed)[.!]?$' }
    ]) },
  { label: 'MegaDB', hosts: ['megadb.net'], path: /^\/[a-z\d]+(?:\/[^/]+)?\/?$/i, timeout: 90000,
    steps: [
      { host: 'megadb.net', path: '/', button: 'button.download-btn[onclick^="triggerFreeDownload"]', visible: true },
      { host: 'megadb.net', path: '/', button: '.download-timer button.download-btn[onclick^="window.location.href"]', visible: true,
        cooldown: '.download-timer', countdown: '.download-timer-seconds' }
    ] },
  onefichier,
  { label: 'DataNodes', hosts: ['datanodes.to'], path: /^\/[a-z\d]+(?:\/[^/]+)?\/?$/i, timeout: 35000,
    verification: [{ host: 'datanodes.to', path: '/download', selector: '.cf-turnstile',
      response: 'input[name="cf-turnstile-response"]' }],
    steps: [{ host: 'datanodes.to', path: '/', button: 'button#method_free', visible: true }] }
];

module.exports = { gofile, onefichier, rapidgator, googleDrive, steamripHosts };
