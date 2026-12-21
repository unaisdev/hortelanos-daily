import { Nostalgist } from './vendor/nostalgist.js';
import { loadGameFiles } from './game-files.js';
import { getProtocolAdapter } from './protocols/index.js';
import { DEFAULT_MODE, MODE_DAILY, MODE_LLORON, modeMatches, resolveModes } from './game-mode.js';
import { STATUS, attemptStatus, canPlay, canPublishToRanking, offersArchive } from './mode-state.js';
import { modePickerView } from './mode-picker.js';
import { checkGameCompat, getLauncherVersion } from './compat.js';
import {
  configureDaily, today, addDays, dailySeed, msUntilTomorrow, loadStats, hydrateStatsFromDisk,
  resultFor, currentStreaks, markBattleStarted, recordResult, settleAbandonedGame,
} from './daily.js';
import { createStatsDiskMirror } from '../shell/desktop.js';
import { previewTeamForSeed } from './team-preview.js';
import { createHistoryRecorder } from './history-recorder.js';
import { createCardTrigger } from './card-trigger.js';
import { historyKeyFor } from './history.js';
import { loadHistory, attachTeam } from './history-store.js';
import { hallOfFame } from './hall-of-fame.js';
import { cardModel, renderShareCard, downloadCard, CARD_W, CARD_H } from './share-card.js';
import { configureArchiveParty, loadArchiveParty, peekArchiveParty } from './archive-party.js';
import { STEVEN_ARCHIVE_FORMAT } from './steven-archive.js';
import { loadInstagram, loadInstagramDeclined } from '../shared/player-profile.js';
import {
  promptInstagramIfNeeded,
  rankingEnabled,
  submitWin,
} from '../shared/ranking-ui.js';

// Games built on the pokeemerald-expansion ROM (archive team read from RAM, no preview fallback).
const EXPANSION_GAMES = new Set(['dailysteven', 'dailycintia']);
const isExpansionGame = (id) => EXPANSION_GAMES.has(id);

const $ = (id) => document.getElementById(id);
const app = document.querySelector('.app');
const screen = $('screen');
const ui = {
  play: $('play'),
  modePicker: $('mode-picker'),
  retry: $('retry'),
  sound: $('sound'),
  soundControl: document.querySelector('.sound-control'),
  volumePanel: $('volume-panel'),
  volume: $('volume'),
  volumeValue: $('volume-value'),
  fullscreen: $('fullscreen'),
  wins: $('stat-wins'),
  losses: $('stat-losses'),
  winStreak: $('stat-win-streak'),
  dayStreak: $('stat-day-streak'),
  played: $('played'),
  playedResult: $('played-result'),
  playedNext: $('played-next'),
  practiceNote: $('practice-note'),
  loadingText: $('loading-text'),
  loadingDetail: $('loading-detail'),
  meter: $('meter'),
  errorText: $('error-text'),
  gameTitle: $('game-title'),
  bossSprite: $('boss-sprite'),
  archive: $('archive'),
  archiveDate: $('archive-date'),
  archivePreview: $('archive-preview'),
  archiveFight: $('archive-fight'),
  archiveStatus: $('archive-status'),
  archiveTeam: $('archive-team'),
  shareCard: $('share-card'),
  cardModal: $('card-modal'),
  cardPreview: $('card-modal-preview'),
  cardStatus: $('card-modal-status'),
  cardSave: $('card-modal-save'),
  cardClose: $('card-modal-close'),
};

const params = new URLSearchParams(location.search);
const gameId = params.get('game') || sessionStorage.getItem('hortelano:selected-game');
if (!gameId) location.replace('../shell/?from=game');

const session = {
  get(key) { try { return sessionStorage.getItem(key); } catch { return null; } },
  set(key, value) { try { sessionStorage.setItem(key, value); } catch { /* */ } },
};

let manifest = null;
let packBase = null;
let protocol = null;
let practiceSeed = null;
let archiveSeed = null;
const archiveIconBase = new URL('./archive/dailygold/', import.meta.url);
let stats = null;
let emu = null;
let readGame = null;
let pollTimer = null;
let runDate = null;
let battleSeen = false;
let runMode = DEFAULT_MODE; // modo que se pidió a la ROM en esta partida
let modeWarned = false;
let modes = [MODE_DAILY]; // modos que ofrece esta room (resolveModes); con uno solo no se muestra nada
let selectedMode = MODE_DAILY;
let otherModeStarted = false; // en modos distintos de daily: el combate ya se avisó al historial
let otherModeRecorded = false;
/** Grabador del historial (se crea en boot); lo usa publishWinIfNeeded para turnos, vivos y equipo. */
let historyRecorder = null;
let archiveAvailable = false; // el pack tiene archivo de días pasados (initArchive)
let simulating = false; // victoria simulada (dev/simulate.js): no publicar en el ranking
let volume = 25;
let starting = false;
let titleDate = null;
let PHASE;
let RESULT;

