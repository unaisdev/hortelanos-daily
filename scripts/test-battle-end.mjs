#!/usr/bin/env node
/**
 * Unit tests for runner/battle-end.js (turnos y PS al ganar) y su paso por el historial:
 * esquema (`final` en el día), fusión, y el registrador conectado a daily.js, en los cuatro
 * dailies, con memoria y emulador simulados. La comprobación con combates reales está en
 * docs/PLAN-HISTORIAL.md (sección 12).
 * Run: node scripts/test-battle-end.mjs
 */

import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';

const store = new Map();
globalThis.localStorage = {
  getItem: (k) => (store.has(k) ? store.get(k) : null),
  setItem: (k, v) => { store.set(k, String(v)); },
  removeItem: (k) => { store.delete(k); },
  clear: () => { store.clear(); },
};
const quiet = console.warn;

const { battleEndLayout, finalHpFor, readBattleEndFromMemory, BATTLE_RESULTS_BY_ROM } = await import('../runner/battle-end.js');
const { teamReaderFor } = await import('../runner/history-team.js');
const { normalizeDay, normalizeHistory, completeFinal, mergeHistory, emptyHistory, addDay } = await import('../runner/history.js');
const daily = await import('../runner/daily.js');
const { createHistoryRecorder } = await import('../runner/history-recorder.js');
const { loadHistory } = await import('../runner/history-store.js');

let passed = 0;
let failed = 0;

async function test(name, fn) {
  store.clear();
  console.warn = () => {};
  try {
    await fn();
    passed += 1;
    console.log(`  ok  ${name}`);
  } catch (err) {
    failed += 1;
    console.error(`  FAIL ${name}`);
    console.error(err);
  } finally {
    console.warn = quiet;
  }
}

const gamesDir = new URL('../games/', import.meta.url);
const repoManifests = readdirSync(gamesDir, { withFileTypes: true })
  .filter((d) => d.isDirectory())
  .map((d) => JSON.parse(readFileSync(new URL(`${d.name}/game.manifest.json`, gamesDir), 'utf8')));
// Steven y Cintia con su pack publicado (formato de archivo declarado), como los instalados.
const manifests = repoManifests.map((m) => (m.protocolId === 'dailymax-conf-v1+status-v1'
  ? { ...m, contentVersion: '0.1.3', archive: { format: 'steven-expansion-v1', symbols: 'archive/symbols.json' } }
  : m));

// SHA de la ROM instalada de cada daily (archive/symbols.json de los packs comprobados).
const ROM_OF = {
  dailyred: '73ab3291d55e52bd5e55ae07d1dfcc921b530969a6ed375355ca3e63053e07ba',
  dailygold: '1b9ae55a8ce15982beb009ff384601a8c69d1bf62cd218b8799e57b445a60543',
  dailysteven: 'e17e37919fbd9b613b49e024ab4cac2aa62ac44ab2b6ca8bf3473c447d939ab5',
  dailycintia: '131961127d0a9963d831b9dd1fd6eb26056fecd7365548d2d8798d1a9799b929',
};
const PARTY = 0x02024284;

// struct Pokemon con identidad válida (cifrado real, suma de control) y cola sin cifrar.
const ORDERS = [
  'GAEM', 'GAME', 'GEAM', 'GEMA', 'GMAE', 'GMEA', 'AGEM', 'AGME', 'AEGM', 'AEMG', 'AMGE', 'AMEG',
  'EGAM', 'EGMA', 'EAGM', 'EAMG', 'EMGA', 'EMAG', 'MGAE', 'MGEA', 'MAGE', 'MAEG', 'MEGA', 'MEAG',
];
function encodeMon({ species, personality, otId = 0x1234ABCD, level = 100, hp, max }) {
  const plain = { G: new Uint8Array(12), A: new Uint8Array(12), E: new Uint8Array(12), M: new Uint8Array(12) };
  new DataView(plain.G.buffer).setUint16(0, species, true);
  const b = new Uint8Array(100);
  const v = new DataView(b.buffer);
  v.setUint32(0, personality, true);
  v.setUint32(4, otId, true);
  const secure = new Uint8Array(48);
  [...ORDERS[personality % 24]].forEach((letter, i) => secure.set(plain[letter], i * 12));
  const sv = new DataView(secure.buffer);
  let sum = 0;
  for (let i = 0; i < 48; i += 2) sum = (sum + sv.getUint16(i, true)) & 0xffff;
  v.setUint16(28, sum, true);
  const key = (personality ^ otId) >>> 0;
  for (let i = 0; i < 48; i += 4) v.setUint32(32 + i, (sv.getUint32(i, true) ^ key) >>> 0, true);
  b[0x54] = level;
  v.setUint16(0x56, hp, true);
  v.setUint16(0x58, max, true);
  return b;
}

