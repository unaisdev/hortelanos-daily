/**
 * Player badges. The Worker sends `badges: ['cintia-event', ...]` next to each @;
 * unknown ids are ignored, so adding a badge later is one line here + one image.
 */
const BADGES = {
  'cintia-event': {
    // Arceus' party-menu icon (pokeemerald-expansion graphics/pokemon/arceus/icon.png, top frame).
    src: new URL('../shell/assets/badges/arceus.png', import.meta.url).href,
    label: 'Superó el evento especial de Daily Cintia',
  },
};

/** One <img> per known badge id, or null when there is nothing to draw. */
export function createBadges(ids, { className = 'player-badges' } = {}) {
  const known = (Array.isArray(ids) ? ids : []).filter((id) => BADGES[id]);
  if (!known.length) return null;
  const wrap = document.createElement('span');
  wrap.className = className;
  for (const id of known) {
    const img = new Image();
    img.className = 'player-badge';
    img.src = BADGES[id].src;
    img.alt = BADGES[id].label;
    img.title = BADGES[id].label;
    img.decoding = 'async';
    wrap.appendChild(img);
  }
  return wrap;
}
