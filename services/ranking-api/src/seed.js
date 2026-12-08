/** Keep in sync with shared/daily-seed.js and runner/daily.js */

export const SEED_PREFIXES = {
  dailygold: 'dailyoro:',
  dailysteven: 'dailysteven:',
  dailyred: 'dailyred:',
  dailycintia: 'dailycintia:',
};

export const ALLOWED_GAMES = Object.keys(SEED_PREFIXES);

export function dailySeedFor(prefix, date) {
  let hash = 0x811c9dc5;
  for (const ch of `${prefix}${date}`) {
    hash ^= ch.charCodeAt(0);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash || 1;
}

export function expectedSeed(gameId, playDate) {
  const prefix = SEED_PREFIXES[gameId];
  if (!prefix) return null;
  return String(dailySeedFor(prefix, playDate) >>> 0);
}

/**
 * Daily Cintia special event. It depends ONLY on the daily seed, so the Worker can tell
 * whether a day is an event day without trusting the client.
 * Mirror of `DailyMax_SeedSpecialDay` in github.com/elhortelanoo/dailycintia
 * (overlay/include/dailymax_seed.h). Keep BOTH numbers in sync with the ROM.
 */
export const CINTIA_SPECIAL_ODDS = 80; // ROM: DAILYMAX_SPECIAL_ODDS (provisional)
const CINTIA_DECISION_SPECIAL = 1; // ROM: DAILYMAX_DECISION_SPECIAL

function mixSeed(value) {
  let s = value >>> 0;
  s ^= s >>> 16;
  s = Math.imul(s, 0x85ebca6b) >>> 0;
  s ^= s >>> 13;
  s = Math.imul(s, 0xc2b2ae35) >>> 0;
  s ^= s >>> 16;
  return s >>> 0;
}

export function isCintiaSpecialSeed(seed) {
  const salt = Math.imul(CINTIA_DECISION_SPECIAL, 0x9e3779b9) >>> 0;
  return mixSeed((seed >>> 0) ^ salt) % CINTIA_SPECIAL_ODDS === 0;
}

/** True when `playDate` (YYYY-MM-DD) is an event day for `gameId`. Only Daily Cintia has one. */
export function isSpecialDay(gameId, playDate) {
  if (gameId !== 'dailycintia') return false;
  return isCintiaSpecialSeed(dailySeedFor(SEED_PREFIXES.dailycintia, playDate));
}