const MONS = [
  { species: 56, personality: 0x9A3F0C17, max: 222 },
  { species: 248, personality: 0x00000005, max: 338 },
  { species: 72, personality: 0xFFFFFFFF, max: 220 },
  { species: 169, personality: 0x70000016, max: 310 },
  { species: 121, personality: 0x0BADF00D, max: 256 },
  { species: 212, personality: 0x55555555, max: 280 },
];
// El equipo guardado al empezar (orden original).
const TEAM = MONS.map((m) => ({ id: m.species, level: 100, item: false, moves: [1], personality: m.personality, otId: 0x1234ABCD, shiny: null }));

/** gPlayerParty en el orden dado (el combate lo cambia) con esos PS. */
function partyBytes(order, hps) {
  const party = new Uint8Array(600);
  order.forEach((idx, slot) => party.set(encodeMon({ ...MONS[idx], hp: hps[idx] }), slot * 100));
  return party;
}

function fakeMemory(regions) {
  return {
    read(addr, len) {
      for (const [base, bytes] of regions) {
        if (addr >= base && addr + len <= base + bytes.length) return bytes.subarray(addr - base, addr - base + len);
      }
      throw new Error(`fuera de la memoria simulada: ${addr.toString(16)}`);
    },
  };
}

function battleResults(turnOffset, { faint, counter }) {
  const b = new Uint8Array(0x40);
  b[0] = faint;
  b[turnOffset] = counter;
  return b;
}

const FULL = MONS.map((m) => m.max);

for (const manifest of manifests) {
  const game = manifest.id;
  const reader = teamReaderFor(manifest);
  const symbols = { gPlayerParty: PARTY, gPlayerPartyCount: PARTY - 4, romSha256: ROM_OF[game] };

  await test(`[${game}] hay dirección de gBattleResults para la ROM instalada`, () => {
    const layout = battleEndLayout(reader, symbols);
    assert.ok(layout, 'lector conocido');
    assert.equal(layout.party, PARTY);
    assert.ok(Number.isInteger(layout.battleResults), 'dirección comprobada en la tabla');
    assert.equal(layout.turnOffset, reader === 'steven-archive' ? 0x15 : 0x13);
  });

  await test(`[${game}] ROM desconocida: PS sí, turnos no (nunca se adivina la dirección)`, () => {
    const layout = battleEndLayout(reader, { ...symbols, romSha256: 'f'.repeat(64) });
    assert.equal(layout.battleResults, null);
    const hps = [0, 338, 120, 310, 256, 280];
    const mem = fakeMemory([[PARTY, partyBytes([0, 1, 2, 3, 4, 5], hps)]]);
    const final = readBattleEndFromMemory(mem, layout, TEAM);
    assert.equal(final.turns, null);
    assert.deepEqual(final.hp.map((x) => x.hp), hps);
  });

  await test(`[${game}] un pack futuro con gBattleResults en symbols.json manda sobre la tabla`, () => {
    const layout = battleEndLayout(reader, { ...symbols, gBattleResults: 0x03001000 });
    assert.equal(layout.battleResults, 0x03001000);
  });

  await test(`[${game}] victoria: turnos = contador + 1 y PS en el orden del equipo aunque el combate cambie el orden`, () => {
    const layout = battleEndLayout(reader, symbols);
    const hps = [0, 0, 57, 310, 256, 280];
    const mem = fakeMemory([
      [PARTY, partyBytes([3, 0, 1, 2, 4, 5], hps)],
      [layout.battleResults, battleResults(layout.turnOffset, { faint: 2, counter: 11 })],
    ]);
    const final = readBattleEndFromMemory(mem, layout, TEAM);
    assert.equal(final.turns, 12);
    assert.deepEqual(final.hp, hps.map((hp, i) => ({ hp, max: FULL[i] })));
  });

  await test(`[${game}] contador en su tope (255): turnos desconocidos`, () => {
    const layout = battleEndLayout(reader, symbols);
    const mem = fakeMemory([
      [PARTY, partyBytes([0, 1, 2, 3, 4, 5], FULL)],
      [layout.battleResults, battleResults(layout.turnOffset, { faint: 0, counter: 255 })],
    ]);
    assert.equal(readBattleEndFromMemory(mem, layout, TEAM).turns, null);
  });

  await test(`[${game}] los debilitados no cuadran con playerFaintCounter: no se guarda nada`, () => {
    const layout = battleEndLayout(reader, symbols);
    const mem = fakeMemory([
      [PARTY, partyBytes([0, 1, 2, 3, 4, 5], [0, 338, 220, 310, 256, 280])],
      [layout.battleResults, battleResults(layout.turnOffset, { faint: 3, counter: 4 })],
    ]);
    assert.equal(readBattleEndFromMemory(mem, layout, TEAM), null);
  });
}

