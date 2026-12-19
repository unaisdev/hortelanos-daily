// Conecta los avisos de runner/daily.js con el historial por día.
// - Al empezar el combate: guarda el pendiente y lee el equipo de la RAM (con reintentos).
// - Al registrar el resultado: crea el día con el equipo del pendiente; si no lo tenía,
//   intenta leerlo en ese momento (respaldo).
// - Al registrar una victoria: lee turnos y PS finales (runner/battle-end.js) en ese momento,
//   antes de que el juego cierre la partida, y los guarda en el día.
// Igual para todos los dailies: el lector sale del manifest (runner/history-team.js).
// - Variante del rival (runner/rival-variant.js): al empezar el combate, con reintentos; si no
//   llegó, al registrar el resultado, solo del mismo emulador.
// Un fallo aquí nunca afecta a stats ni a la partida.

import { historyKeyFor } from './history.js';
import {
  configureHistory,
  hydrateHistoryFromDisk,
  migrateHistoryFromStats,
  startBattle,
  recordBattleResult,
  attachTeam,
  attachFinal,
  attachRival,
  loadHistory,
} from './history-store.js';
import { teamReaderFor, readTeamFromEmulator } from './history-team.js';
import { unwrapSaveState } from './archive-party.js';
import { battleEndLayout, readBattleEndFromMemory } from './battle-end.js';
import { rivalLayout, readRivalFromMemory } from './rival-variant.js';
import { warnRomCoverage } from './rom-coverage.js';

async function snapshotFromEmulator(emu) {
  const { state } = await emu.saveState();
  return unwrapSaveState(new Uint8Array(await state.arrayBuffer()));
}

const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

/**
 * @param {object} opts
 * @param {object} opts.manifest            manifest del juego
 * @param {() => object|null} opts.getEmulator  emulador en marcha (o null)
 * @param {(date: string) => number} opts.seedFor  semilla del daily de esa fecha
 * @param {() => Promise<object|null>} opts.loadSymbols  símbolos de RAM del pack
 * @param {object|null} [opts.diskMirror]   espejo en disco (escritorio)
 * @param {(e: {date: string}) => void} [opts.onTeamSaved]  se guardó el equipo de un día (puede llegar tarde)
 */
function withTimeout(promise, ms) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`sin respuesta en ${ms} ms`)), ms); }),
  ]).finally(() => clearTimeout(timer));
}