const audioContexts = [];
const volumeGains = [];
const NativeAudioContext = window.AudioContext;
if (NativeAudioContext) {
  window.AudioContext = class extends NativeAudioContext {
    constructor(...args) {
      super(...args);
      audioContexts.push(this);
      const realDestination = this.destination;
      const master = this.createGain();
      master.gain.value = volume / 100;
      master.connect(realDestination);
      Object.defineProperty(this, 'destination', {
        configurable: true,
        enumerable: true,
        get: () => master,
      });
      volumeGains.push(master);
    }
  };
}

function volumeKey() {
  return manifest?.client?.volumeKey || `hortelano:${gameId}:volume`;
}

function setState(state) {
  app.dataset.state = state;
  const playing = state === 'playing';
  ui.sound.disabled = !playing;
  if (ui.volume) ui.volume.disabled = !playing;
  ui.fullscreen.disabled = !playing || !document.fullscreenEnabled;
}

function applyVolume() {
  const gain = volume / 100;
  for (const node of volumeGains) {
    try { node.gain.value = gain; } catch { /* closed */ }
  }
}

function megabytes(n) {
  return (n / 1048576).toFixed(1);
}

function checkBrowser() {
  if (typeof WebAssembly !== 'object' || typeof DecompressionStream !== 'function') {
    throw new Error('Este navegador no puede ejecutar el juego. Usa Chrome, Edge, Firefox o Safari reciente.');
  }
}

function stopEmulator() {
  clearInterval(pollTimer);
  pollTimer = null;
  readGame = null;
  if (emu) {
    try { emu.exit(); } catch (err) { console.warn('Emulator exit failed', err); }
    emu = null;
  }
  for (const ctx of audioContexts.splice(0)) ctx.close().catch(() => {});
  volumeGains.length = 0;
}

function resultOf(status) {
  return status === STATUS.WON || status === STATUS.LOST ? status : null;
}

// Historial normalizado para leer estados; null si aún no está listo.
function readHistory() {
  try { return loadHistory(); } catch { return null; }
}

function statusFor(mode, date) {
  return attemptStatus({ mode, date, stats, history: mode === MODE_DAILY ? null : readHistory() });
}

function selectMode(mode) {
  if (starting || !modes.includes(mode) || mode === selectedMode) return;
  selectedMode = mode;
  renderTitle();
  applyArchiveVisibility();
}

// El archivo de días pasados y la práctica son solo del daily: con otro modo elegido no se ofrecen.
function applyArchiveVisibility() {
  if (!ui.archive) return;
  const mode = practiceSeed ? MODE_DAILY : selectedMode;
  const show = archiveAvailable && offersArchive(mode);
  const was = !ui.archive.hidden;
  ui.archive.hidden = !show;
  if (show && !was) {
    syncArchiveDateBounds();
    showArchivePreview();
  }
}

// Elegir modo: solo si la room tiene más de uno (y no en una práctica). Con uno solo no se pinta nada.
function renderModePicker() {
  const view = practiceSeed ? null : modePickerView({
    modes,
    selected: selectedMode,
    statuses: Object.fromEntries(modes.map((m) => [m, statusFor(m, titleDate)])),
  });
  ui.modePicker.hidden = !view;
  if (!view) {
    ui.modePicker.replaceChildren();
    return;
  }
  ui.modePicker.replaceChildren(...view.map((opt) => {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'mode-option';
    button.dataset.mode = opt.mode;
    button.dataset.state = opt.state;
    button.setAttribute('role', 'radio');
    button.setAttribute('aria-checked', String(opt.selected));
    const name = document.createElement('span');
    name.className = 'mode-name';
    name.textContent = opt.label;
    const state = document.createElement('span');
    state.className = 'mode-state';
    state.textContent = opt.stateText;
    const blurb = document.createElement('span');
    blurb.className = 'mode-blurb';
    blurb.textContent = opt.blurb;
    button.append(name, state, blurb);
    button.addEventListener('click', (event) => { event.preventDefault(); button.blur(); selectMode(opt.mode); });
    return button;
  }));
}

function renderTitle() {
  titleDate = today();
  const { winStreak, dayStreak } = currentStreaks(stats, titleDate);
  ui.wins.textContent = stats.wins;
  ui.losses.textContent = stats.losses;
  ui.winStreak.textContent = winStreak;
  ui.dayStreak.textContent = dayStreak;

  const boss = manifest.client.bossLabel;
  const mode = practiceSeed ? MODE_DAILY : selectedMode; // la práctica es siempre daily
  const status = practiceSeed ? STATUS.FREE : statusFor(mode, titleDate);
  // Daily: las stats de siempre. Otros modos: su intento del historial.
  const result = practiceSeed ? null : (mode === MODE_DAILY ? resultFor(stats, titleDate) : resultOf(status));
  renderModePicker();
  ui.play.hidden = Boolean(result) || !canPlay(mode, status);
  ui.played.hidden = !ui.play.hidden;
  ui.practiceNote.hidden = !practiceSeed;
  if (!ui.played.hidden) {
    const label = mode === MODE_DAILY ? '' : ' en modo llorón';
    if (!result) ui.playedResult.textContent = `Tu intento${label} está en curso.`;
    else if (mode === MODE_DAILY) ui.playedResult.textContent = result === 'won' ? `¡Hoy has derrotado a ${boss}!` : `${boss} ha ganado hoy.`;
    else ui.playedResult.textContent = result === 'won' ? `¡Hoy has derrotado a ${boss}${label}!` : `${boss} ha ganado hoy${label}.`;
  }
  // Tarjeta para compartir: solo si hoy es una victoria con equipo guardado.
  ui.shareCard.hidden = !(result === 'won' && todayCardEntry());
  updateCountdown();
}