await test('PS: un Pokémon sin personalidad o de otra especie queda en null, sin recolocar', () => {
  const party = partyBytes([0, 1, 2, 3, 4, 5], FULL);
  const team = TEAM.map((m, i) => (i === 1 ? { ...m, personality: null } : i === 2 ? { ...m, id: 999 } : m));
  const hp = finalHpFor(team, party);
  assert.equal(hp[1], null);
  assert.equal(hp[2], null);
  assert.deepEqual(hp[0], { hp: 222, max: 222 });
});

await test('PS: nivel distinto al del equipo guardado = no es ese Pokémon', () => {
  const party = partyBytes([0, 1, 2, 3, 4, 5], FULL);
  const team = TEAM.map((m, i) => (i === 0 ? { ...m, level: 50 } : m));
  assert.equal(finalHpFor(team, party)[0], null);
});

await test('PS: sin equipo guardado no hay PS (pero sí turnos)', () => {
  const layout = battleEndLayout('gen3-party', { gPlayerParty: PARTY, romSha256: ROM_OF.dailyred });
  const mem = fakeMemory([
    [PARTY, partyBytes([0, 1, 2, 3, 4, 5], FULL)],
    [layout.battleResults, battleResults(0x13, { faint: 0, counter: 2 })],
  ]);
  assert.deepEqual(readBattleEndFromMemory(mem, layout, null), { turns: 3, hp: null });
});

await test('lector desconocido (daily nuevo sin formato): sin lectura', () => {
  assert.equal(battleEndLayout(null, { gPlayerParty: PARTY }), null);
  assert.equal(battleEndLayout('gen3-party', {}), null, 'sin gPlayerParty');
});

await test('la tabla solo tiene SHA-256 válidos y direcciones de IWRAM', () => {
  for (const [sha, addr] of Object.entries(BATTLE_RESULTS_BY_ROM)) {
    assert.match(sha, /^[a-f0-9]{64}$/);
    assert.ok(addr >= 0x03000000 && addr < 0x03008000, sha);
  }
});

// --- esquema y fusión
const WON = { result: 'won', end: 'battle', at: 1, content: '1', rom: null, team: TEAM, teamSource: 'rom' };
const FINAL = { turns: 9, hp: FULL.map((max, i) => ({ hp: i ? max : 0, max })) };

await test('esquema: final se guarda en victorias y se limpia', () => {
  assert.deepEqual(normalizeDay({ ...WON, final: FINAL }).final, FINAL);
  assert.equal(normalizeDay({ ...WON, result: 'lost', final: FINAL }).final, undefined, 'nunca en derrotas');
  assert.equal(normalizeDay({ ...WON, final: { turns: 0, hp: null } }).final, undefined, 'turnos fuera de rango');
  assert.equal(normalizeDay({ ...WON, final: { turns: 300, hp: null } }).final, undefined);
  const short = normalizeDay({ ...WON, final: { turns: 4, hp: FINAL.hp.slice(1) } }).final;
  assert.deepEqual(short, { turns: 4, hp: null }, 'PS que no cuadran con el equipo se descartan');
  const bad = normalizeDay({ ...WON, final: { turns: 4, hp: FINAL.hp.map((x, i) => (i === 3 ? { hp: 9, max: 5 } : x)) } }).final;
  assert.equal(bad.hp[3], null, 'PS mayor que el máximo');
  assert.deepEqual(normalizeDay({ ...WON, team: null, teamSource: null, final: FINAL }).final, { turns: 9, hp: null }, 'sin equipo, solo turnos');
});

