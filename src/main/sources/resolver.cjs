const { archivePattern: terminal, archiveFilename, partNumber } = require('../archive.cjs');
const maxDepth = 3;
const maxHtml = 2 * 1024 * 1024;
const chrome = process.versions.chrome || '131.0.0.0';
const headers = referer => ({
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/' + chrome + ' Safari/537.36',
  'Referer': referer, 'Accept': 'text/html,application/xhtml+xml,application/octet-stream;q=0.8,*/*;q=0.5',
  'Accept-Language': 'en-US,en;q=0.9'
});

function decode(value = '') {
  return String(value).replace(/&#(x[0-9a-f]+|\d+);|&(amp|quot|apos|lt|gt|nbsp);/gi, (whole, numeric, named) => {
    if (numeric) {
      const code = numeric[0].toLowerCase() === 'x' ? parseInt(numeric.slice(1), 16) : Number(numeric);
      return code <= 0x10ffff ? String.fromCodePoint(code) : '';
    }
    return ({ amp: '&', quot: '"', apos: "'", lt: '<', gt: '>', nbsp: ' ' })[named.toLowerCase()] || whole;
  });
}
function plain(value = '') { return decode(value.replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ').trim(); }
function attributes(raw) {
  return Object.fromEntries([...raw.matchAll(/([a-z_:][-\w:.]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>]+))/gi)]
    .map(match => [match[1].toLowerCase(), decode(match[2] ?? match[3] ?? match[4])]));
}
function anchors(html) {
  return [...html.matchAll(/<a\b([^>]{0,8000})>([\s\S]{0,16000}?)<\/a\s*>/gi)].map(match => ({
    ...attributes(match[1]), text: plain(match[2]), markup: match[2]
  }));
}
function imageSource(markup) {
  const picture = attributes(/<img\b([^>]+)>/i.exec(markup || '')?.[1] || '');
  const responsive = picture['data-wpfc-original-srcset'] || picture['data-srcset'] || picture.srcset || '';
  const variants = [...responsive.matchAll(/(?:^|,)\s*([^\s,]+)\s+(\d+)w\b/g)]
    .sort((a, b) => Number(b[2]) - Number(a[2]));
  return variants[0]?.[1] || picture['data-wpfc-original-src'] || picture['data-src'] || picture.src || '';
}
function openGraphImage(html) {
  for (const match of html.matchAll(/<meta\b([^>]{0,4000})>/gi)) {
    const meta = attributes(match[1]);
    if (meta.property === 'og:image') return meta.content;
  }
  return '';
}
function httpAddress(value, base, maxLength = 2000) {
  if (typeof value !== 'string' || value.length > maxLength) return null;
  try {
    const url = new URL(value, base);
    if (url.username || url.password) return null;
    const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
    if (local) return url.origin === base.origin ? url : null;
    if (url.protocol !== 'https:' || url.port || !url.hostname.includes('.') ||
        /^\d+(?:\.\d+){3}$/.test(url.hostname) || /\.(?:local|localhost|internal)$/i.test(url.hostname)) return null;
    return url;
  } catch { return null; }
}
function safeUrl(value, parent, config) {
  if (typeof value !== 'string' || value.length > 2000) return null;
  try {
    const url = new URL(value, parent);
    const base = new URL(config.baseUrl);
    const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(base.hostname);
    if (url.username || url.password || !(url.protocol === 'https:' ||
        (loopback && url.origin === base.origin && url.protocol === 'http:'))) return null;
    if (url.origin !== base.origin && !(url.port === '' && config.hosts.includes(url.hostname))) return null;
    url.hash = '';
    return url;
  } catch { return null; }
}
function normalize(url) {
  const identity = new URL(url);
  identity.searchParams.sort();
  return identity.href;
}
async function request(fetcher, url, referer, options = {}) {
  const { headers: extra, signal, ...rest } = options;
  return fetcher(String(url), {
    ...rest, redirect: 'manual', signal: signal || AbortSignal.timeout(18000),
    headers: { ...headers(referer), ...extra }
  });
}
async function readHtml(response, { allowText = false } = {}) {
  const type = response.headers.get('content-type') || '';
  if (!response.ok || !(/text\/html|application\/(?:xhtml\+xml|json)/i.test(type) || allowText && /^text\/plain\b/i.test(type)) ||
      !response.body || Number(response.headers.get('content-length')) > maxHtml) {
    await response.body?.cancel();
    throw new Error('The source did not return a readable listing.');
  }
  const reader = response.body.getReader();
  let count = 0;
  const chunks = [];
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return Buffer.concat(chunks).toString('utf8');
    count += value.byteLength;
    if (count > maxHtml) { await reader.cancel(); throw new Error('The source page is too large.'); }
    chunks.push(value);
  }
}
function links(html, url, config, rules) {
  const result = [];
  for (const anchor of anchors(html)) {
    const next = safeUrl(anchor.href, url, config);
    if (!next) continue;
    if (terminal.test(next.pathname)) { result.push({ url: next, method: 'GET' }); continue; }
    for (const rule of rules) {
      if (rule.type === 'form') continue;
      const qualifies = rule.type === 'query-swap' ? next.searchParams.has(rule.query) :
        rule.type === 'anchor-rel' ? anchor.rel?.split(/\s+/).includes(rule.rel) :
        rule.type === 'ajax-fragment' ? rule.pattern.test(next.pathname) :
        rule.match.test(anchor.text);
      if (qualifies && (!rule.path || rule.path.test(next.pathname))) result.push({ url: next, method: 'GET' });
    }
  }
  for (const rule of rules.filter(rule => rule.type === 'form')) {
    for (const match of html.matchAll(/<form\b([^>]{0,4000})>([\s\S]{0,20000}?)<\/form\s*>/gi)) {
      const fields = attributes(match[1]);
      const next = safeUrl(fields.action, url, config);
      if (!next || !rule.path.test(next.pathname) || fields.method?.toLowerCase() !== 'post') continue;
      const body = new URLSearchParams();
      for (const [raw] of match[2].matchAll(/<input\b[^>]{0,1000}>/gi)) {
        const input = attributes(raw);
        if (input.type === 'hidden' && rule.fields.includes(input.name) && input.value !== undefined) body.set(input.name, input.value);
      }
      if (rule.fields.every(name => body.has(name))) result.push({ url: next, method: 'POST', body });
    }
  }
  return result;
}
async function resolveParts(html, url, config, rules, fetcher = fetch, signal) {
  const queue = links(html, url, config, rules).map(item => ({ ...item, depth: 1 }));
  const visited = new Set([normalize(url)]);
  const parts = new Map();
  let limit = 60;
  while (queue.length && limit-- > 0) {
    signal?.throwIfAborted();
    const item = queue.shift();
    const key = normalize(item.url);
    if (visited.has(key) || item.depth > maxDepth) continue;
    visited.add(key);
    if (terminal.test(item.url.pathname)) {
      if (item.method !== 'GET') continue;
      if (/%(?![0-9a-f]{2})/i.test(item.url.pathname)) continue;
      let name;
      try { name = archiveFilename(decodeURIComponent(item.url.pathname.split('/').pop())); } catch { continue; }
      if (!name) continue;
      if (!parts.has(name.toLowerCase())) parts.set(name.toLowerCase(), { url: item.url.href, name, number: partNumber(name) });
      continue;
    }
    try {
      const response = await request(fetcher, item.url, String(url), {
        method: item.method, body: item.body, signal: signal && AbortSignal.any([signal, AbortSignal.timeout(18000)]),
        headers: item.body ? { 'Content-Type': 'application/x-www-form-urlencoded' } : undefined
      });
      if ([301, 302, 303, 307, 308].includes(response.status)) {
        const next = safeUrl(response.headers.get('location'), item.url, config);
        await response.body?.cancel();
        if (next && (item.method === 'GET' || [301,302,303].includes(response.status))) {
          queue.push({ url: next, method: 'GET', depth: item.depth + 1 });
        }
        continue;
      }
      const body = await readHtml(response);
      const fragment = response.headers.get('content-type')?.includes('json') ?
        String(JSON.parse(body).html || '') : body;
      for (const next of links(fragment, item.url, config, rules)) queue.push({ ...next, depth: item.depth + 1 });
    } catch { signal?.throwIfAborted(); /* Try another declared path after an unavailable mirror. */ }
  }
  return [...parts.values()].sort((a, b) => a.number - b.number || a.name.localeCompare(b.name, undefined, { numeric: true }));
}