// --- Tarjeta para compartir (paso 10b): aparece al ganar y se puede volver a abrir.

let cardCanvas = null;
let cardFile = null;

function todayCardEntry(mode = practiceSeed ? MODE_DAILY : selectedMode) {
  if (practiceSeed || !manifest) return null;
  try {
    const hof = hallOfFame(loadHistory(), manifest, stats, { mode });
    return hof.entries.find((e) => e.date === titleDate && e.team) ?? null;
  } catch {
    return null;
  }
}

async function openShareCard(mode) {
  const entry = todayCardEntry(mode);
  if (!entry) return;
  const model = cardModel(entry, {
    game: { id: manifest.id, name: manifest.name, boss: manifest.client.bossLabel },
    instagram: loadInstagram(),
  });
  if (!model) return;
  ui.cardPreview.replaceChildren();
  ui.cardStatus.textContent = 'Dibujando…';
  ui.cardSave.disabled = true;
  if (!ui.cardModal.open) ui.cardModal.showModal();
  try {
    cardCanvas = await renderShareCard(model, { doc: document, resolveUrl: (path) => new URL(path, import.meta.url).href });
    cardFile = model.filename;
    cardCanvas.className = 'card-modal-canvas';
    cardCanvas.style.width = `${CARD_W}px`;
    cardCanvas.style.height = `${CARD_H}px`;
    ui.cardPreview.replaceChildren(cardCanvas);
    ui.cardStatus.textContent = '';
    ui.cardSave.disabled = false;
  } catch (err) {
    ui.cardStatus.textContent = `No se pudo dibujar la tarjeta: ${err?.message || err}`;
  }
}

const cardTrigger = createCardTrigger({
  // La tarjeta que se abre sola es siempre la del daily (la de lloron solo con su botón).
  open: () => { void openShareCard(MODE_DAILY); },
  hasEntry: () => Boolean(todayCardEntry(MODE_DAILY)),
  isTitle: () => app.dataset.state === 'title',
  refresh: () => renderTitle(),
});

let winSubmitPending = null;

/** Publish win to shared ranking (UI lives in the launcher only). */
async function publishWinIfNeeded(date, won) {
  // El ranking solo recibe victorias del daily: lloron nunca (ni /win ni nada del ranking-api).
  if (!canPublishToRanking({ won, mode: runMode, practice: Boolean(practiceSeed), simulating }) || !gameId) return;
  if (isExpansionGame(gameId)) {
    if (date !== today() || (loadInstagramDeclined() && !loadInstagram())) return;
  }
  if (!(await rankingEnabled(gameId))) return;
  if (winSubmitPending === date) return;
  winSubmitPending = date;
  try {
    const handle = await promptInstagramIfNeeded();
    if (!handle || (isExpansionGame(gameId) && date !== today())) return;
    // Turnos, vivos y equipo (opcionales): si algo falla, la victoria se envía igualmente sin ellos.
    let extra = {};
    try {
      extra = (await historyRecorder?.winData(date)) ?? {};
    } catch { extra = {}; }
    await submitWin({
      gameId,
      playDate: date,
      seed: dailySeed(date),
      instagram: handle,
      turns: extra.turns,
      aliveCount: extra.aliveCount,
      team: extra.team,
    });
  } catch (err) {
    console.warn('ranking submit failed', err);
  }
}

function formatTime(ms) {
  const total = Math.max(0, Math.ceil(ms / 1000));
  const pad = (n) => String(n).padStart(2, '0');
  return `${pad(Math.floor(total / 3600))}:${pad(Math.floor(total / 60) % 60)}:${pad(total % 60)}`;
}

function updateCountdown() {
  if (titleDate !== today()) {
    renderTitle();
    if (archiveEnabled()) {
      syncArchiveDateBounds();
      showArchivePreview();
    }
    return;
  }
  if (!ui.played.hidden) ui.playedNext.textContent = `Próximo combate en ${formatTime(msUntilTomorrow())}`;
}
setInterval(() => {
  if (app.dataset.state === 'title') updateCountdown();
}, 1000);

