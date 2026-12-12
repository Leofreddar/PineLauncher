const { source, anchors, bytesFromString } = require('./resolver.cjs');

// The earlier prototype hardcoded the redirect host, which broke it.
// Keep the resolver generic and keep hosts in settings.
module.exports = (config, fetcher) => source(config, {
  sections: [['added', 'Recently Added']],
  pagePattern: /^\/[a-z0-9][a-z0-9_-]*-free-download(?:-\d+)?(?:\.html|\/?)$/i,
  listings: html => anchors(html).filter(anchor => /\b(?:cover-item|su-cat__card)\b/.test(anchor.class || '') && anchor.text),
  hops: [
    { type: 'query-swap', query: 'server' },
    { type: 'anchor-rel', rel: 'continue' },
    { type: 'anchor-text', match: /^(?:continue|download)$/i },
    ...((config.fragmentPath && config.fragmentPath.startsWith('/')) ?
      [{ type: 'ajax-fragment', pattern: new RegExp('^' + config.fragmentPath.replace(/[.*+?^\$\{\}()|[\]\\]/g, '\\$&') + '$') }] : [])
  ],
  size: html => bytesFromString(/data-download-size\s*=\s*['"]([^'"]+)/i.exec(html)?.[1])
}, fetcher);