await test('esquema: un historial v2 sin final (lo ya guardado y lo migrado) sigue igual', () => {
  const raw = { v: 2, game: 'dailyred', days: { '2026-12-01': WON }, pending: null };
  const h = normalizeHistory(raw, 'dailyred');
  assert.equal('final' in h.days['2026-12-01'], false);
  assert.deepEqual(normalizeHistory(JSON.parse(JSON.stringify(h)), 'dailyred'), h);
});

await test('completeFinal: solo en victorias, sin sustituir uno ya guardado', () => {
  let h = addDay(emptyHistory('g'), '2026-12-01', WON).history;
  h = addDay(h, '2026-12-02', { ...WON, result: 'lost' }).history;
  const first = completeFinal(h, '2026-12-01', FINAL);
  assert.equal(first.changed, true);
  assert.deepEqual(first.history.days['2026-12-01'].final, FINAL);
  assert.equal(completeFinal(first.history, '2026-12-01', { turns: 2, hp: null }).changed, false);
  assert.equal(completeFinal(h, '2026-12-02', FINAL).changed, false, 'derrota');
  assert.equal(completeFinal(h, '2026-12-09', FINAL).changed, false, 'día inexistente');
});

await test('fusión: el final va con el intento que gana o con el equipo que se copia', () => {
  const mine = addDay(emptyHistory('g'), '2026-12-01', { ...WON, at: 5, final: FINAL }).history;
  const other = addDay(emptyHistory('g'), '2026-12-01', { ...WON, at: 9, final: { turns: 2, hp: null } }).history;
  assert.deepEqual(mergeHistory(other, mine).days['2026-12-01'].final, FINAL, 'el primer intento manda');
  const noTeam = addDay(emptyHistory('g'), '2026-12-01', { ...WON, at: 1, team: null, teamSource: null }).history;
  const merged = mergeHistory(noTeam, mine).days['2026-12-01'];
  assert.deepEqual(merged.team, TEAM);
  assert.deepEqual(merged.final, FINAL, 'se copia junto al equipo');
});

await test('fusión: el mismo combate guardado en dos copias completa el final que falte', () => {
  // Otro PC (misma hora de empezar) sí guardó el final; el de aquí no.
  const here = addDay(emptyHistory('g'), '2026-12-01', { ...WON, at: 5 }).history;
  const there = addDay(emptyHistory('g'), '2026-12-01', { ...WON, at: 5, final: FINAL }).history;
  assert.deepEqual(mergeHistory(here, there).days['2026-12-01'].final, FINAL);
  assert.deepEqual(mergeHistory(there, here).days['2026-12-01'].final, FINAL);
  // Intentos distintos (otra hora): el final del otro es de otro combate y no se copia.
  const later = addDay(emptyHistory('g'), '2026-12-01', { ...WON, at: 9, final: FINAL }).history;
  assert.equal(mergeHistory(here, later).days['2026-12-01'].final, undefined);
  // Mismo combate pero otro equipo guardado: solo los turnos.
  const otherTeam = TEAM.map((m, i) => (i === 0 ? { ...m, personality: (m.personality ^ 1) >>> 0 } : m));
  const there2 = addDay(emptyHistory('g'), '2026-12-01', { ...WON, at: 5, team: otherTeam, final: FINAL }).history;
  assert.deepEqual(mergeHistory(here, there2).days['2026-12-01'].final, { turns: FINAL.turns, hp: null });
});

await test('fusión: si el ganador solo tenía turnos y se copia el equipo del otro, llegan sus PS', () => {
  const noTeam = addDay(emptyHistory('g'), '2026-12-01', { ...WON, at: 1, team: null, teamSource: null, final: { turns: 7, hp: null } }).history;
  const full = addDay(emptyHistory('g'), '2026-12-01', { ...WON, at: 5, final: FINAL }).history;
  const merged = mergeHistory(noTeam, full).days['2026-12-01'];
  assert.deepEqual(merged.team, TEAM);
  assert.deepEqual(merged.final, FINAL);
  // Si el otro no tiene final, se conservan los turnos del ganador.
  const fullNoFinal = addDay(emptyHistory('g'), '2026-12-01', { ...WON, at: 5 }).history;
  assert.deepEqual(mergeHistory(noTeam, fullNoFinal).days['2026-12-01'].final, { turns: 7, hp: null });
});