function bytesFromString(value) {
  const match = /(\d+(?:[.,]\d+)?)\s*(Gi?B|Mi?B|Ki?B|bytes)\b/i.exec(value || '');
  if (!match) return null;
  const exponent = { g: 3, m: 2, k: 1, b: 0 }[match[2][0].toLowerCase()];
  const size = Math.round(Number(match[1].replace(',', '.')) * (/iB/i.test(match[2]) ? 1024 : 1000) ** exponent);
  return Number.isSafeInteger(size) && size > 0 ? size : null;
}
function detailSection(html, pattern) {
  const headings = [...html.matchAll(/<h[2-4]\b[^>]*>([\s\S]*?)<\/h[2-4]>/gi)];
  const index = headings.findIndex(heading => pattern.test(plain(heading[1])));
  if (index < 0) return '';
  const heading = headings[index];
  return html.slice(heading.index + heading[0].length, headings[index + 1]?.index).split(/<\/article>|<\/main>|<p\b[^>]*class=["'][^"']*uk-text-center/i, 1)[0];
}
function articleDetails(html) {
  const overview = detailSection(html, /\b(?:game overview|overview|about (?:the|this) game)\b/i);
  const requirements = detailSection(html, /\bsystem requirements?\b/i);
  const lines = (markup, tag) => [...markup.matchAll(new RegExp(`<(${tag})\\b[^>]*>([\\s\\S]*?)<\\/\\1>`, 'gi'))]
    .flatMap(match => match[2].split(/<br\b[^>]*>/i)).map(plain).filter(Boolean);
  const description = lines(overview, 'p').filter(line => !/^(?:Before you start|Developer:|Publisher:|Release Date:|Genre:)/i.test(line));
  const specs = lines(requirements, 'p|li').map(line => line.replace(/^[*•-]\s*/, '').replace(/\s*\*\s*:/, ':'))
    .filter(line => /^(?:minimum|recommended|requires |.{2,30}:\s*\S)/i.test(line));
  return { description: description.slice(0, 9).join('\n\n').slice(0, 3600), requirements: specs.slice(0, 24).join('\n').slice(0, 3200) };
}
function categories(value) {
  return [...new Set([...value.matchAll(/\bcategory-([a-z0-9-]+)\b/gi)].map(match => match[1].toLowerCase()))];
}
function source(config, declarations, fetcher = fetch) {
  const origin = new URL(config.baseUrl);
  const resolvePageAsync = async (address, signal) => {
    const url = safeUrl(address, config.baseUrl, config);
    if (!url || url.origin !== new URL(config.baseUrl).origin) throw new Error('The source page is outside its configured origin.');
    return readHtml(await request(fetcher, url, address, { signal: signal && AbortSignal.any([signal, AbortSignal.timeout(18000)]) }));
  };
  const artwork = (address, referer) => {
    const url = safeUrl(address, referer, { ...config, hosts: config.artworkHosts || [] });
    const allowedPath = declarations.artworkPath || /^\/wp-content\/uploads\//;
    return url && allowedPath.test(url.pathname) && /\.(?:jpe?g|png|webp|avif)$/i.test(url.pathname) ? url.href : '';
  };
  const browserOffers = (html, page) => {
    if (!config.browserFallback) return [];
    const values = { html, anchors: anchors(html), links: links(html, page, config, declarations.hops),
      url: value => safeUrl(value, page, config) };
    const groups = declarations.browserOffers?.(values);
    if (groups) return groups.map(group => group.map(start => ({ ...start, url: start.url.href })));
    const start = declarations.browserStart?.(values);
    return start ? Array.from({ length: 1 + (declarations.browserRetries || 0) },
      () => [{ ...start, url: start.url.href }]) : [];
  };
  return {
    id: config.id, displayName: config.displayName, config,
    resolvePageAsync,
    browserOffers,
    browserStart: (html, page) => config.browserFallback ? browserOffers(html, page)[0]?.[0] : null,
    browserSteps: declarations.browserSteps || [],
    browserAvailability: declarations.browserAvailability || [],
    browserVerification: declarations.browserVerification || [],
    browserArchivePaths: declarations.browserArchivePaths || [],
    browserResponsePaths: declarations.browserResponsePaths || [],
    torrentPages: declarations.torrentPages,
    simultaneousMirrors: declarations.simultaneousMirrors || [],
    browserFrames: config.browserFrames || [],
    extractPartsAsync: (html, page, directOnly = false, signal) =>
      resolveParts(html, page, config, directOnly ? [] : declarations.hops, fetcher, signal),
    size: declarations.size,
    release(html) {
      const title = declarations.releaseTitle?.(html) || plain(/<h1\b[^>]*>([\s\S]*?)<\/h1>/i.exec(html)?.[1]);
      return /(?:\(|\s)(?:v(?:ersion)?\s*)(\d+(?:\.\d+){1,5})(?=[\s&)\]]|$)/i.exec(title)?.[1] || '';
    },
    sections: declarations.sections || [[config.id, config.displayName]],
    artwork,
    artworkVariants(address) {
      const current = artwork(address, config.baseUrl);
      if (!current) return [];
      const preferred = declarations.preferredArtwork?.(current);
      const validated = preferred && artwork(preferred, config.baseUrl);
      return validated && validated !== current ? [validated, current] : [current];
    },
    pageAddress(address, referer) {
      const url = safeUrl(address, referer, config);
      if (!url || url.origin !== origin.origin || !declarations.pagePattern?.test(url.pathname)) return '';
      return origin.origin + (/\.html$/i.test(url.pathname) ? url.pathname : url.pathname.replace(/\/?$/, '/'));
    },
    async browse(key, cursor, term) {
      const address = declarations.address?.(key, cursor, term, origin) || (() => {
        const url = new URL(cursor > 1 ? '/page/' + cursor + '/' : '/', origin);
        if (term) url.searchParams.set('s', term.slice(0,100));
        return url;
      })();
      const html = await resolvePageAsync(address.href);
      const local = declarations.catalogItems?.(html, key, cursor);
      if (local && Object.hasOwn(local, 'next')) return { address, ...local };
      const items = local?.items || (declarations.listings?.(html) || []).map(anchor => ({
        href: anchor.href, title: anchor.text, cover: attributes(/<img\b([^>]+)/i.exec(anchor.markup)?.[1] || '').src
      }));
      const nextPath = (declarations.address?.(key, (cursor || 1) + 1, term, origin)?.pathname ||
        '/page/' + ((cursor || 1) + 1)).replace(/\/$/, '');
      const next = anchors(html).some(anchor => {
        const url = safeUrl(anchor.href, address, config);
        return url?.origin === origin.origin && url.pathname.replace(/\/$/, '') === nextPath;
      });
      return { address, items, next: next ? (cursor || 1) + 1 : null };
    },
    readDetails(html, entry) {
      const title = plain(/<h1\b[^>]*>([\s\S]*?)<\/h1>/i.exec(html)?.[1]).replace(/\s+Free Download\b/i, '').slice(0, 180);
      const mirrors = [...new Set(browserOffers(html, entry.page).map(offer => offer[0]?.mirror).filter(Boolean))];
      return { ...entry, title: entry.title || title, mirrors, ...declarations.details?.(html, address => artwork(address, entry.page)),
        downloadSize: declarations.size?.(html) || entry.downloadSize || null, release: this.release(html), detailLoaded: true };
    },
    async downloadPartAsync(part, referer, options) {
      const candidate = safeUrl(part.url, referer, config);
      if (!candidate || !terminal.test(candidate.pathname)) throw new Error('The direct archive URL is invalid.');
      return request(fetcher, candidate, referer, options);
    }
  };
}
module.exports = { source, anchors, attributes, plain, imageSource, openGraphImage, safeUrl, httpAddress, partNumber, request, readHtml, bytesFromString, resolveParts, articleDetails, categories };

