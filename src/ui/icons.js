import glyphs from './fontawesome.js';

// Keep one copy of each path in the document. Repeated controls only need a reference.
const definitions = new Map(Object.values(glyphs).map(glyph => [glyph[0], glyph]));
document.body.insertAdjacentHTML('afterbegin',
  '<svg class="icon-sprite" width="0" height="0" aria-hidden="true">' +
  [...definitions.values()].map(([name, width, height, path]) =>
    '<symbol id="fa-' + name + '" viewBox="0 0 ' + width + ' ' + height + '"><path d="' + path +
    '"/></symbol>').join('') + '</svg>');

export function icon(name, size = 18) {
  const [glyph] = Object.hasOwn(glyphs, name) ? glyphs[name] : glyphs.games;
  return '<svg class="fa-icon" aria-hidden="true" focusable="false" width="' + size + '" height="' + size +
    '" fill="currentColor"><use href="#fa-' + glyph + '"></use></svg>';
}