// --- registrador conectado a daily.js
const DATE = '2026-12-12';
for (const manifest of manifests) {
  const game = manifest.id;
  const symbols = { gPlayerParty: PARTY, romSha256: ROM_OF[game] };
  const layout = battleEndLayout(teamReaderFor(manifest), symbols);
  const endMemory = (hps, counter, faint) => fakeMemory([
    [PARTY, partyBytes([2, 1, 0, 3, 4, 5], hps)],
    [layout.battleResults, battleResults(layout.turnOffset, { faint, counter })],
  ]);

  async function boot({ snapshots = 0, memory, emulator = {}, snapshotMemory = null, finalTimeoutMs } = {}) {
    const env = { emulator, snapshots };
    const recorder = createHistoryRecorder({
      manifest,
      getEmulator: () => { if (env.throwOnEmulator) throw new Error('getEmulator roto'); return env.emulator; },
      seedFor: (date) => daily.dailySeed(date),
      loadSymbols: async () => symbols,
      retries: 1,
      retryMs: 1,
      readTeam: async () => TEAM,
      snapshotMemory: snapshotMemory ?? (async () => { env.snapshots += 1; if (env.onSnapshot) env.onSnapshot(); return memory; }),
      ...(finalTimeoutMs ? { finalTimeoutMs } : {}),
    });
    daily.configureDaily({ statsKey: manifest.client.statsKey, seedPrefix: manifest.client.seedPrefix, onBattleStarted: recorder.onBattleStarted, onRecorded: recorder.onRecorded });
    const loaded = daily.loadStats();
    await recorder.ready(loaded);
    return { recorder, env, stats: daily.settleAbandonedGame(loaded) };
  }

  await test(`[${game}] victoria en combate: el día guarda turnos y PS al registrarse`, async () => {
    const hps = [0, 338, 220, 310, 0, 280];
    const { recorder, stats } = await boot({ memory: endMemory(hps, 6, 2) });
    daily.markBattleStarted(stats, DATE);
    await recorder.idle();
    daily.recordResult(stats, DATE, true);
    await recorder.idle();
    const day = loadHistory().days[DATE];
    assert.equal(day.final.turns, 7);
    assert.deepEqual(day.final.hp.map((x) => x.hp), hps);
  });

  await test(`[${game}] winData: espera al final en curso y devuelve equipo, turnos y vivos`, async () => {
    const hps = [0, 338, 220, 310, 0, 280];
    const { recorder, stats } = await boot({ memory: endMemory(hps, 6, 2) });
    daily.markBattleStarted(stats, DATE);
    await recorder.idle();
    daily.recordResult(stats, DATE, true);
    // Sin idle(): la lectura del final sigue en curso y winData la espera.
    const data = await recorder.winData(DATE);
    assert.deepEqual(data, { team: TEAM.map((m) => m.id), turns: 7, aliveCount: 4 });
  });

  await test(`[${game}] winData: sin final (memoria sin datos) solo da el equipo`, async () => {
    const { recorder, stats } = await boot({ memory: fakeMemory([]) });
    daily.markBattleStarted(stats, DATE);
    await recorder.idle();
    daily.recordResult(stats, DATE, true);
    assert.deepEqual(await recorder.winData(DATE), { team: TEAM.map((m) => m.id), turns: null, aliveCount: null });
  });

  await test(`[${game}] winData: PS parciales (alguno null) dan aliveCount null`, async () => {
    // Un Pokémon del grupo ilegible (bytes a cero) => su entrada de hp es null.
    const party = partyBytes([2, 1, 0, 3, 4, 5], FULL);
    party.fill(0, 100, 200);
    const memory = fakeMemory([
      [PARTY, party],
      [layout.battleResults, battleResults(layout.turnOffset, { faint: 0, counter: 3 })],
    ]);
    const { recorder, stats } = await boot({ memory });
    daily.markBattleStarted(stats, DATE);
    await recorder.idle();
    daily.recordResult(stats, DATE, true);
    await recorder.idle();
    assert.ok(loadHistory().days[DATE].final.hp.some((x) => x === null), 'hay un hp null');
    const data = await recorder.winData(DATE);
    assert.equal(data.aliveCount, null);
    assert.equal(data.turns, 4);
  });

  await test(`[${game}] winData: lectura colgada, el tope de tiempo evita que se cuelgue`, async () => {
    const { recorder, stats } = await boot({ snapshotMemory: () => new Promise(() => {}), finalTimeoutMs: 300 });
    daily.markBattleStarted(stats, DATE);
    await recorder.idle();
    daily.recordResult(stats, DATE, true);
    const t0 = Date.now();
    const data = await recorder.winData(DATE, { timeoutMs: 40 });
    assert.ok(Date.now() - t0 < 1000, 'no espera más del tope');
    assert.equal(data.turns, null);
    assert.equal(data.aliveCount, null);
  });

  await test(`[${game}] winData: fecha sin día devuelve todo null`, async () => {
    const { recorder } = await boot({ memory: endMemory(FULL, 3, 0) });
    assert.deepEqual(await recorder.winData('2026-01-01'), { team: null, turns: null, aliveCount: null });
  });

  await test(`[${game}] derrota, salir a medias y abandono: sin final y sin leer la memoria`, async () => {
    for (const [won, end] of [[false, 'battle'], [false, 'left'], [false, 'abandoned']]) {
      store.clear();
      const memory = endMemory(FULL, 1, 0);
      let resultReads = 0;
      const counted = { read(addr, len) { if (addr === layout.battleResults) resultReads += 1; return memory.read(addr, len); } };
      const { recorder, stats } = await boot({ memory: counted });
      daily.markBattleStarted(stats, DATE);
      await recorder.idle();
      daily.recordResult(stats, DATE, won, end);
      await recorder.idle();
      assert.equal(loadHistory().days[DATE].final, undefined, end);
      assert.equal(resultReads, 0, `${end}: no se leen turnos ni PS`);
    }
  });

  await test(`[${game}] si el emulador cambia mientras se lee, no se guarda (sería otra partida)`, async () => {
    const { recorder, stats, env } = await boot({ memory: endMemory(FULL, 3, 0) });
    daily.markBattleStarted(stats, DATE);
    await recorder.idle();
    env.onSnapshot = () => { env.emulator = { otra: true }; };
    daily.recordResult(stats, DATE, true);
    await recorder.idle();
    assert.equal(loadHistory().days[DATE].final, undefined);
  });

  await test(`[${game}] sin emulador (partida ya cerrada): sin final`, async () => {
    const { recorder, stats, env } = await boot({ memory: endMemory(FULL, 3, 0) });
    daily.markBattleStarted(stats, DATE);
    await recorder.idle();
    env.emulator = null;
    daily.recordResult(stats, DATE, true);
    await recorder.idle();
    assert.equal(loadHistory().days[DATE].final, undefined);
  });

  await test(`[${game}] save state colgado al cerrar el emulador: idle() termina y el día se guarda sin final`, async () => {
    const { recorder, stats } = await boot({ snapshotMemory: () => new Promise(() => {}), finalTimeoutMs: 30 });
    daily.markBattleStarted(stats, DATE);
    await recorder.idle();
    daily.recordResult(stats, DATE, true);
    const done = await Promise.race([recorder.idle().then(() => true), new Promise((r) => setTimeout(() => r(false), 1000))]);
    assert.equal(done, true, 'idle() no debe quedarse colgado');
    assert.equal(loadHistory().days[DATE].result, 'won');
    assert.equal(loadHistory().days[DATE].final, undefined);
  });

  await test(`[${game}] un error inesperado al guardar el final no deja un rechazo sin capturar`, async () => {
    const { recorder, stats, env } = await boot({ memory: endMemory(FULL, 3, 0) });
    daily.markBattleStarted(stats, DATE);
    await recorder.idle();
    env.onSnapshot = () => { env.throwOnEmulator = true; };
    let unhandled = 0;
    const onUnhandled = () => { unhandled += 1; };
    process.on('unhandledRejection', onUnhandled);
    const warn = console.warn; console.warn = () => {};
    try {
      // Sin llamar a idle(): en la app nadie espera la captura, así que nadie más maneja el error.
      daily.recordResult(stats, DATE, true);
      await new Promise((r) => setTimeout(r, 50));
      await recorder.idle();
    } finally {
      console.warn = warn;
      process.off('unhandledRejection', onUnhandled);
      env.throwOnEmulator = false;
    }
    assert.equal(unhandled, 0);
    assert.equal(loadHistory().days[DATE].result, 'won');
  });
}

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