export function createHistoryRecorder({
  manifest,
  getEmulator,
  seedFor,
  loadSymbols,
  diskMirror = null,
  readTeam = readTeamFromEmulator,
  snapshotMemory = snapshotFromEmulator,
  now = () => Date.now(),
  retries = 5,
  retryMs = 1000,
  onTeamSaved = null,
  finalTimeoutMs = 3000,
}) {
  const content = manifest?.contentVersion || null;
  const reader = teamReaderFor(manifest);
  let enabled = false;
  let symbolsPromise = null;
  const capturing = new Map();

  function symbols() {
    symbolsPromise ??= Promise.resolve()
      .then(() => loadSymbols?.())
      .then((syms) => {
        // ROM que el launcher no conoce: se avisa en consola en vez de dejar turnos y rival en
        // null en silencio (rom-coverage.js; nunca lanza).
        warnRomCoverage(reader, syms, manifest?.name || manifest?.id || '');
        return syms;
      })
      .catch((err) => {
        console.warn('Historial: sin símbolos para leer el equipo', err);
        return null;
      });
    return symbolsPromise;
  }

  async function capture(date) {
    // Siempre el mismo emulador: si entre reintentos se cerró la partida y se abrió otra
    // (p. ej. una práctica del archivo), no se lee: ese equipo no es el del día.
    const emu = getEmulator();
    if (!emu) return null;
    const syms = await symbols();
    if (!syms) return null;
    for (let attempt = 0; attempt <= retries; attempt++) {
      if (getEmulator() !== emu) return null;
      let team = null;
      try {
        team = await readTeam(emu, { reader, symbols: syms, seed: seedFor(date) });
      } catch (err) {
        console.warn('Historial: no se pudo leer el equipo', err);
      }
      if (getEmulator() !== emu) return null; // cambió mientras se leía
      if (team) {
        attachTeam(date, team, 'rom', syms.romSha256 ?? null);
        try { onTeamSaved?.({ date }); } catch (err) { console.warn('Historial: aviso de equipo guardado', err); }
        return team;
      }
      if (attempt < retries) await sleep(retryMs);
    }
    return null;
  }

  // Final del combate ganado. La memoria se copia nada más llegar el resultado (el juego cierra
  // la partida poco después); el emparejamiento con el equipo se hace luego, cuando esté.
  async function captureFinal(date) {
    const emu = getEmulator();
    if (!emu) return null;
    const syms = await symbols();
    const layout = battleEndLayout(reader, syms);
    if (!layout || getEmulator() !== emu) return null;
    let mem;
    try {
      // Con tiempo límite: si el emulador se cierra a mitad del save state y este no responde,
      // la captura no debe quedarse colgada (bloquearía idle()).
      mem = await withTimeout(snapshotMemory(emu), finalTimeoutMs);
    } catch (err) {
      console.warn('Historial: no se pudo leer el final del combate', err);
      return null;
    }
    if (getEmulator() !== emu) return null;
    await capturing.get(date)?.catch(() => null);
    const team = loadHistory().days[date]?.team ?? null;
    let final = null;
    try {
      final = readBattleEndFromMemory(mem, layout, team);
    } catch (err) {
      console.warn('Historial: final del combate ilegible', err);
    }
    if (final) attachFinal(date, final);
    return final;
  }

  // Variante del rival: el equipo rival entra en la RAM al empezar el combate, quizá un poco
  // después del aviso; se reintenta como el equipo propio. Siempre el mismo emulador.
  async function captureRival(date) {
    const emu = getEmulator();
    if (!emu) return null;
    const syms = await symbols();
    const layout = rivalLayout(reader, syms);
    if (!layout) return null;
    for (let attempt = 0; attempt <= retries; attempt++) {
      if (getEmulator() !== emu) return null;
      let rival = null;
      try {
        const mem = await withTimeout(snapshotMemory(emu), finalTimeoutMs);
        if (getEmulator() !== emu) return null;
        rival = readRivalFromMemory(mem, layout);
      } catch (err) {
        console.warn('Historial: no se pudo leer el rival', err);
      }
      if (rival) {
        attachRival(date, rival, syms?.romSha256 ?? null);
        return rival;
      }
      if (attempt < retries) await sleep(retryMs);
    }
    return null;
  }

  function trackRival(date) {
    if (!enabled || !reader) return Promise.resolve(null);
    const key = `rival:${date}`;
    if (!capturing.has(key)) {
      const job = captureRival(date)
        .catch((err) => { console.warn('Historial: no se pudo guardar el rival', err); return null; })
        .finally(() => capturing.delete(key));
      capturing.set(key, job);
    }
    return capturing.get(key);
  }

  function trackFinal(date) {
    const key = `final:${date}`;
    if (!capturing.has(key)) {
      const job = captureFinal(date)
        .catch((err) => { console.warn('Historial: no se pudo guardar el final del combate', err); return null; })
        .finally(() => capturing.delete(key));
      capturing.set(key, job);
    }
    return capturing.get(key);
  }

  /** Lee el equipo de esa fecha una sola vez a la vez; las llamadas repetidas comparten la lectura. */
  function captureTeam(date) {
    if (!enabled || !reader) return Promise.resolve(null);
    if (!capturing.has(date)) {
      const job = capture(date)
        .catch((err) => { console.warn('Historial: no se pudo guardar el equipo', err); return null; })
        .finally(() => capturing.delete(date));
      capturing.set(date, job);
    }
    return capturing.get(date);
  }

  return {
    /** Carga el historial (local + disco) y migra el último día de stats. Antes de settleAbandonedGame. */
    async ready(stats) {
      try {
        configureHistory({ key: historyKeyFor(manifest), game: manifest.id, diskMirror });
        await hydrateHistoryFromDisk();
        // El día migrado puede ser de otra versión del pack: content queda sin saber.
        migrateHistoryFromStats(stats, { content: null });
        enabled = true;
      } catch (err) {
        enabled = false;
        console.warn('Historial desactivado en esta sesión', err);
      }
      return enabled;
    },

    onBattleStarted({ date }) {
      if (!enabled) return;
      const { history } = startBattle(date, { at: now(), content });
      captureTeam(date);
      // Solo si este combate es el intento del día (hay pendiente suyo): si la fecha ya tiene un
      // día (p. ej. importado de otro PC), la variante de aquí no es la de ese intento.
      if (history.pending?.date === date && !history.days[date]) trackRival(date);
    },

    onRecorded({ date, won, end, dayNumber, streak }) {
      if (!enabled) return;
      const { history, added } = recordBattleResult(date, { result: won ? 'won' : 'lost', end, at: now(), content, dayNumber, streak });
      // Respaldo: si el día se quedó sin equipo y aún hay partida, leerlo ahora.
      if (!history.days[date]?.team && end !== 'abandoned') captureTeam(date);
      if (added && !history.days[date]?.rival && end !== 'abandoned') trackRival(date);
      // Turnos y PS: solo de una victoria recién terminada en combate (no de días que se cierran
      // al volver a abrir el launcher, cuando ya no hay partida).
      if (won && end === 'battle' && history.days[date]?.result === 'won' && !history.days[date]?.final) trackFinal(date);
    },

    /**
     * Datos de la victoria para el ranking: espera (con tope, sin lanzar nunca) a las lecturas en
     * curso del equipo y del final de esa fecha, y devuelve { team, turns, aliveCount }.
     * Todo null si el historial está desactivado o el dato no está o no es fiable.
     */
    async winData(date, { timeoutMs = 5000 } = {}) {
      const empty = { team: null, turns: null, aliveCount: null };
      if (!enabled) return empty;
      let timer;
      try {
        const pending = [date, `final:${date}`].map((k) => capturing.get(k)).filter(Boolean);
        if (pending.length) {
          await Promise.race([
            Promise.allSettled(pending),
            new Promise((resolve) => { timer = setTimeout(resolve, timeoutMs); }),
          ]);
        }
        const day = loadHistory().days[date];
        if (!day) return empty;
        const ids = Array.isArray(day.team) ? day.team.map((m) => m?.id) : [];
        const team = ids.length === 6 && ids.every((n) => Number.isInteger(n) && n >= 1) ? ids : null;
        const turns = Number.isInteger(day.final?.turns) ? day.final.turns : null;
        let aliveCount = null;
        const hp = day.final?.hp;
        if (Array.isArray(hp) && hp.length && hp.every((m) => m && Number.isInteger(m.hp))) {
          aliveCount = hp.filter((m) => m.hp > 0).length;
        }
        return { team, turns, aliveCount };
      } catch (err) {
        console.warn('Historial: no se pudieron leer los datos de la victoria', err);
        return empty;
      } finally {
        clearTimeout(timer);
      }
    },

    /** Espera a que terminen las lecturas en curso, sin empezar ninguna (tests y cierre). */
    async idle() {
      while (capturing.size) await Promise.allSettled([...capturing.values()]);
    },
  };
}
