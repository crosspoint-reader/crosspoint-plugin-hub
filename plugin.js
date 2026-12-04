// Plugin Hub browser UI — manage CrossPoint plugins from the generated Hub
// catalog plus optional user-supplied catalogs.
CrossPoint.registerPlugin(async (container, api) => {
  const LEGACY_CONFIG_PATH = '/.crosspoint/plugin-hub.json';
  const PLUGIN_DIR =
    api && typeof api.dir === 'string' && api.dir.startsWith('/')
      ? api.dir.replace(/\/+$/, '')
      : null;
  const CONFIG_PATH = PLUGIN_DIR ? PLUGIN_DIR + '/config.json' : LEGACY_CONFIG_PATH;
  const PLUGIN_ROOTS = ['/.crosspoint/plugins', '/plugins', '/.plugins'];
  const PLUGINS_DIR = PLUGIN_ROOTS[0];
  const UNION_CATALOG =
    'https://raw.githubusercontent.com/crosspoint-reader/crosspoint-plugin-hub/main/catalog.json';
  const COMMUNITY_CATALOG =
    'https://raw.githubusercontent.com/crosspoint-reader/crosspoint-plugin-hub/main/community-catalog.json';
  const LIST_INDEX_URL =
    'https://raw.githubusercontent.com/crosspoint-reader/crosspoint-plugin-hub/main/catalog-lists.json';

  // Each relay opens a TLS connection on the device, which needs much of its
  // memory, so fetched catalogs are kept in the browser for a while. Refresh
  // fetches the selected catalog again.
  const CACHE_PREFIX = 'pluginhub.remote:';
  const CACHE_TTL_MS = 15 * 60 * 1000;
  // The relay holds the whole body in device memory. A catalog last seen larger
  // than this goes straight to /api/fetch, which streams it to the SD card.
  const LARGE_BODY_BYTES = 20 * 1024;

  function defaultBuiltInCatalogs() {
    return [
      {
        title: 'Community Plugins',
        description: 'Third-party plugins from CrossPoint community developers.',
        url: COMMUNITY_CATALOG
      }
    ];
  }

  let BUILT_IN_CATALOGS = defaultBuiltInCatalogs();

  let selectedCatalog = "";
  let extraCatalogs = [];

  container.innerHTML =
    '<style>' +
    '#ph-list .setting-row{display:grid;grid-template-columns:minmax(0,1fr) max-content;align-items:center;gap:12px;width:100%;box-sizing:border-box}' +
    '#ph-list .setting-name{min-width:0;overflow-wrap:anywhere}' +
    '#ph-list .ph-title-link{color:inherit!important;text-decoration:none!important}' +
    '#ph-list .ph-title-link:focus-visible{outline:2px solid var(--accent-color);outline-offset:2px}' +
    '#ph-list .setting-control{display:flex;justify-content:flex-end;gap:8px;margin-left:0;flex-wrap:nowrap}' +
    '@media(max-width:600px){#ph-list .setting-row{grid-template-columns:minmax(0,1fr)}' +
    '#ph-list .setting-control{justify-self:end}}' +
    '#ph-list .ph-btn-reinstall{background:#e8bf42!important;border-color:#b18d20!important;color:#202020!important}' +
    '#ph-list .ph-btn-remove,.ph-btn-remove{background:#bc3636!important;border-color:#922727!important;color:#fff!important}' +
    '</style>' +
    '<h2>Plugin Hub</h2>' +
    '<p id="ph-version" style="color:#666">Version: checking...</p>' +
    '<h3 style="margin:0.5em 0 0.2em">Browse plugins</h3>' +
    '<div id="ph-catalogs"></div>' +
    '<details style="margin-top:0.8em"><summary>Custom catalogs</summary>' +
    '<div id="ph-custom-catalogs"></div>' +
    '<div class="setting-row">' +
    '<span class="setting-control"><input type="text" id="ph-new" placeholder="https://.../catalog.json" style="width:100%"></span>' +
    '<button type="button" class="btn-small btn-add" id="ph-add">Add catalog</button></div>' +
    '</details>' +
    '<div class="setting-row"><button type="button" class="btn-small btn-add" id="ph-refresh">Refresh selected catalog</button></div>' +
    '<p id="ph-status"></p>' +
    '<div id="ph-list"></div>';

  const catalogsEl = document.getElementById('ph-catalogs');
  const customCatalogsEl = document.getElementById('ph-custom-catalogs');
  const listEl = document.getElementById('ph-list');
  let refreshGeneration = 0;
  const manageParams = typeof location !== 'undefined' && typeof URLSearchParams !== 'undefined'
    ? new URLSearchParams(location.search) : null;
  const requestedPlugin = String(manageParams?.get('manage') || '');
  let pendingReinstall = manageParams?.get('action') === 'reinstall' &&
                         /^[a-zA-Z0-9_-]{1,64}$/.test(requestedPlugin);
  function clearManagementIntent() {
    pendingReinstall = false;
    if (typeof history !== 'undefined' && history.replaceState) {
      history.replaceState(null, '', '/plugins?plugin=pluginhub');
    }
  }
  const status = (text) => {
    document.getElementById('ph-status').textContent = text;
  };

  function escapeHtml(value) {
    return String(value).replace(/[&<>"]/g, (c) => ({
      '&': '&amp;',
      '<': '&lt;',
      '>': '&gt;',
      '"': '&quot;'
    }[c]));
  }

  function hostOf(url) {
    try {
      return new URL(url).host;
    } catch (e) {
      return url;
    }
  }

  function repositoryPageUrl(repository) {
    if (typeof repository !== 'string') return null;
    const match = /^([A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?)\/([A-Za-z0-9._-]{1,100})$/.exec(repository);
    if (!match || match[2] === '.' || match[2] === '..') return null;
    return 'https://github.com/' + repository;
  }

  function b64(str) {
    const bytes = new TextEncoder().encode(str);
    let bin = '';
    for (const byte of bytes) bin += String.fromCharCode(byte);
    return btoa(bin);
  }

  function isReservedCatalog(url) {
    return (
      url === UNION_CATALOG ||
      url === COMMUNITY_CATALOG ||
      BUILT_IN_CATALOGS.some((catalog) => catalog.url === url)
    );
  }

  function normalizeExtraCatalogs(urls) {
    const seen = new Set();
    const normalized = [];
    for (const url of urls || []) {
      const trimmed = String(url || '').trim();
      if (!trimmed || isReservedCatalog(trimmed) || seen.has(trimmed)) continue;
      seen.add(trimmed);
      normalized.push(trimmed);
    }
    return normalized;
  }

  function selectedCatalogLabel() {
    const builtIn = BUILT_IN_CATALOGS.find((catalog) => catalog.url === selectedCatalog);
    return builtIn ? builtIn.title : hostOf(selectedCatalog);
  }

  async function readTextFile(path) {
    try {
      const response = await fetch('/download?path=' + encodeURIComponent(path));
      return response.ok ? await response.text() : null;
    } catch (e) {
      return null;
    }
  }

  async function readJsonFile(path) {
    try {
      const text = await readTextFile(path);
      return text === null ? null : JSON.parse(text);
    } catch (e) {
      return null;
    }
  }

  async function firmwareStatus() {
    try {
      const response = await fetch('/api/status');
      if (!response.ok) return null;
      const info = await response.json();
      return info && typeof info === 'object' && !Array.isArray(info) ? info : null;
    } catch (_) {
      return null;
    }
  }

  // Mandatory compatibility is independent of hardware recommendations.
  // Older firmware without status metadata cannot satisfy declared requirements.
  function compatibleWithFirmware(plugin, firmware) {
    const compatibility = plugin && plugin.compatibility;
    if (!compatibility || typeof compatibility !== 'object') return true;

    const family = compatibility.firmware_family;
    if (family != null && family !== '') {
      if (typeof family !== 'string' || typeof firmware?.firmwareFamily !== 'string' ||
          !family.split(',').map(token => token.trim()).includes(firmware.firmwareFamily)) return false;
    }

    const apiMin = compatibility.plugin_api_min;
    if (apiMin != null && apiMin !== '') {
      const parsed = typeof apiMin === 'string' && /^\d+$/.test(apiMin.trim())
        ? Number(apiMin.trim()) : apiMin;
      if (!Number.isSafeInteger(parsed) || parsed < 0 ||
          !Number.isSafeInteger(firmware?.pluginApi) || firmware.pluginApi < parsed) return false;
    }

    const required = compatibility.requires;
    if (required != null && required !== '') {
      if (typeof required !== 'string' || typeof firmware?.pluginCapabilities !== 'string') return false;
      const advertised = new Set(firmware.pluginCapabilities.split(',').map(token => token.trim()));
      if (required.split(',').some(token => !token.trim() || !advertised.has(token.trim()))) return false;
    }
    return true;
  }

  // Variant requirements are mandatory and independent of browse recommendations.
  // Only the exact tagged sibling of the universal payload is accepted.
  function selectPackage(plugin, firmware) {
    const variants = plugin.variants;
    if (!Array.isArray(variants) || !variants.length || variants.length > 4) return plugin;
    if (!compatibleWithFirmware(plugin, firmware)) return plugin;
    const idPattern = /^[a-z][a-z0-9-]{0,31}$/;
    const validTokens = (value, pattern) => Array.isArray(value) && value.length > 0 &&
      value.length <= 20 && value.every(v => typeof v === 'string' && pattern.test(v)) &&
      new Set(value).size === value.length;
    const files = plugin.files;
    if (!Array.isArray(files) || !files.length || files.length > 64 ||
        !files.every(f => typeof f === 'string') || new Set(files).size !== files.length ||
        typeof plugin.name !== 'string' || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(plugin.name) ||
        typeof plugin.version !== 'string' || !/^\d+\.\d+\.\d+$/.test(plugin.version) ||
        typeof plugin.repository !== 'string' || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(plugin.repository) ||
        typeof plugin.release !== 'string' ||
        ![plugin.version, 'v' + plugin.version, 'V' + plugin.version].includes(plugin.release)) return plugin;
    if (plugin.repository.split('/').some(part => part === '.' || part === '..')) return plugin;
    const prefix = 'https://raw.githubusercontent.com/' + plugin.repository + '/' + plugin.release + '/';
    const root = plugin.name + '.crosspoint-plugin/';
    if (plugin.base !== prefix + root) return plugin;
    const ids = new Set(), priorities = new Set();
    let chosen = null;
    const caps = typeof firmware?.pluginCapabilities === 'string'
      ? new Set(firmware.pluginCapabilities.split(',').map(v => v.trim())) : new Set();
    for (const v of variants) {
      if (!v || typeof v !== 'object' || Array.isArray(v) ||
          Object.keys(v).some(k => !['id','asset','priority','min_psram_mb','devices','requires','base','files','bytes','sha256'].includes(k)) ||
          typeof v.id !== 'string' || !idPattern.test(v.id) || v.id === 'universal' || ids.has(v.id) ||
          !Number.isInteger(v.priority) || v.priority < 1 || v.priority > 100 || priorities.has(v.priority) ||
          v.asset !== plugin.name + '-' + v.id + '-' + plugin.version + '.crosspoint-plugin.zip' ||
          v.base !== prefix + 'variants/' + v.id + '/' + root ||
          !Number.isInteger(v.bytes) || v.bytes < 1 || v.bytes > 16 * 1024 * 1024 ||
          typeof v.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(v.sha256) ||
          !Array.isArray(v.files) || v.files.length !== files.length ||
          new Set(v.files).size !== files.length || !v.files.every(f => files.includes(f))) return plugin;
      const memory = Object.prototype.hasOwnProperty.call(v, 'min_psram_mb');
      const models = Object.prototype.hasOwnProperty.call(v, 'devices');
      const requires = Object.prototype.hasOwnProperty.call(v, 'requires');
      if ((!memory && !models && !requires) ||
          (memory && (!Number.isInteger(v.min_psram_mb) || v.min_psram_mb < 1 || v.min_psram_mb > 64)) ||
          (models && !validTokens(v.devices, /^[a-z][a-z0-9_-]{0,31}$/)) ||
          (requires && !validTokens(v.requires, /^[a-z][a-z0-9._-]{0,63}$/))) return plugin;
      ids.add(v.id); priorities.add(v.priority);
      if (memory && (!Number.isSafeInteger(firmware?.psramBytes) ||
          firmware.psramBytes < v.min_psram_mb * 1024 * 1024)) continue;
      if (models && !v.devices.includes(firmware?.deviceModel)) continue;
      if (requires && !v.requires.every(cap => caps.has(cap))) continue;
      if (!chosen || v.priority > chosen.priority) chosen = v;
    }
    return chosen ? {...plugin, base: chosen.base, files: chosen.files} : plugin;
  }

  // Discovery advisory: if firmware does not advertise hardware details,
  // preserve legacy behavior. Never consult this during installation.
  function hardwareFromStatus(info) {
    if (!info || typeof info.deviceModel !== 'string' || !Number.isFinite(info.psramBytes)) return null;
    return { model: info.deviceModel, psramBytes: info.psramBytes };
  }

  function recommendedForHardware(plugin, hardware) {
    const advisory = plugin && plugin.compatibility && plugin.compatibility.advisory;
    if (!hardware || typeof advisory !== 'string' || !advisory) return true;
    for (const clause of advisory.split(';')) {
      const pos = clause.indexOf('=');
      if (pos < 0) continue;
      const field = clause.slice(0, pos);
      const value = clause.slice(pos + 1);
      if (field === 'models' && !value.split('|').includes(hardware.model)) return false;
      if (field === 'exclude' && value.split('|').includes(hardware.model)) return false;
      if (field === 'psram_mb') {
        const threshold = Number(value);
        if (!Number.isInteger(threshold) || threshold < 0 ||
            hardware.psramBytes < threshold * 1024 * 1024) return false;
      }
    }
    return true;
  }

  // The text of CONFIG_PATH as last read or written, so an unchanged config is
  // not written again on every refresh.
  let savedConfigText = null;

  async function loadConfig() {
    const text = await readTextFile(CONFIG_PATH);
    try {
      const current = text === null ? null : JSON.parse(text);
      if (current) {
        savedConfigText = text;
        return current;
      }
    } catch (e) {}

    if (CONFIG_PATH !== LEGACY_CONFIG_PATH) {
      const legacy = await readJsonFile(LEGACY_CONFIG_PATH);
      if (legacy) return legacy;
    }
    return {};
  }

  function saveConfig() {
    extraCatalogs = normalizeExtraCatalogs(extraCatalogs);
    if (
      !BUILT_IN_CATALOGS.some((catalog) => catalog.url === selectedCatalog) &&
      !extraCatalogs.includes(selectedCatalog)
    ) {
      selectedCatalog = BUILT_IN_CATALOGS[0]?.url || "";
    }
    const text = JSON.stringify({ extraCatalogs }, null, 2);
    if (text === savedConfigText) return Promise.resolve();
    return Promise.resolve(api.writeFile(CONFIG_PATH, b64(text))).then((result) => {
      savedConfigText = text;
      return result;
    });
  }

  async function installedPlugins() {
    const installed = new Map();
    for (const root of PLUGIN_ROOTS) {
      try {
        const response = await fetch('/api/files?path=' + encodeURIComponent(root));
        if (!response.ok) continue;
        const entries = await response.json();
        for (const entry of entries || []) {
          if (!entry || !entry.isDirectory || !entry.name || installed.has(entry.name)) continue;
          installed.set(entry.name, root + '/' + entry.name);
        }
      } catch (e) {}
    }
    return installed;
  }

  async function installedVersion(dir) {
    const manifest = await readJsonFile(dir + '/manifest.json');
    return manifest && manifest.version ? manifest.version : null;
  }

  async function hubInstalledVersion() {
    if (PLUGIN_DIR) {
      const manifest = await readJsonFile(PLUGIN_DIR + '/manifest.json');
      if (manifest && manifest.version) return manifest.version;
    }
    const installed = await installedPlugins();
    const dir = installed.get('pluginhub');
    return dir ? installedVersion(dir) : null;
  }

  function numericVersion(version) {
    const match = String(version || '').trim().match(/^v?(\d+(?:\.\d+){1,3})$/i);
    if (!match) return null;
    const parts = match[1].split('.').map((part) => Number(part));
    while (parts.length < 4) parts.push(0);
    return parts;
  }

  function compareVersions(left, right) {
    const a = numericVersion(left);
    const b = numericVersion(right);
    if (!a || !b) return null;
    for (let i = 0; i < 4; i++) {
      if (a[i] !== b[i]) return a[i] > b[i] ? 1 : -1;
    }
    return 0;
  }

  function hasUpdate(localVersion, remoteVersion) {
    if (!remoteVersion) return false;
    if (!localVersion) return true;

    const comparison = compareVersions(remoteVersion, localVersion);
    if (comparison !== null) return comparison > 0;

    // Unknown legacy formats cannot be ordered safely, so retain the old
    // mismatch behavior rather than silently hiding a possible update.
    return String(remoteVersion) !== String(localVersion);
  }

  function installedLabel(localVersion, remoteVersion) {
    if (!localVersion) return 'Installed';

    const comparison = compareVersions(localVersion, remoteVersion);
    if (remoteVersion && comparison !== null && comparison > 0) {
      return 'Installed v' + localVersion + ' (catalog v' + remoteVersion + ')';
    }
    return 'Installed v' + localVersion;
  }

  let hubVersion = '';

  async function checkHubVersion() {
    const versionEl = document.getElementById('ph-version');
    hubVersion = String((await hubInstalledVersion()) || '').trim();
    if (!numericVersion(hubVersion)) {
      hubVersion = '';
      versionEl.textContent = 'Version: unavailable';
      return;
    }
    versionEl.textContent = 'Version: v' + hubVersion;
    versionEl.style.color = '#666';
  }

  // Reads the latest Plugin Hub version from a loaded catalog instead of asking
  // the GitHub API, which would take one more relay on every load.
  function showHubUpdate(catalog) {
    const versionEl = document.getElementById('ph-version');
    if (hubVersion) {
      versionEl.textContent = 'Version: v' + hubVersion;
      versionEl.style.color = '#666';
    }
    const entry = (Array.isArray(catalog.plugins) ? catalog.plugins : [])
      .find((plugin) => plugin && plugin.name === 'pluginhub');
    if (!hubVersion || !entry) return;
    const latest = String(entry.version || '').trim().replace(/^v/i, '');
    if (compareVersions(latest, hubVersion) > 0) {
      versionEl.textContent = 'Version: v' + hubVersion + ' — Update available: v' + latest;
      versionEl.style.color = '#c0392b';
    }
  }

  async function fetchLargeText(url) {
    // No leading dot: the device's /download refuses names that start with one.
    const cachePath = (PLUGIN_DIR || PLUGINS_DIR + '/pluginhub') + '/catalog-cache.json';
    const response = await api.fetchToSd(url, cachePath, {});
    if (response.error || (response.status && (response.status < 200 || response.status >= 300))) {
      throw new Error('download failed (' + (response.status || response.error) + ')');
    }
    try {
      const downloaded = await fetch('/download?path=' + encodeURIComponent(cachePath));
      if (!downloaded.ok) throw new Error('could not read downloaded catalog');
      return await downloaded.text();
    } finally {
      try {
        await fetch('/delete', {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: 'path=' + encodeURIComponent(cachePath)
        });
      } catch (e) {}
    }
  }

  async function relayText(url) {
    let response;
    try {
      response = await api.relay('GET', url, {}, '');
    } catch (error) {
      const detail = String(error && error.message ? error.message : error);
      if (detail.includes('large bodies need /api/fetch') || detail.includes('/api/relay 502')) {
        return fetchLargeText(url);
      }
      throw error;
    }
    if (response.error || (response.status && (response.status < 200 || response.status >= 300))) {
      const detail = String(response.error || response.body || '');
      if (response.status === 502 || detail.includes('large bodies need /api/fetch')) {
        return fetchLargeText(url);
      }
      throw new Error('HTTP ' + (response.status || response.error));
    }
    return response.body;
  }

  function readCache(url) {
    try {
      const entry = JSON.parse(localStorage.getItem(CACHE_PREFIX + url));
      return entry && typeof entry.body === 'string' ? entry : null;
    } catch (e) {
      return null;  // no localStorage, or an unreadable entry
    }
  }

  function writeCache(url, body) {
    const entry = { time: Date.now(), bytes: new TextEncoder().encode(body).length, body };
    try {
      localStorage.setItem(CACHE_PREFIX + url, JSON.stringify(entry));
    } catch (e) {}
  }

  // Returns the parsed JSON at url: from the browser cache unless fresh is set
  // or the copy is old, otherwise through the relay, or /api/fetch for a large
  // body. Only a body that parses is cached.
  async function remoteJson(url, fresh, generation) {
    const cached = readCache(url);
    if (!fresh && cached && Date.now() - cached.time < CACHE_TTL_MS) {
      try {
        return JSON.parse(cached.body);
      } catch (e) {}
    }
    const body = cached && cached.bytes > LARGE_BODY_BYTES ? await fetchLargeText(url) : await relayText(url);
    const parsed = JSON.parse(body);
    // A superseded refresh must not replace the newest browser-cached catalog.
    if (generation === undefined || generation === refreshGeneration) writeCache(url, body);
    return parsed;
  }

  async function loadBuiltInCatalogs() {
    const payload = await remoteJson(LIST_INDEX_URL);
    const lists = Array.isArray(payload.lists) ? payload.lists : [];
    const normalized = lists
      .filter((entry) => entry && entry.title && entry.url)
      .map((entry) => ({
        title: String(entry.title),
        description: String(entry.title).startsWith('Community Plugins')
          ? 'Third-party plugins from CrossPoint community developers.'
          : 'Curated and recognized for the CrossPoint ecosystem.',
        url: String(entry.url)
      }));
    if (!normalized.length) throw new Error('catalog list index is empty');
    BUILT_IN_CATALOGS = normalized;
    if (!BUILT_IN_CATALOGS.some((catalog) => catalog.url === selectedCatalog)) {
      selectedCatalog = BUILT_IN_CATALOGS[0].url;
    }
  }

  async function mkdir(path) {
    try {
      await fetch('/mkdir', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: 'path=' + encodeURIComponent(path)
      });
    } catch (e) {}
  }

  function validatePlugin(plugin) {
    if (!plugin || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(String(plugin.name || ''))) {
      throw new Error('invalid plugin id');
    }
    if (!plugin.base || !Array.isArray(plugin.files) || plugin.files.length === 0) {
      throw new Error('catalog entry is missing base/files');
    }
  }

  function safeRelativePath(path) {
    const rel = String(path || '').replace(/^\/+/, '');
    if (
      !rel ||
      rel.includes('\\') ||
      rel.split('/').some((part) => part === '' || part === '.' || part === '..')
    ) {
      throw new Error('unsafe plugin file path: ' + path);
    }
    return rel;
  }

  async function installPlugin(plugin, onProgress, installedDir = null) {
    validatePlugin(plugin);
    const dir = installedDir || PLUGINS_DIR + '/' + plugin.name;
    const base = String(plugin.base).replace(/\/*$/, '/');
    // Validate every catalog path before touching the SD card. Runtime
    // credentials are private reader state, never part of a distributable
    // plugin package.
    const files = plugin.files.map(safeRelativePath);
    // SdFat resolves paths without regard to case and may ignore leading
    // spaces and trailing dots/spaces in *each* path component. Validate
    // against those resolved names, not the manifest's literal spelling.
    function fatKey(rel) {
      const parts = rel.split('/').map((part) =>
        part.replace(/^ +/, '').replace(/[. ]+$/, '').toLowerCase()
      );
      if (parts.some((part) => !part || part === '.' || part === '..')) {
        throw new Error('unsafe FAT plugin file path: ' + rel);
      }
      return parts.join('/');
    }
    const normalized = files.map(fatKey);
    // FAT short 8.3 names may refer to long filenames already on the card
    // (CONFIG~1.JSO, TOKEN~1.JSO, CONFI~10.JSO, etc.). Reject rather than
    // assuming that /api/fetch will create a new independent file.
    function protectedFatShortAlias(rel) {
      const parts = rel.split('/');
      const leaf = parts.pop();
      const match = /^([a-z]{1,6})~([0-9]+)\.jso$/.exec(leaf);
      if (!match || match[1].length + match[2].length + 1 > 8) return false;
      return 'token'.startsWith(match[1]) ||
        (parts.length === 0 && 'config'.startsWith(match[1]));
    }
    if (normalized.some(protectedFatShortAlias)) {
      throw new Error('plugin packages must not overwrite protected FAT short names');
    }
    if (normalized.some((rel) => rel.split('/').pop() === 'token.json')) {
      throw new Error('plugin packages must not overwrite token.json');
    }
    if (new Set(normalized).size !== files.length) {
      throw new Error('duplicate plugin path (FAT-normalized filesystem)');
    }
    // Plugin Hub reinstalls and updates in-place. Preserve locally modified
    // config.json even when it appears in manifest.files; first installs
    // (HTTP 404) still receive the packaged defaults. A failed lookup must
    // not be mistaken for a missing file, or user settings could be lost.
    const preserve = new Set();
    if (normalized.includes('config.json')) {
      const path = dir + '/config.json';
      let response;
      try {
        response = await fetch('/download?path=' + encodeURIComponent(path));
      } catch (error) {
        throw new Error('cannot check existing config.json: ' + error.message);
      }
      if (response.ok) preserve.add('config.json');
      else if (response.status !== 404) {
        throw new Error('cannot check existing config.json (HTTP ' + response.status + ')');
      }
    }

    await mkdir(dir);
    for (let i = 0; i < files.length; i++) {
      if (onProgress) onProgress(i, files.length);
      const rel = files[i];
      if (preserve.has(normalized[i])) continue;

      const segments = rel.split('/');
      segments.pop();
      let current = dir;
      for (const segment of segments) {
        current += '/' + segment;
        await mkdir(current);
      }

      const response = await api.fetchToSd(base + rel, dir + '/' + rel, {});
      if (response.error || (response.status && (response.status < 200 || response.status >= 300))) {
        throw new Error(
          'download failed for ' + rel + ' (' + (response.status || response.error) + ')'
        );
      }
    }

    if (onProgress) onProgress(files.length, files.length);
  }

  async function uninstallPlugin(plugin, installedDir = null) {
    validatePlugin(plugin);
    const dir = installedDir || PLUGINS_DIR + '/' + plugin.name;
    if (!PLUGIN_ROOTS.some(root => dir === root + '/' + plugin.name)) {
      throw new Error('unsafe plugin installation directory');
    }
    let examined = 0;
    async function deleteOne(path) {
      const response = await fetch('/delete', {
        method: 'POST',
        headers: {'Content-Type':'application/x-www-form-urlencoded'},
        body: 'path=' + encodeURIComponent(path)
      });
      if (!response.ok) throw new Error('cannot remove ' + path + ' (HTTP ' + response.status + ')');
    }
    async function removeTree(path, depth) {
      if (++examined > 1024 || depth > 12) throw new Error('plugin directory too large to remove safely');
      const response = await fetch('/api/files?path=' + encodeURIComponent(path));
      if (!response.ok) throw new Error('cannot inspect ' + path);
      const contents = await response.json();
      if (!Array.isArray(contents)) throw new Error('invalid plugin directory listing');
      for (const item of contents) {
        const name = String(item?.name || '');
        if (!name || name === '.' || name === '..' || name.includes('/') ||
            name.includes('\\') || name.includes('\0')) {
          throw new Error('unsafe file name returned by device');
        }
        const child = path + '/' + name;
        if (item.isDirectory) await removeTree(child, depth + 1);
        else await deleteOne(child);
      }
      await deleteOne(path);
    }
    // This removes files that aren't in the currently published catalog too,
    // and supports nested plugin assets. Configuration in the separate
    // /.crosspoint/plugin-data/<id> namespace is deliberately untouched.
    await removeTree(dir, 0);
  }

  function renderCatalogs() {
    catalogsEl.innerHTML = '';
    customCatalogsEl.innerHTML = '';

    BUILT_IN_CATALOGS.forEach((catalog) => {
      const row = document.createElement('div');
      row.className = 'setting-row';

      const meta = document.createElement('span');
      meta.className = 'setting-name';
      meta.innerHTML =
        '<strong>' + escapeHtml(catalog.title) + '</strong>' +
        '<br><span style="color:#666">' + escapeHtml(catalog.description) + '</span>';

      const browse = document.createElement('button');
      browse.type = 'button';
      browse.className = 'btn-small btn-add';
      browse.textContent = selectedCatalog === catalog.url ? 'Selected' : 'Browse';
      browse.disabled = selectedCatalog === catalog.url;
      browse.onclick = async () => {
        selectedCatalog = catalog.url;
        renderCatalogs();
        await refresh();
      };

      row.appendChild(meta);
      row.appendChild(browse);
      catalogsEl.appendChild(row);
    });

    extraCatalogs.forEach((url, index) => {
      const row = document.createElement('div');
      row.className = 'setting-row';

      const input = document.createElement('input');
      input.type = 'text';
      input.value = url;
      input.style.width = '100%';
      input.oninput = () => {
        const previous = extraCatalogs[index];
        const next = input.value.trim();
        extraCatalogs[index] = next;
        if (selectedCatalog === previous) selectedCatalog = next;
      };

      const controls = document.createElement('span');
      controls.className = 'setting-control';

      const browse = document.createElement('button');
      browse.type = 'button';
      browse.className = 'btn-small btn-add';
      browse.textContent = selectedCatalog === url ? 'Selected' : 'Browse';
      browse.disabled = selectedCatalog === url;
      browse.onclick = async () => {
        selectedCatalog = url;
        renderCatalogs();
        await refresh();
      };

      const remove = document.createElement('button');
      remove.type = 'button';
      remove.className = 'btn-small ph-btn-remove';
      remove.textContent = 'Remove';
      remove.onclick = async () => {
        const removed = extraCatalogs[index];
        extraCatalogs.splice(index, 1);
        if (selectedCatalog === removed) selectedCatalog = BUILT_IN_CATALOGS[0]?.url || COMMUNITY_CATALOG;
        renderCatalogs();
        await saveConfig();
        if (selectedCatalog === BUILT_IN_CATALOGS[0]?.url) await refresh();
      };

      const inputControl = document.createElement('span');
      inputControl.className = 'setting-name';
      inputControl.appendChild(input);
      controls.appendChild(browse);
      controls.appendChild(document.createTextNode(' '));
      controls.appendChild(remove);

      row.appendChild(inputControl);
      row.appendChild(controls);
      customCatalogsEl.appendChild(row);
    });
  }

  document.getElementById('ph-add').onclick = async () => {
    const input = document.getElementById('ph-new');
    const url = input.value.trim();
    if (!url || isReservedCatalog(url) || extraCatalogs.includes(url)) return;
    extraCatalogs.push(url);
    extraCatalogs = normalizeExtraCatalogs(extraCatalogs);
    input.value = '';
    renderCatalogs();
    await saveConfig();
  };

  function pluginCard(plugin, installed, compatible) {
    const installedState = installed.get(plugin.name) || null;
    const isInstalled = installedState !== null;
    const localVersion = installedState ? installedState.version : null;
    const updateAvailable =
      compatible && isInstalled && hasUpdate(localVersion, plugin.version);

    const card = document.createElement('div');
    card.className = 'setting-row';
    card.id = 'ph-plugin-' + plugin.name;
    // Use an actual full-width two-column grid. justify-content alone
    // aligned the group internally, not the actions against the list edge.
    card.style.display = 'grid';
    card.style.gridTemplateColumns = 'minmax(0, 1fr) max-content';
    card.style.width = '100%';
    card.style.boxSizing = 'border-box';
    card.style.alignItems = 'center';
    card.style.gap = '12px';

    let state = '';
    if (!compatible) {
      state = ' <span style="color:#c0392b">Installed v' +
        escapeHtml(localVersion || '?') + ' — incompatible with this firmware</span>';
    } else if (updateAvailable) {
      state =
        ' <span style="color:#c0392b">Update available (v' +
        escapeHtml(localVersion || '?') +
        ' → v' +
        escapeHtml(plugin.version) +
        ')</span>';
    } else if (isInstalled) {
      state =
        ' <span style="color:#27ae60">' +
        escapeHtml(installedLabel(localVersion, plugin.version)) +
        '</span>';
    } else if (plugin.version) {
      state =
        ' <span style="color:#888">v' +
        escapeHtml(plugin.version) +
        '</span>';
    }

    const meta = document.createElement('span');
    meta.className = 'setting-name';
    meta.style.minWidth = '0';
    meta.style.overflowWrap = 'anywhere';
    const repositoryUrl = repositoryPageUrl(plugin.repository);
    meta.innerHTML =
      '<strong>' +
      (repositoryUrl
        ? '<a class="ph-title-link" href="' + escapeHtml(repositoryUrl) +
          '" target="_blank" rel="noopener noreferrer" title="Open GitHub repository in a new tab">'
        : '') +
      escapeHtml(plugin.title || plugin.name) +
      (repositoryUrl ? '</a>' : '') +
      '</strong>' +
      (plugin.author
        ? ' <span style="color:#888">by ' +
          escapeHtml(plugin.author) +
          '</span>'
        : '') +
      state +
      '<br><span style="color:#666">' +
      escapeHtml(plugin.description || '') +
      '</span>';

    const controls = document.createElement('span');
    controls.className = 'setting-control';
    controls.style.display = 'flex';
    controls.style.justifyContent = 'flex-end';
    controls.style.marginLeft = '0';
    controls.style.justifySelf = 'end';
    controls.style.flexWrap = 'nowrap';
    controls.style.gap = '8px';

    const install = document.createElement('button');
    install.type = 'button';
    install.className = 'btn-small btn-add' +
      (compatible && isInstalled && !updateAvailable ? ' ph-btn-reinstall' : '');
    const originalLabel = !compatible ? 'Unavailable' : (updateAvailable
      ? 'Update' : (isInstalled ? 'Reinstall' : 'Install'));
    install.textContent = originalLabel;
    install.disabled = !compatible;
    install.onclick = async () => {
      if (!compatible) return;
      install.disabled = true;
      const verb = updateAvailable ? 'Updating' : 'Installing';
      status(verb + ' ' + (plugin.title || plugin.name) + '…');

      try {
        let selected = plugin;
        if (Object.prototype.hasOwnProperty.call(plugin, 'variants')) {
          const currentFirmware = await firmwareStatus();
          if (!compatibleWithFirmware(plugin, currentFirmware)) throw new Error('incompatible with this firmware');
          selected = selectPackage(plugin, currentFirmware);
        }
        await installPlugin(selected, (done, total) => {
          install.textContent = verb + '… ' + done + '/' + total;
        }, installedState ? installedState.dir : null);
        status(
          (updateAvailable ? 'Updated ' : 'Installed ') +
          (plugin.title || plugin.name) +
          '. Reconnect or reopen Settings to use it.'
        );
        await refresh();
      } catch (e) {
        status('Error: ' + e.message);
        install.textContent = originalLabel;
        // A concurrent refresh may still be displaying this stale card.
        if (listEl.style.pointerEvents !== 'none') install.disabled = false;
      }
    };
    controls.appendChild(install);

    if (isInstalled) {
      const remove = document.createElement('button');
      remove.type = 'button';
      remove.className = 'btn-small ph-btn-remove';
      remove.textContent = 'Remove';
      remove.onclick = async () => {
        if (typeof confirm === 'function' && !confirm('Remove ' + (plugin.title || plugin.name) + ' from the SD card?')) return;
        remove.disabled = true;
        status('Removing ' + (plugin.title || plugin.name) + '…');

        try {
          await uninstallPlugin(plugin, installedState ? installedState.dir : null);
          status('Removed ' + (plugin.title || plugin.name) + '.');
          await refresh();
        } catch (e) {
          status('Error: ' + e.message);
          if (listEl.style.pointerEvents !== 'none') remove.disabled = false;
        }
      };
      controls.appendChild(document.createTextNode(' '));
      controls.appendChild(remove);
    }

    card.appendChild(meta);
    card.appendChild(controls);
    return card;
  }

  // Swaps the plugin list in one step. Clearing it before the slow catalog
  // requests collapsed the page and made the browser jump up after installs.
  function showList(nodes) {
    listEl.innerHTML = '';
    for (const node of nodes) listEl.appendChild(node);
    listEl.style.pointerEvents = '';
    listEl.style.opacity = '';
  }

  async function refresh(options) {
    const fresh = Boolean(options && options.fresh);
    const generation = ++refreshGeneration;
    try {
      await refreshList(generation, fresh);
    } catch (error) {
      if (generation !== refreshGeneration) return;
      showList([]);
      status('Error loading ' + selectedCatalogLabel() + ': ' + error.message);
    }
  }

  async function refreshList(generation, fresh) {
    await saveConfig();
    if (generation !== refreshGeneration) return;
    renderCatalogs();
    // Keep the current list visible but inactive until the new one is ready.
    listEl.style.pointerEvents = 'none';
    listEl.style.opacity = '0.6';
    for (const button of listEl.querySelectorAll('button')) button.disabled = true;

    const url = selectedCatalog;
    status('Loading ' + selectedCatalogLabel() + '…');

    const catalog = await remoteJson(url, fresh, generation);
    if (generation !== refreshGeneration) return;

    showHubUpdate(catalog);

    const locations = await installedPlugins();
    if (generation !== refreshGeneration) return;
    const installed = new Map();
    for (const [name, dir] of locations) {
      installed.set(name, { dir, version: await installedVersion(dir) });
      if (generation !== refreshGeneration) return;
    }

    const firmware = await firmwareStatus();
    if (generation !== refreshGeneration) return;
    const hardware = hardwareFromStatus(firmware);
    const catalogName = catalog.name || selectedCatalogLabel();
    const isUpdateAvailable = (plugin) => {
      const local = installed.get(plugin.name);
      return Boolean(local && compatibleWithFirmware(plugin, firmware) &&
        hasUpdate(local.version, plugin.version));
    };
    const plugins = (Array.isArray(catalog.plugins) ? catalog.plugins : [])
      .filter(plugin => installed.has(plugin.name) ||
        (compatibleWithFirmware(plugin, firmware) && recommendedForHardware(plugin, hardware)))
      .sort((a, b) => {
        const aUpdate = isUpdateAvailable(a);
        const bUpdate = isUpdateAvailable(b);
        if (aUpdate !== bUpdate) return aUpdate ? -1 : 1;
        const titleA = String(a.title || a.name);
        const titleB = String(b.title || b.name);
        return titleA.localeCompare(titleB, undefined, { sensitivity: 'base' }) ||
          String(a.name).localeCompare(String(b.name), undefined, { sensitivity: 'base' });
      });
    let updates = 0;
    let unavailable = 0;
    const nodes = [];

    if (plugins.length) {
      const header = document.createElement('h3');
      header.textContent = catalogName;
      header.style.margin = '0.8em 0 0.2em';
      nodes.push(header);
    }

    let requestedCard = null;
    for (const plugin of plugins) {
      const compatible = compatibleWithFirmware(plugin, firmware);
      if (isUpdateAvailable(plugin)) updates += 1;
      if (!compatible) unavailable += 1;
      const card = pluginCard(plugin, installed, compatible);
      nodes.push(card);
      if (pendingReinstall && plugin.name === requestedPlugin) requestedCard = card;
    }
    showList(nodes);

    if (pendingReinstall) {
      if (!requestedCard || !installed.has(requestedPlugin)) {
        status('Reinstall unavailable: ' + requestedPlugin +
          ' is not installed or is absent from this catalog. Choose the correct Plugin Hub catalog.');
        clearManagementIntent();
        return;
      }
      const action = requestedCard.children[1].children[0];
      if (action.disabled) {
        status('Reinstall unavailable: ' + requestedPlugin +
          ' is incompatible with this firmware.');
        clearManagementIntent();
        return;
      }
      clearManagementIntent();
      if (requestedCard.scrollIntoView) requestedCard.scrollIntoView({block:'center'});
      if (typeof confirm === 'function' && !confirm('Reinstall ' + requestedPlugin +
          ' from the selected Plugin Hub catalog?')) {
        status('Reinstallation cancelled.');
        return;
      }
      await action.onclick();
      return;
    }

    const available = plugins.length - unavailable;
    let message =
      available +
      ' plugin' +
      (available === 1 ? '' : 's') +
      ' available';
    if (unavailable) {
      message += ', ' + unavailable + ' incompatible installed plugin' +
        (unavailable === 1 ? '' : 's');
    }
    if (updates) {
      message +=
        ', ' +
        updates +
        ' update' +
        (updates === 1 ? '' : 's');
    }
    status(message + '.');
  }

  document.getElementById('ph-refresh').onclick = () => refresh({ fresh: true });

  try {
    await loadBuiltInCatalogs();
  } catch (e) {
    BUILT_IN_CATALOGS = defaultBuiltInCatalogs();
    selectedCatalog = BUILT_IN_CATALOGS[0].url;
    status('Catalog index unavailable; using built-in catalog URLs.');
  }

  const config = await loadConfig();
  if (Array.isArray(config.extraCatalogs)) {
    extraCatalogs = normalizeExtraCatalogs(config.extraCatalogs);
  } else if (Array.isArray(config.catalogs)) {
    // Accept an early/legacy multi-catalog shape without surfacing any built-in
    // or compatibility feed as a removable custom catalog.
    extraCatalogs = normalizeExtraCatalogs(config.catalogs);
  } else if (config.catalog) {
    extraCatalogs = normalizeExtraCatalogs([config.catalog]);
  }

  renderCatalogs();
  await checkHubVersion();
  await refresh();
});
