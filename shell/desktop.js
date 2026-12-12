/** Thin bridge to Tauri IPC when running inside the desktop shell. */

function getInvoke() {
  const g = typeof window !== 'undefined' ? window : undefined;
  if (!g) return null;
  if (g.__TAURI__?.core?.invoke) return g.__TAURI__.core.invoke.bind(g.__TAURI__.core);
  if (g.__TAURI_INTERNALS__?.invoke) return g.__TAURI_INTERNALS__.invoke.bind(g.__TAURI_INTERNALS__);
  return null;
}

export function isDesktop() {
  return Boolean(getInvoke()) || Boolean(window.__HORTELANO_DESKTOP__);
}

/** Wait briefly for Tauri global injection on localhost webviews. */
export async function whenDesktopReady(timeoutMs = 800) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (getInvoke()) {
      window.__HORTELANO_DESKTOP__ = true;
      return true;
    }
    await new Promise((r) => setTimeout(r, 40));
  }
  return Boolean(getInvoke());
}

export function errorText(err) {
  if (err == null) return 'error desconocido';
  if (typeof err === 'string') return err;
  if (typeof err === 'object') {
    if (typeof err.message === 'string' && err.message) return err.message;
    if (typeof err.error === 'string' && err.error) return err.error;
    try {
      return JSON.stringify(err);
    } catch {
      /* fall through */
    }
  }
  return String(err);
}

function withTimeout(promise, ms, label) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} timeout (${ms}ms)`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

export async function invoke(cmd, args = {}, timeoutMs = 2500) {
  const inv = getInvoke();
  if (!inv) throw new Error('No está corriendo en Hortelano desktop');
  try {
    return await withTimeout(inv(cmd, args), timeoutMs, cmd);
  } catch (err) {
    throw new Error(errorText(err));
  }
}

export async function getDesktopInfo() {
  return invoke('get_desktop_info', {}, 1500);
}

export async function listInstalledPacks() {
  return invoke('list_installed_packs', {}, 1500);
}

export async function checkLauncherUpdate() {
  return invoke('check_launcher_update', {}, 8000);
}

/** Downloads + installs the new launcher and restarts the app (never resolves on success). */
export async function installLauncherUpdate() {
  return invoke('install_launcher_update', {}, 10 * 60 * 1000);
}

/** `{ from, to }` if the previous launcher update's installer left the old version; else null. */
export async function takeUpdateFailure() {
  return invoke('take_update_failure', {}, 2000);
}

/**
 * Subscribes to the launcher self-update progress emitted by Rust
 * (`{ phase: 'downloading' | 'installing', version, downloaded, total }`).
 * Resolves to an unsubscribe function; a no-op outside the desktop shell.
 */
export async function onLauncherUpdateProgress(handler) {
  const listen = window.__TAURI__?.event?.listen;
  if (typeof listen !== 'function') return () => {};
  const unlisten = await listen('launcher-update-progress', (event) => handler(event.payload || {}));
  return typeof unlisten === 'function' ? unlisten : () => {};
}

export async function checkContentUpdates() {
  return invoke('check_content_updates', {}, 25000);
}

export async function installContentPack(gameId, downloadUrl, expectedSha256 = null) {
  return invoke('install_content_pack', {
    gameId,
    downloadUrl,
    expectedSha256,
  }, 120000);
}

export async function openExternalUrl(url) {
  return invoke('open_external_url', { url }, 3000);
}

/** Durable stats mirror under app_data/stats/ (desktop only). */
export async function loadPlayerStats(key) {
  return invoke('load_player_stats', { key }, 1500);
}

export async function savePlayerStats(key, stats) {
  return invoke('save_player_stats', { key, stats }, 1500);
}

/**
 * @param {string} statsKey
 * @returns {Promise<{ load: () => Promise<object|null>, save: (stats: object) => Promise<void> } | null>}
 */
export async function createStatsDiskMirror(statsKey) {
  const ready = await whenDesktopReady();
  if (!ready || !getInvoke()) return null;
  return {
    load: () => loadPlayerStats(statsKey),
    save: (stats) => savePlayerStats(statsKey, stats),
  };
}