async function startRun() {
  if (starting) return;
  starting = true;
  try {
    checkBrowser();
    stopEmulator();
    setState('loading');
    ui.loadingText.textContent = 'Descargando el juego';
    ui.loadingDetail.textContent = '';
    const files = await loadGameFiles(packBase, manifest.rom.path, (loaded, total) => {
      ui.meter.style.width = total ? `${Math.min(100, (loaded / total) * 100)}%` : '50%';
      ui.loadingDetail.textContent = total
        ? `${megabytes(loaded)} of ${megabytes(total)} MB`
        : `${megabytes(loaded)} MB`;
    });

    runDate = today();
    stats = loadStats();
    runMode = practiceSeed ? MODE_DAILY : selectedMode;
    if (!practiceSeed && !canPlay(runMode, statusFor(runMode, runDate))) {
      renderTitle();
      setState('title');
      return;
    }
    const seed = practiceSeed ?? dailySeed(runDate);
    const rom = practiceSeed
      ? protocol.injectConfig(files.rom, { seed })
      : protocol.injectConfig(files.rom, {
        seed,
        wins: stats.wins,
        battles: stats.wins + stats.losses,
        daily: true,
        mode: runMode,
      });

    ui.loadingText.textContent = 'Iniciando el emulador';
    ui.loadingDetail.textContent = '';
    ui.meter.style.width = '100%';

    const canvas = document.createElement('canvas');
    canvas.className = 'game-canvas';
    screen.prepend(canvas);
    emu = await Nostalgist.launch({
      core: 'mgba',
      element: canvas,
      size: { width: 720, height: 480 },
      rom: { fileName: `${manifest.id}.gba`, fileContent: new Blob([rom]) },
      resolveCoreJs: () => files.coreJs,
      resolveCoreWasm: () => files.coreWasm,
      retroarchConfig: {
        audio_mute_enable: false,
        audio_volume: 0,
        savestate_file_compression: false,
        savestate_thumbnail_enable: false,
        input_player1_a: 'x',
        input_player1_b: 'z',
        input_player1_start: 'enter',
        input_player1_select: 'rshift',
        input_player1_up: 'up',
        input_player1_down: 'down',
        input_player1_left: 'left',
        input_player1_right: 'right',
      },
    });

    readGame = protocol.createGameLink(emu, seed);
    battleSeen = false;
    modeWarned = false;
    otherModeStarted = false;
    otherModeRecorded = false;
    pollTimer = setInterval(watchGame, 500);
    setState('playing');
    applyVolume();
    showVolume();
  } catch (err) {
    console.error(err);
    stopEmulator();
    const hint = err instanceof TypeError ? ' Comprueba tu conexión e inténtalo de nuevo.' : '';
    ui.errorText.textContent = `${err?.message || err}${hint}`;
    setState('error');
  } finally {
    starting = false;
  }
}

function watchGame() {
  let status;
  try { status = readGame?.(); } catch { return; }
  if (!status) return;
  if (practiceSeed) {
    if (isExpansionGame(gameId) && status.phase === PHASE.FINISHED) {
      practiceSeed = null;
      const url = new URL(location.href);
      url.searchParams.delete('seed');
      history.replaceState(null, '', url);
      cardTrigger.practiceEnded();
      endDailyGame(1000);
    }
    return;
  }
  // La ROM escribe el modo que ha usado. Si no es el que se pidió, el resultado no vale para
  // este historial ni para las stats: se avisa una vez y no se registra nada.
  if (!modeMatches(runMode, status.mode)) {
    if (!modeWarned) {
      modeWarned = true;
      console.warn(`La ROM ha usado otro modo (${status.mode}) que el pedido (${runMode}); el resultado no se registra.`);
    }
    if (status.phase === PHASE.FINISHED) endDailyGame(1000);
    return;
  }
  if (runMode !== MODE_DAILY) {
    watchOtherMode(status);
    return;
  }
  if (status.phase >= PHASE.BATTLE) {
    battleSeen = true;
    markBattleStarted(stats, runDate);
  } else if (battleSeen && status.result === RESULT.NONE) {
    recordResult(stats, runDate, false, 'left');
    endDailyGame(0);
    return;
  }
  if (status.result !== RESULT.NONE) {
    const won = status.result === RESULT.WON;
    const before = resultFor(stats, runDate);
    recordResult(stats, runDate, won);
    if (!before && won) {
      cardTrigger.dailyWon(runDate);
      publishWinIfNeeded(runDate, true);
    }
  }
  if (status.phase === PHASE.FINISHED) endDailyGame(1000);
}

// Modos distintos de daily (lloron): solo el historial. No tocan stats, rachas ni ranking.
function watchOtherMode(status) {
  if (status.phase >= PHASE.BATTLE) {
    battleSeen = true;
    if (!otherModeStarted) {
      otherModeStarted = true;
      historyRecorder?.onBattleStarted({ date: runDate, mode: runMode });
    }
  } else if (battleSeen && status.result === RESULT.NONE) {
    if (!otherModeRecorded) {
      otherModeRecorded = true;
      historyRecorder?.onRecorded({ date: runDate, mode: runMode, won: false, end: 'left' });
    }
    endDailyGame(0);
    return;
  }
  if (status.result !== RESULT.NONE && !otherModeRecorded) {
    otherModeRecorded = true;
    historyRecorder?.onRecorded({ date: runDate, mode: runMode, won: status.result === RESULT.WON, end: 'battle' });
  }
  if (status.phase === PHASE.FINISHED) endDailyGame(1000);
}

