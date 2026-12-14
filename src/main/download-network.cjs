const { ProxyAgent, fetch: fetchHttp } = require('undici');

const loopback = new Set(['localhost', '127.0.0.1', '[::1]']);
const transientStatuses = new Set([502, 503, 504]);
const transportErrors = new Set(['ENOTFOUND', 'EAI_AGAIN', 'ENETUNREACH', 'EHOSTUNREACH', 'ECONNREFUSED',
  'ECONNRESET', 'ETIMEDOUT', 'UND_ERR_SOCKET', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT']);

function proxyEndpoints(input, strict = false) {
  const entries = Array.isArray(input) ? input : typeof input === 'string' ? input.split(/[\r\n]+/) : [];
  const routes = new Set();
  for (const entry of entries) {
    try {
      if (typeof entry !== 'string' || entry.length > 255) throw new Error();
      if (!entry.trim()) continue;
      const url = new URL(entry.trim());
      if (!['http:', 'https:'].includes(url.protocol) || !url.hostname || url.username || url.password ||
          url.pathname !== '/' || url.search || url.hash) throw new Error();
      routes.add(url.origin);
      if (routes.size > 3) throw new Error();
    } catch {
      if (strict) throw new Error('Enter up to three HTTP or HTTPS proxy addresses, one per line, without passwords or paths.');
      break;
    }
  }
  return [...routes].slice(0, 3);
}

class MirrorConnectionError extends Error {}

function usesProxy(target) {
  try {
    const url = new URL(target);
    return url.protocol === 'https:' && !loopback.has(url.hostname);
  } catch { return false; }
}

class DownloadNetwork {
  #agents = new Map();
  constructor(routes, fetcher = fetchHttp) {
    this.routes = routes;
    this.fetcher = fetcher;
    this.fetch = this.fetch.bind(this);
  }

  proxiesFor(target) {
    return usesProxy(target) ? this.routes() : [];
  }

  #agent(address, activeRoutes) {
    for (const [route, agent] of this.#agents) {
      if (activeRoutes.includes(route)) continue;
      this.#agents.delete(route);
      void agent.close().catch(() => {});
    }
    if (!this.#agents.has(address)) this.#agents.set(address, new ProxyAgent(address));
    return this.#agents.get(address);
  }

  async fetch(target, options = {}) {
    const routes = ['GET', 'HEAD'].includes((options.method || 'GET').toUpperCase()) ? this.proxiesFor(target) : [];
    if (!routes.length) return this.fetcher(target, options);
    let failure;
    const attempts = [null, ...routes];
    for (const [index, route] of attempts.entries()) {
      options.signal?.throwIfAborted();
      const attempt = new AbortController();
      const timer = setTimeout(() => attempt.abort(), index ? 4500 : 6500);
      const signal = options.signal ? AbortSignal.any([options.signal, attempt.signal]) : attempt.signal;
      try {
        const response = await this.fetcher(target, { ...options, signal,
          ...(route ? { dispatcher: this.#agent(route, routes) } : {}) });
        if (!transientStatuses.has(response.status) || index === attempts.length - 1) return response;
        await response.body?.cancel();
        failure = new MirrorConnectionError('The host returned HTTP ' + response.status + '.');
      } catch (error) {
        options.signal?.throwIfAborted();
        const cause = error.cause || error;
        const proxyFailure = route && (cause.code === 'UND_ERR_PRX_CONN' || cause.code === 'UND_ERR_ABORTED' ||
          cause.name === 'AbortError' || cause.code === 0 && cause.message === 'Request was cancelled.');
        if (!attempt.signal.aborted && !proxyFailure && !transportErrors.has(cause.code)) throw error;
        failure ||= new MirrorConnectionError('The download host is unreachable.');
      } finally { clearTimeout(timer); }
    }
    throw failure;
  }
}

module.exports = { DownloadNetwork, MirrorConnectionError, proxyEndpoints, transientStatuses };