function endDailyGame(delayMs) {
  clearInterval(pollTimer);
  pollTimer = null;
  setTimeout(() => {
    stopEmulator();
    renderTitle();
    setState('title');
    cardTrigger.titleShown(titleDate);
  }, delayMs);
}

function onClick(button, handler) {
  if (!button) return;
  button.addEventListener('click', (event) => {
    event.preventDefault();
    button.blur();
    Promise.resolve()
      .then(() => handler())
      .catch((err) => {
        console.error(err);
        ui.errorText.textContent = err?.message || String(err);
        setState('error');
      });
  });
}

onClick(ui.play, startRun);
onClick(ui.retry, startRun);

function archiveEnabled() {
  return Boolean(ui.archive && !ui.archive.hidden);
}

function latestArchiveDate() {
  return addDays(today(), -1);
}

function selectedArchiveDate() {
  const value = ui.archiveDate?.value;
  if (!value || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  if (value > latestArchiveDate()) return null;
  return value;
}

function syncArchiveDateBounds() {
  if (!ui.archiveDate) return;
  const latest = latestArchiveDate();
  ui.archiveDate.max = latest;
  if (!ui.archiveDate.value || ui.archiveDate.value > latest) ui.archiveDate.value = latest;
}

function archiveTip(mon) {
  const tip = document.createElement('div');
  tip.className = 'archive-tip';
  tip.setAttribute('role', 'tooltip');

  const title = document.createElement('p');
  title.className = 'archive-tip-title';
  title.textContent = `${mon.name}${mon.shiny ? ' ✦' : ''}`;
  tip.appendChild(title);

  const meta = document.createElement('p');
  meta.className = 'archive-tip-meta';
  meta.textContent = `Nv. ${mon.level} · ${mon.nature} · ${mon.ability} · ${mon.heldItem}`;
  tip.appendChild(meta);

  const tipStats = document.createElement('dl');
  tipStats.className = 'archive-tip-stats';
  mon.statLabels.forEach((label, i) => {
    const dt = document.createElement('dt');
    dt.textContent = label;
    const dd = document.createElement('dd');
    dd.textContent = String(mon.stats[i]);
    tipStats.append(dt, dd);
  });
  tip.appendChild(tipStats);

  const moves = document.createElement('ol');
  moves.className = 'archive-tip-moves';
  for (const move of mon.moves) {
    const li = document.createElement('li');
    li.textContent = `${move.name} (${move.pp} PP)`;
    moves.appendChild(li);
  }
  tip.appendChild(moves);

  const ivs = document.createElement('p');
  ivs.className = 'archive-tip-ivs';
  ivs.textContent = `IV ${mon.ivs.join('/')} · EV ${mon.evs.join('/')}`;
  tip.appendChild(ivs);
  return tip;
}

function archiveSpriteFallback() {
  const placeholder = document.createElement('span');
  placeholder.className = 'archive-mon-sprite archive-mon-sprite-placeholder';
  placeholder.setAttribute('role', 'img');
  placeholder.setAttribute('aria-label', 'Icono no disponible');
  placeholder.title = 'Icono no disponible';
  placeholder.textContent = '—';
  return placeholder;
}

function renderArchiveTeam(party) {
  const isSteven = isExpansionGame(gameId);
  const legendaryIds = new Set(isSteven
    ? []
    : previewTeamForSeed(archiveSeed, gameId).filter((m) => m.legendary).map((m) => m.id));
  ui.archiveTeam.hidden = false;
  ui.archiveTeam.replaceChildren(...party.map((mon) => {
    const li = document.createElement('li');
    li.className = 'archive-mon';
    li.tabIndex = 0;
    if (legendaryIds.has(mon.species)) li.classList.add('is-legendary');
    if (mon.shiny) li.classList.add('is-shiny');

    const iconId = isSteven ? mon.archiveIconId ?? null : mon.species;
    const spriteUrl = iconId !== null
      ? new URL(`icons/${iconId}.png`, archiveIconBase).href
      : isSteven && mon.archiveFrontPath ? new URL(mon.archiveFrontPath, import.meta.url).href : null;
    if (spriteUrl === null) {
      li.appendChild(archiveSpriteFallback());
    } else {
      const img = document.createElement('img');
      img.className = 'archive-mon-sprite';
      img.width = 64;
      img.height = 64;
      img.alt = mon.name;
      img.loading = 'lazy';
      img.decoding = 'async';
      if (isSteven) img.addEventListener('error', () => img.replaceWith(archiveSpriteFallback()), { once: true });
      img.src = spriteUrl;
      li.appendChild(img);
    }

    const name = document.createElement('span');
    name.className = 'archive-mon-name';
    name.textContent = mon.name;

    li.append(name, archiveTip(mon));
    if (legendaryIds.has(mon.species)) {
      const tag = document.createElement('span');
      tag.className = 'archive-mon-tag';
      tag.textContent = 'Legendario';
      li.appendChild(tag);
    }
    return li;
  }));
}

let archiveRequest = 0;

async function showArchivePreview() {
  if (!archiveEnabled()) return;
  const date = selectedArchiveDate();
  const requestId = ++archiveRequest;
  if (!date) {
    archiveSeed = null;
    ui.archiveFight.disabled = true;
    ui.archiveTeam.hidden = true;
    ui.archiveStatus.hidden = false;
    ui.archiveStatus.textContent = 'Elige una fecha hasta ayer. El equipo de hoy solo está en el emulador.';
    return;
  }

  archiveSeed = dailySeed(date);
  ui.archiveFight.disabled = true;
  ui.archiveStatus.hidden = false;

  const statusText = `Equipo del ${date} · práctica (no cuenta para el diario). Pasa el ratón por un Pokémon para ver el summary.`;
  const cached = peekArchiveParty(archiveSeed);
  if (cached) {
    renderArchiveTeam(cached);
    ui.archiveFight.disabled = false;
    ui.archiveStatus.textContent = statusText;
    return;
  }

  ui.archiveTeam.hidden = true;
  ui.archiveStatus.textContent = 'Generando el equipo en la ROM…';
  ui.archivePreview.disabled = true;
  try {
    const party = await loadArchiveParty(archiveSeed);
    if (requestId !== archiveRequest) return;
    renderArchiveTeam(party);
    ui.archiveFight.disabled = false;
    ui.archiveStatus.textContent = statusText;
  } catch (err) {
    if (requestId !== archiveRequest) return;
    console.error(err);
    if (isExpansionGame(gameId)) {
      ui.archiveStatus.textContent = `No se pudo recuperar el equipo. ${err?.message || err}`;
      return;
    }
    const speciesOnly = previewTeamForSeed(archiveSeed, gameId).map((m) => ({
      species: m.id,
      name: m.name,
      level: 100,
      nature: '—',
      ability: '—',
      heldItem: '—',
      stats: [0, 0, 0, 0, 0, 0],
      statLabels: ['PS', 'Ataque', 'Defensa', 'Velocidad', 'At. Esp.', 'Def. Esp.'],
      moves: [],
      ivs: [],
      evs: [],
      shiny: false,
    }));
    renderArchiveTeam(speciesOnly);
    ui.archiveFight.disabled = false;
    ui.archiveStatus.textContent = `No se pudo leer el summary completo (${err?.message || err}). Mostrando especies.`;
  } finally {
    if (requestId === archiveRequest) ui.archivePreview.disabled = false;
  }
}

function fightArchiveTeam() {
  if (!archiveSeed || starting || !offersArchive(selectedMode)) return;
  practiceSeed = archiveSeed;
  const url = new URL(location.href);
  url.searchParams.set('seed', String(practiceSeed));
  history.replaceState(null, '', url);
  renderTitle();
  startRun();
}

// RAM addresses of the party (gPlayerParty…) depend on the exact ROM build, so
// they must travel with the ROM: packs declare their own in manifest.archive.symbols.
// runner/archive/<game>/symbols.json is only a fallback for packs that predate it
// (it matches the ROM bundled with the launcher).
async function findArchiveSymbols() {
  const candidates = [];
  if (manifest?.archive?.symbols) candidates.push(new URL(manifest.archive.symbols, packBase));
  if (!isExpansionGame(gameId)) candidates.push(new URL(`./archive/${gameId}/symbols.json`, import.meta.url));
  for (const url of candidates) {
    try {
      const res = await fetch(url);
      if (res.ok) return url;
    } catch { /* try the next one */ }
  }
  return null;
}

async function initArchive() {
  if (!ui.archive) return;
  const isSteven = isExpansionGame(gameId);
  if (isSteven && manifest?.archive?.format !== STEVEN_ARCHIVE_FORMAT) return;
  try {
    const symbolsUrl = await findArchiveSymbols();
    if (!symbolsUrl) throw new Error('sin archive');
    configureArchiveParty({
      format: manifest.archive?.format,
      symbolsUrl: symbolsUrl.href,
      loadFiles: () => loadGameFiles(packBase, manifest.rom.path),
      injectConfig: (rom, opts) => protocol.injectConfig(rom, opts),
      createGameLink: (emulator, seed) => protocol.createGameLink(emulator, seed),
      romFileName: `${manifest.id}.gba`,
      cacheKey: `hortelano:${gameId}:archive-party-v2`,
    });
    archiveAvailable = true;
    ui.archive.hidden = !offersArchive(selectedMode);
    syncArchiveDateBounds();
    ui.archiveDate.addEventListener('change', () => { showArchivePreview(); });
    onClick(ui.archivePreview, () => { showArchivePreview(); });
    onClick(ui.archiveFight, fightArchiveTeam);
    showArchivePreview();
  } catch {
    archiveAvailable = false;
    ui.archive.hidden = true;
  }
}

ui.volume?.addEventListener('input', () => {
  volume = Number(ui.volume.value);
  session.set(volumeKey(), String(volume));
  if (manifest?.client?.mutedKey) {
    session.set(manifest.client.mutedKey, volume <= 0 ? '1' : '0');
  }
  showVolume();
  applyVolume();
});

if (ui.soundControl) {
  ui.soundControl.addEventListener('mouseenter', () => {
    if (!ui.sound.disabled) ui.sound.setAttribute('aria-expanded', 'true');
  });
  ui.soundControl.addEventListener('mouseleave', () => {
    ui.sound.setAttribute('aria-expanded', 'false');
  });
}

function showVolume() {
  const silent = volume <= 0;
  if (ui.volume) ui.volume.value = String(volume);
  if (ui.volumeValue) ui.volumeValue.textContent = String(volume);
  ui.sound.setAttribute('aria-pressed', String(silent));
  const on = ui.sound.querySelector('.icon-sound-on');
  const off = ui.sound.querySelector('.icon-sound-off');
  if (on) on.hidden = silent;
  if (off) off.hidden = !silent;
}

function showFullscreen() {
  const active = Boolean(document.fullscreenElement);
  ui.fullscreen.setAttribute('aria-label', active ? 'Salir de pantalla completa' : 'Pantalla completa');
  const enter = ui.fullscreen.querySelector('.icon-fs-enter');
  const exit = ui.fullscreen.querySelector('.icon-fs-exit');
  if (enter) enter.hidden = active;
  if (exit) exit.hidden = !active;
}

onClick(ui.fullscreen, () => {
  if (document.fullscreenElement) document.exitFullscreen();
  else $('console').requestFullscreen().catch(() => {});
});

document.addEventListener('fullscreenchange', showFullscreen);

onClick(ui.shareCard, () => void openShareCard());
onClick(ui.cardClose, () => ui.cardModal.close());
onClick(ui.cardSave, async () => {
  if (!cardCanvas || !cardFile) return;
  try {
    await downloadCard(cardCanvas, cardFile);
    ui.cardStatus.textContent = `Guardada: ${cardFile}.`;
  } catch (err) {
    ui.cardStatus.textContent = `No se pudo guardar: ${err?.message || err}`;
  }
});

window.addEventListener('keydown', (event) => {
  if (app.dataset.state === 'playing' && ['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', ' '].includes(event.key)) {
    event.preventDefault();
  }
});

document.addEventListener('visibilitychange', () => {
  if (!emu) return;
  if (document.hidden) emu.pause();
  else emu.resume();
});

function resumeAudio() {
  for (const ctx of audioContexts) {
    if (ctx.state === 'suspended') ctx.resume().catch(() => {});
  }
  applyVolume();
}
window.addEventListener('pointerdown', resumeAudio);
window.addEventListener('keydown', resumeAudio);

for (const button of document.querySelectorAll('[data-button]')) {
  const release = () => {
    if (!button.classList.contains('is-down')) return;
    button.classList.remove('is-down');
    emu?.pressUp(button.dataset.button);
  };
  button.addEventListener('pointerdown', (event) => {
    event.preventDefault();
    button.setPointerCapture(event.pointerId);
    button.classList.add('is-down');
    emu?.pressDown(button.dataset.button);
  });
  button.addEventListener('pointerup', release);
  button.addEventListener('pointercancel', release);
  button.addEventListener('lostpointercapture', release);
}

const dpad = document.querySelector('.dpad');
let heldDirection = null;

function setDirection(next) {
  if (next === heldDirection) return;
  if (heldDirection) emu?.pressUp(heldDirection);
  if (next) emu?.pressDown(next);
  heldDirection = next;
  dpad.dataset.dir = next ?? '';
}

function directionAt(event) {
  const box = dpad.getBoundingClientRect();
  const dx = event.clientX - (box.left + box.width / 2);
  const dy = event.clientY - (box.top + box.height / 2);
  if (Math.hypot(dx, dy) < box.width * 0.12) return null;
  if (Math.abs(dx) > Math.abs(dy)) return dx > 0 ? 'right' : 'left';
  return dy > 0 ? 'down' : 'up';
}

dpad.addEventListener('pointerdown', (event) => {
  event.preventDefault();
  dpad.setPointerCapture(event.pointerId);
  setDirection(directionAt(event));
});
dpad.addEventListener('pointermove', (event) => {
  if (dpad.hasPointerCapture(event.pointerId)) setDirection(directionAt(event));
});
dpad.addEventListener('pointerup', () => setDirection(null));
dpad.addEventListener('pointercancel', () => setDirection(null));

async function boot() {
  packBase = new URL(`../games/${gameId}/`, import.meta.url).href;
  const res = await fetch(new URL('game.manifest.json', packBase));
  if (!res.ok) throw new Error(`No se encontró el pack «${gameId}».`);
  manifest = await res.json();

  const compat = checkGameCompat(manifest, await getLauncherVersion());
  if (!compat.ok) {
    ui.gameTitle.textContent = manifest.name || gameId;
    ui.errorText.textContent = compat.message;
    setState('error');
    ui.retry.hidden = true;
    return;
  }

  protocol = getProtocolAdapter(manifest.protocolId);
  PHASE = protocol.PHASE;
  RESULT = protocol.RESULT;
  practiceSeed = protocol.parseSeed(params.get('seed'));
  // Modos de la room: solo los que declara el manifiesto (más ?modes=lloron en desarrollo).
  // El menú abre la room sin ese parámetro: en desarrollo se recuerda durante la sesión de la pestaña.
  let modesSearch = location.search;
  if (['127.0.0.1', 'localhost'].includes(location.hostname)) {
    try {
      if (params.has('modes')) sessionStorage.setItem('dev-modes', params.get('modes'));
      else if (sessionStorage.getItem('dev-modes')) modesSearch = `?modes=${encodeURIComponent(sessionStorage.getItem('dev-modes'))}`;
    } catch { /* sin sessionStorage: solo vale el parámetro de la URL */ }
  }
  modes = resolveModes(manifest, { search: modesSearch, hostname: location.hostname });
  selectedMode = MODE_DAILY;

  const diskMirror = await createStatsDiskMirror(manifest.client.statsKey);
  // Historial por día: misma clave base que stats (hortelano:<juego>:history) y mismo espejo.
  const history = historyRecorder = createHistoryRecorder({
    manifest,
    getEmulator: () => emu,
    seedFor: (date) => dailySeed(date),
    loadSymbols: async () => {
      const url = await findArchiveSymbols();
      if (!url) return null;
      const res = await fetch(url);
      return res.ok ? res.json() : null;
    },
    diskMirror: await createStatsDiskMirror(historyKeyFor(manifest)),
    onTeamSaved: ({ date }) => { if (date === titleDate) cardTrigger.teamSaved(date); },
  });
  historyRecorder = history;
  configureDaily({
    statsKey: manifest.client.statsKey,
    seedPrefix: manifest.client.seedPrefix,
    diskMirror,
    onBattleStarted: history.onBattleStarted,
    onRecorded: history.onRecorded,
  });

  const savedVolume = Number(session.get(volumeKey()));
  if (Number.isFinite(savedVolume) && savedVolume >= 0 && savedVolume <= 100) {
    volume = savedVolume;
  } else if (session.get(manifest.client.mutedKey) === '1') {
    volume = 0;
  } else {
    volume = 25;
  }

  const loadedStats = await hydrateStatsFromDisk();
  // Antes de settleAbandonedGame: así una partida abandonada se guarda con el equipo
  // que se leyó al empezar el combate.
  await history.ready(loadedStats);
  stats = settleAbandonedGame(loadedStats);
  // Una partida de lloron dejada a medias también gasta el intento de ese modo ese día.
  history.settleAbandoned(MODE_LLORON);

  ui.gameTitle.textContent = manifest.name;
  document.title = `${manifest.name} · Hortelano's Daily`;
  ui.bossSprite.src = new URL(manifest.client.titleAsset, packBase).href;
  ui.bossSprite.alt = manifest.client.bossLabel;

  renderTitle();
  setState('title');
  showVolume();
  showFullscreen();
  ui.fullscreen.hidden = !document.fullscreenEnabled;
  await initArchive();

  window.hortelano = {
    get emulator() { return emu; },
    get stats() { return { ...stats }; },
    get manifest() { return manifest; },
  };
  // ?simulate=1 solo en el servidor de desarrollo: el módulo vive en dev/, que no se empaqueta.
  if (['127.0.0.1', 'localhost'].includes(location.hostname) && params.get('simulate') === '1') {
    import('../dev/simulate.js')
      .then((m) => m.install({
        setSimulating: (v) => { simulating = v; },
        states: () => [
          { phase: PHASE.BATTLE, result: RESULT.NONE },
          { phase: PHASE.FINISHED, result: RESULT.WON },
        ],
        startRun: (read) => {
          runDate = today();
          stats = loadStats();
          battleSeen = false;
          readGame = read;
          setState('playing');
          watchGame();
          pollTimer = setInterval(watchGame, 50);
        },
        attachTeam: (team, rom) => attachTeam(runDate, team, 'rom', rom),
      }, window.hortelano))
      .catch(() => {}); // app empaquetada: no hay dev/
  }
}

boot()
  .then(() => {
    clearTimeout(window.__hortelanoBootTimer);
  })
  .catch((err) => {
    clearTimeout(window.__hortelanoBootTimer);
    console.error(err);
    ui.errorText.textContent = err?.message || String(err);
    setState('error');
  });
