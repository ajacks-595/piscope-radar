/* PiScope Radar — main client.
 *
 * Responsible for:
 *   • WebSocket connection + reconnection with backoff
 *   • In-memory aircraft + trail state
 *   • Sidebar rendering with filter/sort
 *   • Leaflet map with custom markers, trails, range rings, receiver marker
 *   • Aircraft selection sync across sidebar / map / detail
 *   • Detail panel with hexdb / adsbdb / planespotters / FlightAware sections
 *   • Settings modal
 *   • Browser notifications (military / emergency / watchlist)
 *   • Coordination with RadarSweep (radar.js) for the two radar themes
 */

const API = {
  ws: () => `${location.protocol === 'https:' ? 'wss:' : 'ws:'}//${location.host}/piscope/ws`,
  settings: '/piscope/api/settings',
  faKey: '/piscope/api/settings/fa-key',
  testConn: '/piscope/api/test-connection',
  hexdb: (hex) => `/piscope/api/enrich/hexdb/${encodeURIComponent(hex)}`,
  adsbdb: (callsign) => `/piscope/api/enrich/adsbdb/${encodeURIComponent(callsign)}`,
  photo: (hex) => `/piscope/api/enrich/photo/${encodeURIComponent(hex)}`,
  faBudget: '/piscope/api/flightaware/budget',
  faLookup: (callsign, confirm) => `/piscope/api/flightaware/${encodeURIComponent(callsign)}${confirm ? '?confirm_over_budget=true' : ''}`,
  openaipKey: '/piscope/api/settings/openaip-key',
  openaipTiles: '/piscope/api/tiles/openaip/{z}/{x}/{y}.png',
  events: (kind, limit) => `/piscope/api/events${kind ? `?kind=${kind}&limit=${limit||100}` : `?limit=${limit||100}`}`,
  stats: '/piscope/api/stats?days=7',
  health: '/piscope/api/health',
  replayTimeline: '/piscope/api/replay/timeline',
  replayAt: (ts) => `/piscope/api/replay/at?ts=${encodeURIComponent(ts)}`,
  coverage: '/piscope/api/coverage',
  heatmap: '/piscope/api/heatmap?top=3000',
  leaderboard: '/piscope/api/leaderboard?limit=30',
  analytics: (range) => `/piscope/api/analytics?range=${encodeURIComponent(range)}`,
  analyticsNotable: (range) => `/piscope/api/analytics/notable?range=${encodeURIComponent(range)}`,
  analyticsReturning: (range) => `/piscope/api/analytics/returning?range=${encodeURIComponent(range)}&min_days=2`,
  analyticsAircraft: (hex) => `/piscope/api/analytics/aircraft/${encodeURIComponent(hex)}`,
  analyticsExport: (kind) => `/piscope/api/analytics/export?kind=${encodeURIComponent(kind)}`,
  notes: (hex) => `/piscope/api/notes/${encodeURIComponent(hex)}`,
  webhooks: '/piscope/api/webhooks',
  webhookTest: '/piscope/api/webhooks/test',
  views: '/piscope/api/views',
  records: '/piscope/api/records',
  bookmarks: '/piscope/api/bookmarks',
  bookmark: (hex) => `/piscope/api/bookmarks/${encodeURIComponent(hex)}`,
  importDb: '/piscope/api/import',
};

const RADAR_THEMES = new Set(['radar', 'radarModern']);
const RADAR_VARIANTS = { radar: 'classic', radarModern: 'modern' };
// Theme used when the server has none stored. Keep in step with settings.DEFAULTS
// and the data-theme attribute on <html> in index.html.
const DEFAULT_THEME = 'midnight';

// Inline icon from the sprite in index.html. `name` is always a literal in this file.
const icon = (name, cls = '') => `<svg class="icon${cls ? ' ' + cls : ''}" aria-hidden="true"><use href="#i-${name}"/></svg>`;

// `maxZoom` is per-provider — applied when the tile layer is built, otherwise Leaflet
//  defaults to 18 and providers that don't reach that (notably OpenTopoMap @ 17) serve
//  blank tiles when the user zooms past their limit.
// `darkFilter: true` flags presets that should have a CSS invert+hue-rotate filter
//  applied, giving us "dark mode" variants of light maps (OSM Humanitarian etc.) without
//  adding new tile providers. The filter target is the .leaflet-tile-pane via a body
//  data-attribute toggled by applyTileLayerForTheme().
const TILE_PRESETS = {
  // (The six CartoDB presets — dark / light / voyager, with and without labels — were
  //  removed in 1.8.0: basemaps.cartocdn.com now answers every keyless request with an
  //  "API KEY REQUIRED" placeholder tile. A stored map_style naming one of them simply
  //  falls back to the theme default below.)
  // ----- Esri ArcGIS Online (free for non-commercial; light attribution) -----
  sat:         { url: 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}', attribution: 'Tiles © Esri', label: 'Satellite (Esri)', maxZoom: 19 },
  esriDark:    { url: 'https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/World_Dark_Gray_Base/MapServer/tile/{z}/{y}/{x}', attribution: 'Tiles © Esri', label: 'Dark Gray (Esri)', maxZoom: 16 },
  // The "Automatic" base for most themes: Esri's neutral canvases, recoloured by the
  // ACTIVE theme's --map-tint filter (themes.css) via #map[data-tile-filter="theme"],
  // so the map — most of the screen — carries the theme's hue instead of reading as
  // the same neutral grey under every dark theme.
  themed:      { url: 'https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/World_Dark_Gray_Base/MapServer/tile/{z}/{y}/{x}', attribution: 'Tiles © Esri', label: 'Dark, tinted to the theme (Esri)', maxZoom: 16, tint: 'theme' },
  themedLight: { url: 'https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/World_Light_Gray_Base/MapServer/tile/{z}/{y}/{x}', attribution: 'Tiles © Esri', label: 'Light, tinted to the theme (Esri)', maxZoom: 16, tint: 'theme' },
  // The fixed navy version of the same idea, selectable under any theme.
  esriMidnight:{ url: 'https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/World_Dark_Gray_Base/MapServer/tile/{z}/{y}/{x}', attribution: 'Tiles © Esri', label: 'Midnight Blue (Esri)', maxZoom: 16, tint: 'midnight' },
  esriLight:   { url: 'https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/World_Light_Gray_Base/MapServer/tile/{z}/{y}/{x}', attribution: 'Tiles © Esri', label: 'Light Gray (Esri)', maxZoom: 16 },
  esriTopo:    { url: 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Topo_Map/MapServer/tile/{z}/{y}/{x}', attribution: 'Tiles © Esri', label: 'Topographic (Esri)', maxZoom: 19 },
  esriStreet:  { url: 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Street_Map/MapServer/tile/{z}/{y}/{x}', attribution: 'Tiles © Esri', label: 'Streets (Esri)', maxZoom: 19 },
  esriOcean:   { url: 'https://server.arcgisonline.com/ArcGIS/rest/services/Ocean/World_Ocean_Base/MapServer/tile/{z}/{y}/{x}', attribution: 'Tiles © Esri', label: 'Ocean (Esri)', maxZoom: 13 },
  esriShaded:  { url: 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Shaded_Relief/MapServer/tile/{z}/{y}/{x}', attribution: 'Tiles © Esri', label: 'Shaded Relief (Esri)', maxZoom: 13 },
  esriPhysical:{ url: 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Physical_Map/MapServer/tile/{z}/{y}/{x}', attribution: 'Tiles © Esri', label: 'Physical (Esri)', maxZoom: 8 },
  esriTerrain: { url: 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Terrain_Base/MapServer/tile/{z}/{y}/{x}', attribution: 'Tiles © Esri', label: 'Terrain (Esri)', maxZoom: 13 },
  natgeo:      { url: 'https://server.arcgisonline.com/ArcGIS/rest/services/NatGeo_World_Map/MapServer/tile/{z}/{y}/{x}', attribution: 'Tiles © Esri / Nat Geo', label: 'NatGeo (Esri)', maxZoom: 16 },
  // ----- OSM and community tile servers -----
  osm:         { url: 'https://tile.openstreetmap.org/{z}/{x}/{y}.png', attribution: '© OpenStreetMap contributors', label: 'OpenStreetMap', maxZoom: 19 },
  osmHot:      { url: 'https://{s}.tile.openstreetmap.fr/hot/{z}/{x}/{y}.png', attribution: '© OpenStreetMap France, © OpenStreetMap', label: 'OSM Humanitarian', maxZoom: 20 },
  cyclosm:     { url: 'https://{s}.tile-cyclosm.openstreetmap.fr/cyclosm/{z}/{x}/{y}.png', attribution: '© CyclOSM, © OpenStreetMap', label: 'CyclOSM', maxZoom: 20 },
  terrain:     { url: 'https://{s}.tile.opentopomap.org/{z}/{x}/{y}.png', attribution: '© OpenTopoMap (CC-BY-SA)', label: 'Topographic (OTM)', maxZoom: 17 },
  // ----- Dark-filter variants of the most popular light maps (iteration 6) -----
  // Same tile URL, but the .leaflet-tile-pane gets a CSS invert + hue-rotate when this is
  // active. Gives us "dark OSM" / "dark OSM Humanitarian" without depending on a different
  // provider's uptime.
  osmDark:     { url: 'https://tile.openstreetmap.org/{z}/{x}/{y}.png', attribution: '© OpenStreetMap contributors', label: 'OpenStreetMap (Dark)', maxZoom: 19, darkFilter: true },
  osmHotDark:  { url: 'https://{s}.tile.openstreetmap.fr/hot/{z}/{x}/{y}.png', attribution: '© OpenStreetMap France, © OpenStreetMap', label: 'OSM Humanitarian (Dark)', maxZoom: 20, darkFilter: true },
  cyclosmDark: { url: 'https://{s}.tile-cyclosm.openstreetmap.fr/cyclosm/{z}/{x}/{y}.png', attribution: '© CyclOSM, © OpenStreetMap', label: 'CyclOSM (Dark)', maxZoom: 20, darkFilter: true },
  terrainDark: { url: 'https://{s}.tile.opentopomap.org/{z}/{x}/{y}.png', attribution: '© OpenTopoMap (CC-BY-SA)', label: 'Topographic OTM (Dark)', maxZoom: 17, darkFilter: true },
  esriStreetDark: { url: 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Street_Map/MapServer/tile/{z}/{y}/{x}', attribution: 'Tiles © Esri', label: 'Streets Esri (Dark)', maxZoom: 19, darkFilter: true },
};

// What "Automatic (follow theme)" means per theme. `themed` / `themedLight` pick up the
// theme's own tint; the rest are bases whose look IS the theme (satellite, a paper chart).
const THEME_DEFAULT_TILES = {
  // PiScope originals
  midnight: 'themed', light: 'themedLight', dark: 'themed',
  radar: 'themed', radarModern: 'themed', terminal: 'esriDark',
  tactical: 'sat', sectional: 'natgeo', nightVision: 'themed', highContrast: 'themed',
  // community palettes
  nord: 'themed', gruvbox: 'themed', dracula: 'themed', tokyoNight: 'themed',
  catppuccinMocha: 'themed', solarizedDark: 'themed', solarizedLight: 'themedLight',
  synthwave: 'themed',
};

// Aircraft silhouettes, nose-up on a 32-unit grid (generated by tools/gen-icons.js).
// One per broad airframe class so the map reads at a glance; `scale` is relative to
// the standard jet.
const AIRCRAFT_SHAPES = {
  jet:   { scale: 1, d: 'M16 1.6C17.2 1.6 17.9 3.9 17.9 6.4L17.9 11.3L20.4 12.9L20.4 11.6C20.4 10.9 22.2 10.9 22.2 11.6L22.2 14.1L29.9 19.1C30.6 19.6 30.5 21.2 29.6 20.9L17.9 17.9L17.5 24.4L22.3 27.9C22.9 28.4 22.7 29.7 21.9 29.5L16.9 28.2L16 30.4L15.1 28.2L10.1 29.5C9.3 29.7 9.1 28.4 9.7 27.9L14.5 24.4L14.1 17.9L2.4 20.9C1.5 21.2 1.4 19.6 2.1 19.1L9.8 14.1L9.8 11.6C9.8 10.9 11.6 10.9 11.6 11.6L11.6 12.9L14.1 11.3L14.1 6.4C14.1 3.9 14.8 1.6 16 1.6Z' },
  heavy: { scale: 1.2, d: 'M16 1C17.5 1 18.3 3.6 18.3 6.4L18.3 10.6L20.1 11.7L20.1 10.3C20.1 9.6 21.9 9.6 21.9 10.3L21.9 12.8L24.5 14.4L24.5 13.1C24.5 12.4 26.2 12.4 26.2 13.1L26.2 15.5L30.9 18.5C31.6 19 31.5 20.7 30.6 20.4L18.3 17.6L17.8 24.4L23.3 28.2C23.9 28.7 23.7 30 22.9 29.8L17 28.4L16 31L15 28.4L9.1 29.8C8.3 30 8.1 28.7 8.7 28.2L14.2 24.4L13.7 17.6L1.4 20.4C0.5 20.7 0.4 19 1.1 18.5L5.8 15.5L5.8 13.1C5.8 12.4 7.5 12.4 7.5 13.1L7.5 14.4L10.1 12.8L10.1 10.3C10.1 9.6 11.9 9.6 11.9 10.3L11.9 11.7L13.7 10.6L13.7 6.4C13.7 3.6 14.5 1 16 1Z' },
  light: { scale: 0.8, d: 'M16 3.4C17.3 3.4 17.6 5.4 17.6 7.4L17.6 10.2L29.6 10.6C30.6 10.7 30.6 13.9 29.6 14L17.5 14.6L16.9 23.6L21.4 24.2C22.2 24.3 22.2 26.6 21.4 26.7L16.7 27.1L16 28.8L15.3 27.1L10.6 26.7C9.8 26.6 9.8 24.3 10.6 24.2L15.1 23.6L14.5 14.6L2.4 14C1.4 13.9 1.4 10.7 2.4 10.6L14.4 10.2L14.4 7.4C14.4 5.4 14.7 3.4 16 3.4Z' },
  fast:  { scale: 0.92, d: 'M16 1.4C17 1.4 17.5 4.4 17.6 7.6L18.4 12.6L28.6 22.4C29.3 23.1 29 24.6 28.2 24.6L19.2 24.2L20.9 28.6C21.2 29.4 20.6 30.2 19.9 30L16.9 28.9L16 30.2L15.1 28.9L12.1 30C11.4 30.2 10.8 29.4 11.1 28.6L12.8 24.2L3.8 24.6C3 24.6 2.7 23.1 3.4 22.4L13.6 12.6L14.4 7.6C14.5 4.4 15 1.4 16 1.4Z' },
  heli:  { scale: 0.95, d: 'M16 6.2C19.4 6.2 20.3 9.6 20.3 12.6C20.3 16.2 18.4 18.2 17.1 19L16.8 26.2L19.9 26.6C20.6 26.7 20.6 28.6 19.9 28.7L16.6 29L16 29.6L15.4 29L12.1 28.7C11.4 28.6 11.4 26.7 12.1 26.6L15.2 26.2L14.9 19C13.6 18.2 11.7 16.2 11.7 12.6C11.7 9.6 12.6 6.2 16 6.2Z', rotor: 'M16 12.4L27 4.2M16 12.4L5 4.2M16 12.4L27 20.6M16 12.4L5 20.6' },
};
// ICAO type designators that are rotorcraft, for feeds that omit the emitter category.
const HELI_TYPES = /^(EC\d\d|H1[2-7]\d|H[2-9]\d|A1[0-8]9|AS\d\d|B06|B407|B412|B429|B505|R22|R44|R66|S61|S76|S92|MI\d+|CH47|NH90|UH1|LYNX|G2CA)$/;

// ADS-B emitter category → silhouette: A7 rotorcraft, A6 high-performance, A5 heavy,
// A1 light (B1 gliders / B4 ultralights share it). Everything else is the standard jet.
function markerShape(ac) {
  const cat = ac.category || '';
  if (cat === 'A7' || HELI_TYPES.test((ac.type_code || '').toUpperCase())) return 'heli';
  if (cat === 'A6') return 'fast';
  if (cat === 'A5') return 'heavy';
  if (cat === 'A1' || cat === 'B1' || cat === 'B4') return 'light';
  return 'jet';
}
function markerSvg(shape) {
  const s = AIRCRAFT_SHAPES[shape] || AIRCRAFT_SHAPES.jet;
  return `<svg viewBox="0 0 32 32">${s.rotor ? `<path class="rotor" d="${s.rotor}"/>` : ''}<path d="${s.d}"/></svg>`;
}
// The glyph sits in a non-rotating outer marker so labels can sit beside the icon
// without spinning; updateMarkerVisual() drops the right silhouette into the wrap.
const MARKER_HTML = '<div class="ac-svg-wrap"></div><div class="ac-label" hidden></div>';
// In-memory route cache (mirrors the server one) for use in map labels.
// Maps callsign -> { origin_iata, destination_iata } or null if no route exists.
const _routeCache = new Map();
const _routeInFlight = new Set();
const _routeRetryAt = new Map();   // callsign -> epoch ms before which we don't re-ask

const state = {
  aircraft: new Map(),
  trails: new Map(),
  receiver: null,
  connectionState: 'idle',
  selectedHex: null,
  settings: {},
  filters: {
    text: '',
    category: 'all',
    altMin: 0,
    altMax: 60000,
    distMax: 500,
    showGround: true,
    sort: 'distance',
  },
  notifiedHexes: new Set(),
  enrichmentCache: { hexdb: new Map(), adsbdb: new Map(), photo: new Map() },
  selectedEnrichment: null,
  /* Feature flags */
  audioEnabled: false,
  audioDirectional: true,
  follow: false,
  replayActive: false,
  replayTimestamps: [],     // ascending list of available snapshot ts
  replayLiveSnapshot: null, // last live WS payload, restored when leaving replay
  eventsUnread: 0,
};

/* Theme-derived colours.  Reading them per marker every tick triggers a costly style recalc, so
 * we capture them once when the theme changes and serve hot-path lookups from this object. */
const themeColors = {
  ground: '#888', low: '#0f0', mid: '#ff0', high: '#f80', veryHigh: '#f00',
  accent: '#0f0', accentMuted: '#0a0', mapTrail: '#0a0', mapRangeRing: '#066',
};

// Bumped on every theme change. The marker and trail diff-skip caches fold it into
// their keys — without it a parked aircraft (or a trail that hasn't grown) kept the
// previous theme's colours until it next moved.
let themeEpoch = 0;

function refreshThemeColorCache() {
  themeEpoch += 1;
  const cs = getComputedStyle(document.documentElement);
  themeColors.ground    = cs.getPropertyValue('--band-ground').trim()    || themeColors.ground;
  themeColors.low       = cs.getPropertyValue('--band-low').trim()       || themeColors.low;
  themeColors.mid       = cs.getPropertyValue('--band-mid').trim()       || themeColors.mid;
  themeColors.high      = cs.getPropertyValue('--band-high').trim()      || themeColors.high;
  themeColors.veryHigh  = cs.getPropertyValue('--band-very-high').trim() || themeColors.veryHigh;
  themeColors.accent    = cs.getPropertyValue('--accent').trim()         || themeColors.accent;
  themeColors.accentMuted = cs.getPropertyValue('--accent-muted').trim() || themeColors.accentMuted;
  themeColors.mapTrail  = cs.getPropertyValue('--map-trail').trim()      || themeColors.mapTrail;
  themeColors.mapRangeRing = cs.getPropertyValue('--map-range-ring').trim() || themeColors.mapRangeRing;
}

let map = null;
let markersLayer = null;
let trailsLayer = null;
let ringsLayer = null;
let receiverMarker = null;
let routeLineLayer = null;
let tileLayer = null;
let aeroOverlayLayer = null;
let weatherOverlayLayer = null;
let heatmapLayer = null;
let terminatorLayer = null;
let radar = null;
let radarCanvas = null;
let radarCtx = null;
let coordGridEl = null;
let coordGridResize = null;   // bound resize handler, so it can be detached (see removeCoordinateGrid)
let aircraftMarkers = new Map();
let aircraftTrails = new Map();
let detailPhotos = [];
let detailPhotoIndex = 0;
let webhooksCache = [];      // last-loaded webhook list, in-flight edits
let savedViewsCache = [];
let bookmarkedHexes = new Set();   // mirror of /api/bookmarks for instant ★ rendering

// ---------- WebSocket client ----------

class PiScopeClient {
  constructor() {
    this.ws = null;
    this.backoff = 1000;
    this.maxBackoff = 30000;
    this.alive = false;
    this.lastFrameAt = 0;
    this._staleTimer = setInterval(() => this._checkStale(), 5000);
  }

  _checkStale() {
    if (!this.lastFrameAt) return;
    const interval = Math.max(2, parseInt(state.settings?.poll_interval, 10) || 2) * 1000;
    const limit = Math.max(15000, interval * 5);
    if (Date.now() - this.lastFrameAt > limit && state.connectionState !== 'offline') {
      state.connectionState = 'offline';
      updateConnectionPill();
    }
  }

  connect() {
    try {
      this.ws = new WebSocket(API.ws());
    } catch (e) {
      console.error('WS construction failed', e);
      this._scheduleReconnect();
      return;
    }
    this.ws.addEventListener('open', () => {
      this.alive = true;
      this.backoff = 1000;
      console.info('PiScope Radar WS connected');
    });
    this.ws.addEventListener('message', (ev) => {
      this.lastFrameAt = Date.now();
      try {
        const data = JSON.parse(ev.data);
        this._handle(data);
      } catch (e) {
        console.warn('bad WS payload', e);
      }
    });
    this.ws.addEventListener('close', () => {
      this.alive = false;
      state.connectionState = 'offline';
      updateConnectionPill();
      this._scheduleReconnect();
    });
    this.ws.addEventListener('error', () => {
      // close handler will reconnect
    });
  }

  _scheduleReconnect() {
    setTimeout(() => this.connect(), this.backoff);
    this.backoff = Math.min(this.maxBackoff, this.backoff * 1.7);
  }

  _handle(data) {
    if (data.type === 'ping') return;
    if (data.type === 'aircraft_update') {
      // Embed `refresh=slow|normal` coalesces renders to bound CPU when the
      // page is in a backgrounded iframe. `realtime` (default in non-embed)
      // skips the wrapper. See applyEmbedPostInit for window.__embedRefreshMs.
      if (window.__embed && window.__embedRefreshMs > 0) {
        embedScheduleAircraftUpdate(data, applyAircraftUpdate);
      } else {
        applyAircraftUpdate(data);
      }
    }
  }
}

// ---------- Apply WS update ----------

/* ---------- Audio engine ----------------------------------------------------
 * Web Audio chimes for alerts. Lazily-initialised so we don't grab the AudioContext
 * until the user has interacted with the page (browser autoplay policy). */
let audioCtx = null;
function ensureAudioContext() {
  if (audioCtx) return audioCtx;
  try {
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return null;
    audioCtx = new AC();
  } catch (e) { return null; }
  return audioCtx;
}
function chime({ pitch = 880, duration = 0.18, pan = 0, double = false } = {}) {
  const ctx = ensureAudioContext();
  if (!ctx) return;
  if (ctx.state === 'suspended') ctx.resume().catch(() => {});
  const make = (freq, when) => {
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = 'sine';
    osc.frequency.value = freq;
    gain.gain.value = 0;
    let lastNode = gain;
    if (state.audioDirectional && typeof ctx.createStereoPanner === 'function') {
      const panner = ctx.createStereoPanner();
      panner.pan.value = Math.max(-1, Math.min(1, pan));
      gain.connect(panner);
      lastNode = panner;
    }
    lastNode.connect(ctx.destination);
    osc.connect(gain);
    gain.gain.linearRampToValueAtTime(0.15, when + 0.01);
    gain.gain.exponentialRampToValueAtTime(0.0001, when + duration);
    osc.start(when);
    osc.stop(when + duration + 0.05);
  };
  const now = ctx.currentTime;
  make(pitch, now);
  if (double) make(pitch * 1.5, now + duration * 0.6);
}

function chimeFor(kind, ac) {
  const pan = computePanForAircraft(ac);
  switch (kind) {
    case 'emergency': return chime({ pitch: 1320, duration: 0.25, pan, double: true });
    case 'military':  return chime({ pitch: 660,  duration: 0.22, pan, double: false });
    case 'watchlist': return chime({ pitch: 990,  duration: 0.18, pan, double: false });
  }
}

function computePanForAircraft(ac) {
  if (!state.audioDirectional || !state.receiver || !ac || ac.lat == null || ac.lon == null) return 0;
  // Stereo pan = sin(bearing). Aircraft to the east → right ear; west → left.
  const lat1 = state.receiver.lat * Math.PI / 180;
  const lat2 = ac.lat * Math.PI / 180;
  const dLon = (ac.lon - state.receiver.lon) * Math.PI / 180;
  const y = Math.sin(dLon) * Math.cos(lat2);
  const x = Math.cos(lat1) * Math.sin(lat2) - Math.sin(lat1) * Math.cos(lat2) * Math.cos(dLon);
  return Math.sin(Math.atan2(y, x));
}

/* ---------- Closest Point of Approach (ETA to overhead) -------------------- */
function etaToOverhead(ac) {
  // Treat aircraft as moving in a straight line at its current track + ground speed and find
  // when it minimises distance to the receiver. Returns { minutes, distance_nm } or null.
  if (!state.receiver || ac == null) return null;
  if (ac.lat == null || ac.lon == null) return null;
  if (ac.ground_speed == null || ac.ground_speed < 30) return null;
  const track = ac.track ?? ac.heading;
  if (track == null) return null;
  // Convert lat/lon offsets to nm.
  const NM_PER_DEG_LAT = 60;
  const cosLat = Math.cos(state.receiver.lat * Math.PI / 180);
  const dxNm = (ac.lon - state.receiver.lon) * NM_PER_DEG_LAT * cosLat;
  const dyNm = (ac.lat - state.receiver.lat) * NM_PER_DEG_LAT;
  // Velocity vector in nm/min (track is degrees from north, clockwise).
  const trackRad = track * Math.PI / 180;
  const speedNmPerMin = ac.ground_speed / 60;
  const vx =  speedNmPerMin * Math.sin(trackRad);
  const vy =  speedNmPerMin * Math.cos(trackRad);
  // CPA time: t = -(r·v) / |v|².
  const speedSq = vx * vx + vy * vy;
  if (speedSq < 1e-6) return null;
  const t = -((dxNm * vx) + (dyNm * vy)) / speedSq;
  if (t <= 0) return null;     // aircraft is moving away
  const cpaDx = dxNm + vx * t;
  const cpaDy = dyNm + vy * t;
  const cpaDist = Math.sqrt(cpaDx * cpaDx + cpaDy * cpaDy);
  return { minutes: t, distance_nm: cpaDist };
}

// Resolved by the first aircraft frame from either source (WS snapshot or REST
// fallback) — init() waits on it so the boot sequence (and __piscopeReady) follows
// the first render, as it did when init awaited the REST fetch outright.
let _onFirstAircraftFrame = null;

function applyAircraftUpdate(data) {
  if (_onFirstAircraftFrame) { _onFirstAircraftFrame(); _onFirstAircraftFrame = null; }
  state.connectionState = data.connection_state || 'polling';
  state.receiver = data.receiver || state.receiver;
  state.feedNow = data.now;
  // Replay mode owns the map/sidebar while it's active. A live WS frame arrives
  // every ~2 s; without this guard it overwrote state.aircraft and re-rendered,
  // so a scrubbed replay frame survived at most one poll before snapping back to
  // live (clock still showing the old timestamp). Keep the latest live frame for
  // the "return to live" path and refresh only the connection pill; leave the
  // rendered replay frame untouched.
  if (state.replayActive) {
    state.replayLiveSnapshot = data;
    updateConnectionPill();
    return;
  }

  state.aircraft.clear();
  for (const ac of data.aircraft || []) {
    state.aircraft.set(ac.hex, ac);
  }
  // Trail handling:
  //   - On initial connect / REST fallback the backend ships `trails_full: true` plus the
  //     full historical `trails` dict — replace local state.
  //   - On regular WS broadcasts the backend ships `trail_appends` — one new point per
  //     aircraft that moved this poll — and we merge them into the existing local trails.
  //   This cuts WS bandwidth by ~70% at the cost of a tiny amount of client merge logic.
  if (data.trails_full && data.trails) {
    state.trails.clear();
    for (const [hex, pts] of Object.entries(data.trails)) state.trails.set(hex, pts);
  } else if (data.trail_appends) {
    const trailLen = parseInt(state.settings?.trail_length, 10) || 30;
    for (const [hex, point] of Object.entries(data.trail_appends)) {
      let trail = state.trails.get(hex);
      if (!trail) { trail = []; state.trails.set(hex, trail); }
      trail.push(point);
      while (trail.length > trailLen) trail.shift();
    }
    // Drop trails for aircraft no longer in the feed (mirrors backend GC).
    for (const hex of [...state.trails.keys()]) {
      if (!state.aircraft.has(hex)) {
        // Keep stale trails for ~2 minutes so they fade gracefully on the map.
        const last = state.trails.get(hex);
        const lastTs = last?.length ? last[last.length - 1][2] : 0;
        if ((data.now || Date.now() / 1000) - lastTs > 120) state.trails.delete(hex);
      }
    }
  }

  updateConnectionPill();
  updateAircraftCount();
  updateReceiverLabel();
  updateRangeStat();
  renderSidebar();
  refreshMapMarkers();
  refreshTrails();
  refreshRangeRings();
  refreshReceiverMarker();
  updateDetailLiveSection();
  fireNotifications();

  // On the first message with data, snap the viewport to where the action is so the user
  // doesn't have to hunt for their aircraft.
  if (!state.didInitialFit && (state.aircraft.size > 0 || state.receiver)) {
    state.didInitialFit = true;
    fitToData();
  }

  // URL-deeplinked selection — apply once the shared aircraft actually appears in the feed.
  // Otherwise we'd lose the selection on first paint (the list is empty during init()).
  if (state._pendingSelect && state.aircraft.has(state._pendingSelect)) {
    const target = state._pendingSelect;
    state._pendingSelect = null;
    selectAircraft(target, { pan: true });
  }

  if (radar) {
    radar.setReceiver(state.receiver);
    radar.setAircraft([...state.aircraft.values()].map((a) => ({
      hex: a.hex, lat: a.lat, lon: a.lon, heading: a.heading, altBand: a.altitude_band,
    })));
  }

  // Trigger route enrichment for visible aircraft when full-info labels are on.
  maybePrefetchRoutes();

  // Follow mode — keep the selected aircraft centred as new positions arrive.
  if (state.follow && state.selectedHex) {
    const ac = state.aircraft.get(state.selectedHex);
    if (ac && ac.lat != null) panToVisible([ac.lat, ac.lon], { animate: true, duration: 0.6 });
  }

  // Keep the most recent live snapshot for replay's "live" return path.
  state.replayLiveSnapshot = data;
}

// ---------- Topbar status ----------

const CONNECTION_LABELS = { polling: 'Live', idle: 'Idle', error: 'Feed error' };

function updateConnectionPill() {
  const el = document.getElementById('connection-pill');
  // The backend reports idle | polling | error; replay is a client-side state on top.
  const st = state.replayActive ? 'replay' : state.connectionState;
  const cls = `pill ${st}`;
  if (el.className !== cls) el.className = cls;
  const label = state.replayActive ? 'Replay' : (CONNECTION_LABELS[st] || st);
  if (el.textContent !== label) el.textContent = label;
}

function updateAircraftCount() {
  document.getElementById('aircraft-count').textContent = state.aircraft.size;
}

function updateReceiverLabel() {
  const el = document.getElementById('receiver-loc');
  if (state.receiver) {
    el.textContent = `${state.receiver.lat.toFixed(2)}, ${state.receiver.lon.toFixed(2)}`;
  } else {
    el.textContent = 'no receiver';
  }
}

// Furthest aircraft in the feed right now — a glanceable "how is reception".
function updateRangeStat() {
  const wrap = document.getElementById('range-stat');
  const el = document.getElementById('range-max');
  if (!wrap || !el) return;
  let max = 0;
  for (const ac of state.aircraft.values()) {
    if (ac.distance_nm != null && ac.distance_nm > max) max = ac.distance_nm;
  }
  wrap.hidden = !(max > 0);
  setText(el, Math.round(max));
}

// Write text only when it changed (avoids needless DOM churn on every poll).
function setText(target, text) {
  const el = typeof target === 'string' ? document.getElementById(target) : target;
  if (!el) return;
  const s = String(text);
  if (el.textContent !== s) el.textContent = s;
}

// ---------- Sidebar ----------

function passesFilters(ac) {
  const f = state.filters;
  if (!f.showGround && ac.on_ground) return false;
  if (f.text) {
    const t = f.text.toLowerCase();
    const haystack = [ac.callsign, ac.registration, ac.hex, ac.type_code].filter(Boolean).join(' ').toLowerCase();
    if (!haystack.includes(t)) return false;
  }
  if (f.category !== 'all') {
    if (f.category === 'military' && !ac.military) return false;
    if (f.category === 'commercial' && !isCommercial(ac)) return false;
    if (f.category === 'ga' && !isGA(ac)) return false;
    if (f.category === 'heli' && !isHelicopter(ac)) return false;
  }
  const alt = ac.altitude_baro;
  if (alt != null) {
    if (alt < f.altMin || alt > f.altMax) return false;
  }
  if (ac.distance_nm != null && ac.distance_nm > f.distMax) return false;
  return true;
}

function isCommercial(ac) {
  if (!ac.category) return !ac.military && ac.callsign;
  return /^A[1-5]$/.test(ac.category);
}
function isGA(ac) {
  if (!ac.category) return false;
  return ac.category === 'A1' || ac.category === 'A0';
}
function isHelicopter(ac) {
  return ac.category === 'A7' || (ac.type_code || '').startsWith('H');
}

function compareAircraft(a, b) {
  const dir = 1;
  const key = state.filters.sort;
  const f = (v, fallback = Infinity) => (v == null ? fallback : v);
  switch (key) {
    case 'callsign': return (a.display_name || '').localeCompare(b.display_name || '') * dir;
    case 'altitude': return (f(a.altitude_baro, -1) - f(b.altitude_baro, -1)) * -dir; // descending
    case 'speed':    return (f(a.ground_speed, -1) - f(b.ground_speed, -1)) * -dir;
    case 'signal':   return (f(a.rssi, -1000) - f(b.rssi, -1000)) * -dir;
    case 'distance':
    default:
      return (f(a.distance_nm) - f(b.distance_nm)) * dir;
  }
}

/* Diff-based sidebar rendering: re-using existing <li> elements keyed by hex and updating
 * their text content in place is ~10× cheaper than rebuilding 400 DOM nodes every poll.
 * The row layout is cached in a closure-scoped Map so we don't repeatedly query the DOM. */
const sidebarRows = new Map();   // hex → { li, refs: { callsign, typeReg, altitude, speed, dot } }

function renderSidebar() {
  const list = document.getElementById('aircraft-list');
  const all = [...state.aircraft.values()];
  const visible = all.filter(passesFilters).sort(compareAircraft);
  const visibleHexes = new Set(visible.map((a) => a.hex));

  // Remove rows that no longer pass filters.
  for (const [hex, row] of sidebarRows) {
    if (!visibleHexes.has(hex)) {
      row.li.remove();
      sidebarRows.delete(hex);
    }
  }

  // Walk the desired order and either move existing rows or create new ones.
  let prev = null;
  for (const ac of visible) {
    let row = sidebarRows.get(ac.hex);
    if (!row) {
      row = createSidebarRow(ac);
      sidebarRows.set(ac.hex, row);
    }
    updateSidebarRow(row, ac);
    // Insert after `prev` if not already there (avoids unnecessary moves).
    const expectedNextSibling = prev ? prev.nextSibling : list.firstChild;
    if (row.li !== expectedNextSibling) {
      list.insertBefore(row.li, expectedNextSibling);
    }
    prev = row.li;
  }
  updateListSummary(all, visible.length);
}

// Category chips, the "N aircraft" line and the empty state above/around the list.
function updateListSummary(all, shown) {
  // Chip counts are per class across the whole feed (independent of the other
  // filters), so "Military 3" is visible before you filter for it.
  const counts = { commercial: 0, military: 0, ga: 0, heli: 0 };
  for (const ac of all) {
    if (ac.military) counts.military++;
    if (isCommercial(ac)) counts.commercial++;
    if (isGA(ac)) counts.ga++;
    if (isHelicopter(ac)) counts.heli++;
  }
  for (const k of Object.keys(counts)) setText(`cat-n-${k}`, counts[k].toLocaleString());
  setText('cat-n-all', all.length.toLocaleString());
  setText('list-count', shown.toLocaleString());
  setText('list-count-label', shown === all.length ? 'aircraft' : `of ${all.length.toLocaleString()} shown`);
  const empty = document.getElementById('list-empty');
  if (empty) {
    const isEmpty = shown === 0;
    if (empty.hidden === isEmpty) empty.hidden = !isEmpty;
    if (isEmpty) {
      const none = all.length === 0;
      setText('list-empty-text', none ? 'No aircraft in range right now.' : 'No aircraft match these filters.');
      const reset = document.getElementById('list-empty-reset');
      if (reset) reset.hidden = none;
    }
  }
}

function createSidebarRow(ac) {
  const li = document.createElement('li');
  li.className = 'aircraft-row';
  li.dataset.hex = ac.hex;
  // Build the static skeleton once. We'll update text and class state in updateSidebarRow.
  li.innerHTML = `
    <span class="alt-dot"></span>
    <div class="aircraft-info">
      <div class="callsign"><span class="callsign-text"></span><span class="badges"></span></div>
      <div class="type-reg"><span class="type-reg-text"></span><span class="source-dot"></span></div>
    </div>
    <div class="aircraft-stats">
      <span class="altitude"><span class="alt-text"></span> <span class="trend"></span></span>
      <span class="speed-dist"></span>
    </div>
  `;
  li.addEventListener('click', () => selectAircraft(ac.hex, { pan: true }));
  return {
    li,
    refs: {
      dot: li.querySelector('.alt-dot'),
      callsign: li.querySelector('.callsign-text'),
      badges: li.querySelector('.badges'),
      typeReg: li.querySelector('.type-reg-text'),
      altitude: li.querySelector('.alt-text'),
      trend: li.querySelector('.trend'),
      speedDist: li.querySelector('.speed-dist'),
      sourceDot: li.querySelector('.source-dot'),
    },
  };
}

function updateSidebarRow(row, ac) {
  const r = row.refs;
  // Cheap per-field guards — only touch the DOM when the value actually changes.
  const name = ac.display_name;
  if (r.callsign.textContent !== name) r.callsign.textContent = name;
  const typeReg = [ac.type_code, ac.registration].filter(Boolean).join(' · ') || ' ';
  if (r.typeReg.textContent !== typeReg) r.typeReg.textContent = typeReg;
  const altText = formatAltitude(ac);
  if (r.altitude.textContent !== altText) r.altitude.textContent = altText;
  const trend = ac.vertical_trend === 'climb' ? 'climb' : (ac.vertical_trend === 'descent' ? 'descent' : 'level');
  if (r.trend.dataset.t !== trend) {
    r.trend.dataset.t = trend;
    r.trend.className = `trend ${trend}`;
    r.trend.textContent = trend === 'climb' ? '↑' : (trend === 'descent' ? '↓' : '');
  }
  const speedDist = `${formatSpeed(ac)} · ${formatDistance(ac)}`;
  if (r.speedDist.textContent !== speedDist) r.speedDist.textContent = speedDist;

  // Badges only re-render when their set changes.
  const badgesKey = `${ac.military}|${ac.is_emergency_squawk}|${isWatchlisted(ac)}`;
  if (r.badges.dataset.key !== badgesKey) {
    r.badges.dataset.key = badgesKey;
    r.badges.innerHTML = badgesFor(ac);
  }

  // Heading glyph: tinted by altitude band, turned to the aircraft's heading in 5°
  // steps (so a gentle turn doesn't write a style on every poll).
  const band = ac.altitude_band || '';
  if (r.dot.dataset.band !== band) {
    r.dot.dataset.band = band;
    r.dot.style.background = bandColorVar(band);
  }
  const hdg = String(ac.heading != null ? Math.round(ac.heading / 5) * 5 : 0);
  if (r.dot.dataset.hdg !== hdg) {
    r.dot.dataset.hdg = hdg;
    r.dot.style.transform = `rotate(${hdg}deg)`;
  }
  // Source tag: ADS-B is the norm and stays quiet; MLAT / TIS-B / Mode-S get a tag.
  const sourceCls = sourceClass(ac.data_source);
  if (r.sourceDot.dataset.cls !== sourceCls) {
    r.sourceDot.className = `source-dot ${sourceCls}`;
    r.sourceDot.dataset.cls = sourceCls;
    r.sourceDot.textContent = ['mlat', 'tisb', 'modes'].includes(sourceCls) ? sourceLabel(ac.data_source) : '';
    r.sourceDot.title = ac.data_source || '';
  }
  row.li.classList.toggle('selected', ac.hex === state.selectedHex);
}

function badgesFor(ac) {
  const out = [];
  if (ac.military) out.push(`<span class="badge mil" title="${escapeHtml(ac.military_reason ? `Military — ${ac.military_reason}` : 'Military')}">MIL</span>`);
  if (ac.is_emergency_squawk) out.push(`<span class="badge emg" title="Squawk ${escapeHtml(ac.squawk)}">EMG</span>`);
  if (isWatchlisted(ac)) out.push('<span class="badge wch" title="Watchlist">WCH</span>');
  return out.join('');
}

function isWatchlisted(ac) {
  const list = (state.settings.watchlist || '').split(',').map((s) => s.trim().toUpperCase()).filter(Boolean);
  if (!list.length) return false;
  const keys = [ac.callsign, ac.registration, ac.hex].filter(Boolean).map((s) => s.toUpperCase());
  return keys.some((k) => list.includes(k));
}

function bandColorVar(band) {
  switch (band) {
    case 'ground':    return 'var(--band-ground)';
    case 'low':       return 'var(--band-low)';
    case 'mid':       return 'var(--band-mid)';
    case 'high':      return 'var(--band-high)';
    case 'very_high': return 'var(--band-very-high)';
    default:          return 'var(--accent)';
  }
}

function formatAltitude(ac) {
  if (ac.on_ground) return 'GND';
  if (ac.altitude_baro == null) return '—';
  return `${ac.altitude_baro.toLocaleString()} ft`;
}
function formatSpeed(ac) {
  if (ac.ground_speed == null) return '— kt';
  return `${Math.round(ac.ground_speed)} kt`;
}
function formatDistance(ac) {
  if (ac.distance_nm == null) return '— nm';
  return `${ac.distance_nm.toFixed(0)} nm`;
}

function sourceClass(src) {
  if (!src) return 'other';
  if (src.startsWith('adsb')) return 'adsb';
  if (src === 'mlat') return 'mlat';
  if (src.startsWith('tisb')) return 'tisb';
  if (src === 'mode_s') return 'modes';
  return 'other';
}

function escapeHtml(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

// ---------- Map setup ----------

function setupMap() {
  // The full app has its own control rail (#map-controls); Leaflet's built-in zoom
  // control is kept only for embed mode, where the rail is stripped with the chrome.
  map = L.map('map', { zoomControl: !!window.__embed, attributionControl: true }).setView([54, -2], 6);
  // Expose for debugging from the console / preview tools.
  window.__map = map;
  markersLayer = L.layerGroup().addTo(map);
  trailsLayer = L.layerGroup().addTo(map);
  ringsLayer = L.layerGroup().addTo(map);
  routeLineLayer = L.layerGroup().addTo(map);

  applyTileLayerForTheme();

  // Radar canvas
  radarCanvas = document.getElementById('radar-canvas');
  radarCtx = radarCanvas.getContext('2d');
  radar = new RadarSweep(radarCanvas, radarCtx);
  radar.setMap(map);
  radar.onSnapshotChange = () => refreshMapMarkers();

  const resize = () => {
    radar.resize();
    map.invalidateSize();
    refreshMapMarkers();
  };
  resize();
  window.addEventListener('resize', resize);
  // Also catch layout changes that don't fire window resize (e.g. responsive panel toggle, modal open).
  const ro = new ResizeObserver(() => resize());
  ro.observe(document.querySelector('.map-section'));
  // Leaflet handles marker / polyline re-projection natively on pan/zoom — we don't need
  // to rebuild any of them per event. The only state we DO need to sync is the label-pane
  // data attribute (`data-labels-zoomed-out` flips at the configured zoom threshold),
  // and that's cheap to check on `zoomend`.
  map.on('zoomend', syncLabelPaneAttrs);

  // Right-click anywhere on the empty map → menu with "Set receiver here". Marker
  // contextmenu handlers stopPropagation so this only fires on background clicks.
  map.on('contextmenu', (e) => {
    const { lat, lng } = e.latlng;
    showContextMenu(e.originalEvent.clientX, e.originalEvent.clientY, [
      { label: `Set receiver here (${lat.toFixed(3)}, ${lng.toFixed(3)})`,
        run: () => setReceiverLocation(lat, lng) },
      { label: 'Copy coords to clipboard',
        run: () => copyText(`${lat.toFixed(5)}, ${lng.toFixed(5)}`, 'Coords copied') },
    ]);
  });

  // Initial pane attribute write so the CSS knows what mode to use immediately.
  syncLabelPaneAttrs();
}

async function setReceiverLocation(lat, lon) {
  // Sanity check — coords outside [-90,90] / [-180,180] are usually a typo or DMS-vs-decimal
  // mix-up; reject loudly rather than silently sending nonsense to adsb.lol.
  if (!Number.isFinite(lat) || lat < -90 || lat > 90 ||
      !Number.isFinite(lon) || lon < -180 || lon > 180) {
    toast(`Invalid coords (${lat}, ${lon}) — latitude must be -90..90, longitude -180..180.`);
    return;
  }
  state.settings.receiver_lat = lat;
  state.settings.receiver_lon = lon;
  // Keep global feed centre in sync so adsb.lol queries also recentre.
  state.settings.global_center_lat = lat;
  state.settings.global_center_lon = lon;
  await fetch(API.settings, { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ receiver_lat: lat, receiver_lon: lon,
                            global_center_lat: lat, global_center_lon: lon }) });
  state.receiver = { lat, lon };
  refreshReceiverMarker();
  refreshRangeRings();
  if (radar) radar.setReceiver(state.receiver);
  // Refresh any open Settings → Connection inputs so they reflect the new values.
  const latI = document.getElementById('setting-global-lat');
  const lonI = document.getElementById('setting-global-lon');
  const rlatI = document.getElementById('setting-receiver-lat');
  const rlonI = document.getElementById('setting-receiver-lon');
  if (latI) latI.value = lat;
  if (lonI) lonI.value = lon;
  if (rlatI) rlatI.value = lat;
  if (rlonI) rlonI.value = lon;
  toast(`Receiver set to ${lat.toFixed(3)}, ${lon.toFixed(3)}`);
}

// "Pick on map" mode — primes the map for a single click that becomes the receiver location.
// Works on any device (touch or pointer) and is more discoverable than right-click.
let _pickMode = false;
function enterPickMode() {
  if (_pickMode) return;
  _pickMode = true;
  closeSettings();
  // Visual hint
  const mapEl = document.getElementById('map');
  mapEl.style.cursor = 'crosshair';
  toast('Click on the map to set your receiver location. Esc to cancel.');
  const onClick = (e) => { finish(e.latlng.lat, e.latlng.lng); };
  const onKey  = (e) => { if (e.key === 'Escape') finish(); };
  function finish(lat, lon) {
    if (!_pickMode) return;
    _pickMode = false;
    mapEl.style.cursor = '';
    map.off('click', onClick);
    document.removeEventListener('keydown', onKey);
    if (lat != null) setReceiverLocation(lat, lon);
  }
  map.on('click', onClick);
  document.addEventListener('keydown', onKey);
}

/* The map is full-bleed underneath the floating panels, so "the middle of the map" is
 * not the middle of what the user can see. mapInsets() reports how far the chrome
 * reaches in from each edge (px); the helpers below fit and pan relative to the clear
 * area. offsetWidth/offsetLeft ignore CSS transforms, so the numbers are right even
 * while a panel is mid-slide. */
function mapInsets() {
  const out = { top: 0, right: 0, bottom: 0, left: 0 };
  if (window.__embed) return out;
  const root = document.documentElement;
  const topbar = document.getElementById('topbar');
  const sidebar = document.getElementById('sidebar');
  const detail = document.getElementById('detail');
  const gap = topbar ? topbar.offsetTop : 12;
  if (topbar) out.top = topbar.offsetTop + topbar.offsetHeight;
  if (sidebar && !isDrawerLayout() && root.dataset.sidebar !== 'collapsed') {
    out.left = sidebar.offsetLeft + sidebar.offsetWidth;
  }
  if (detail && root.dataset.detail === 'open') {
    if (isPhoneLayout()) out.bottom = detail.offsetHeight;   // bottom sheet
    else out.right = detail.offsetWidth + gap;
  }
  return out;
}
// Breakpoints mirror app.css: the list is a drawer at ≤860px, the detail panel a
// bottom sheet at ≤640px.
function isDrawerLayout() { return window.matchMedia('(max-width: 860px)').matches; }
function isPhoneLayout() { return window.matchMedia('(max-width: 640px)').matches; }

function fitToData() {
  if (!map) return;
  const positions = [...state.aircraft.values()]
    .filter((a) => a.lat != null && a.lon != null)
    .map((a) => [a.lat, a.lon]);
  if (state.receiver) positions.push([state.receiver.lat, state.receiver.lon]);
  if (positions.length === 0) return;
  const bounds = L.latLngBounds(positions);
  const ins = mapInsets();
  const pad = 36;
  map.fitBounds(bounds, {
    paddingTopLeft: [ins.left + pad, ins.top + pad],
    paddingBottomRight: [ins.right + pad, ins.bottom + pad],
    maxZoom: 9,
  });
}

// Where the map must be centred for `latlng` to sit mid-way across the clear area.
function centerForVisible(latlng, zoom) {
  const ins = mapInsets();
  const dx = (ins.left - ins.right) / 2;
  const dy = (ins.top - ins.bottom) / 2;
  if (!dx && !dy) return L.latLng(latlng);
  return map.unproject(map.project(latlng, zoom).subtract([dx, dy]), zoom);
}

function panToVisible(latlng, opts) {
  if (!map) return;
  map.panTo(centerForVisible(latlng, map.getZoom()), opts);
}

// Nudge the map just enough to bring `latlng` out from under a panel. Used when an
// aircraft is picked on the map itself, where re-centring would be disorienting.
function ensureVisible(latlng) {
  if (!map) return;
  const ins = mapInsets();
  const size = map.getSize();
  const pt = map.latLngToContainerPoint(latlng);
  const m = 48;
  let dx = 0;
  let dy = 0;
  if (pt.x < ins.left + m) dx = pt.x - (ins.left + m);
  else if (pt.x > size.x - ins.right - m) dx = pt.x - (size.x - ins.right - m);
  if (pt.y < ins.top + m) dy = pt.y - (ins.top + m);
  else if (pt.y > size.y - ins.bottom - m) dy = pt.y - (size.y - ins.bottom - m);
  if (dx || dy) map.panBy([dx, dy], { animate: true, duration: 0.35 });
}

function recenterOnReceiver() {
  if (!map || !state.receiver) return;
  const zoom = 7;
  map.setView(centerForVisible([state.receiver.lat, state.receiver.lon], zoom), zoom);
}

function applyTileLayerForTheme() {
  const theme = state.settings.theme || DEFAULT_THEME;
  if (tileLayer) {
    map.removeLayer(tileLayer);
    tileLayer = null;
  }
  if (theme === 'terminal') {
    drawCoordinateGrid();
    syncAeroOverlay();
    return;
  }
  removeCoordinateGrid();
  const requested = state.settings.map_style;
  let presetKey = THEME_DEFAULT_TILES[theme] || 'esriDark';
  // Explicit preset overrides the theme default.
  if (requested && requested !== 'automatic' && TILE_PRESETS[requested]) {
    presetKey = requested;
  }
  const preset = TILE_PRESETS[presetKey] || TILE_PRESETS.esriDark;
  // Honour per-provider maxZoom — many providers (notably OpenTopoMap @ 17) serve blank
  // tiles past their max, which manifested as "the map disappears when I zoom in". Setting
  // the layer's maxZoom makes Leaflet show the previous level's tiles scaled up instead.
  const layerMax = preset.maxZoom || 18;
  // OSM's volunteer tile servers (and the OSM-France HOT / CyclOSM / OpenTopoMap presets)
  // reject tile requests that arrive with no Referer — "403r. Referer is required" per their
  // tile usage policy. Our pages send a global `Referrer-Policy: no-referrer` (app/main.py)
  // which would strip it, so override it for the tile <img>s only: Leaflet copies this option
  // onto each tile element's referrerpolicy attribute, and a per-element policy wins over the
  // document policy. `strict-origin-when-cross-origin` leaks only the origin (a LAN host) to
  // the tile CDN and nothing on a downgrade; the rest of the app keeps no-referrer.
  tileLayer = L.tileLayer(preset.url, {
    attribution: preset.attribution,
    maxZoom: layerMax,
    referrerPolicy: 'strict-origin-when-cross-origin',
  }).addTo(map);
  // Toggle the map root's "dark filter" attribute so the CSS rule for inverting light
  // tiles applies (or doesn't). Cleaner than swapping classes per preset.
  const mapEl = document.getElementById('map');
  if (mapEl) mapEl.dataset.tileFilter = preset.darkFilter ? 'dark' : (preset.tint || '');
  // Keep the aviation overlay rendering above whichever base tiles are active.
  syncAeroOverlay();
}

function syncAeroOverlay() {
  if (!map) return;
  const enabled = !!state.settings.openaip_overlay_enabled;
  const keySet = !!state.settings.openaip_api_key_set;
  const wantVisible = enabled && keySet;
  if (wantVisible && !aeroOverlayLayer) {
    aeroOverlayLayer = L.tileLayer(API.openaipTiles, {
      attribution: 'Aero © <a href="https://www.openaip.net/" target="_blank" rel="noopener">OpenAIP</a>',
      maxZoom: 14,
      minZoom: 4,
      opacity: 0.85,
      pane: 'overlayPane',
    });
    aeroOverlayLayer.addTo(map);
  } else if (!wantVisible && aeroOverlayLayer) {
    map.removeLayer(aeroOverlayLayer);
    aeroOverlayLayer = null;
  } else if (wantVisible && aeroOverlayLayer) {
    // Force a redraw in case the API key was just updated server-side.
    aeroOverlayLayer.redraw();
  }
  const btn = document.getElementById('toggle-aero');
  if (btn) {
    btn.setAttribute('aria-pressed', wantVisible ? 'true' : 'false');
    btn.classList.toggle('active', wantVisible);
    setText('aero-desc', keySet ? 'Airspace and navaids · OpenAIP' : 'Needs an OpenAIP key — click to add one');
  }
  syncLayersBadge();
}

// The layers button carries a count of the overlays currently switched on, so it's
// clear something is drawn on the map even with the popover shut. (Range rings are
// on by default and not counted.)
function syncLayersBadge() {
  const ids = ['toggle-airports', 'toggle-aero', 'toggle-weather', 'toggle-heatmap', 'toggle-day-night'];
  const n = ids.filter((id) => document.getElementById(id)?.getAttribute('aria-pressed') === 'true').length;
  const badge = document.getElementById('layers-badge');
  if (badge) {
    badge.hidden = n === 0;
    badge.textContent = String(n);
  }
}

async function toggleAeroOverlay() {
  if (!state.settings.openaip_api_key_set) {
    // No key — open settings on the Map tab so the user can add one.
    openSettings();
    const tab = document.querySelector('.tab[data-tab="map"]');
    if (tab) tab.click();
    return;
  }
  const newEnabled = !state.settings.openaip_overlay_enabled;
  state.settings.openaip_overlay_enabled = newEnabled;
  syncAeroOverlay();
  try {
    await fetch(API.settings, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ openaip_overlay_enabled: newEnabled }),
    });
  } catch (e) {
    // Persistence failure isn't fatal — the toggle still works for this session.
    console.warn('failed to persist openaip toggle', e);
  }
}

async function saveOpenaipKey() {
  const input = document.getElementById('setting-openaip-key');
  const key = (input?.value || '').trim();
  if (!key) return;
  const res = await fetch(API.openaipKey, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ key }),
  });
  const data = await res.json();
  state.settings.openaip_api_key_set = !!data.openaip_api_key_set;
  document.getElementById('openaip-key-status').textContent = data.openaip_api_key_set ? 'Key stored.' : 'No key stored.';
  if (input) input.value = '';
  syncAeroOverlay();
}

/* ---------- Airport overlay (iteration 5) -------------------------------- */
// Bundled large + medium airports. The JSON is loaded lazily on first toggle so an unused
// overlay doesn't cost anyone 460 KB of bandwidth. Layer rendering is zoom-aware:
//   • large airports (type "L") render at all zooms ≥ 4
//   • medium airports (type "M") only appear at zoom ≥ 8
//   • IATA labels appear at zoom ≥ 9
// We bypass Leaflet's vector layer for performance: each airport is a tiny divIcon marker
// rather than a circleMarker so it doesn't redraw on every pan.
let airportLayer = null;        // Leaflet layerGroup
let airportData = null;         // parsed JSON
let _airportFetchPromise = null;
let _airportZoomHandler = null;

async function loadAirportData() {
  if (airportData) return airportData;
  if (_airportFetchPromise) return _airportFetchPromise;
  _airportFetchPromise = fetch('/piscope/static/data/airports.json')
    .then((r) => r.ok ? r.json() : [])
    .then((data) => { airportData = data; return data; })
    .catch((e) => { console.warn('airport data load failed', e); return []; });
  return _airportFetchPromise;
}

function makeAirportIcon(ap, withLabel) {
  const large = ap.t === 'L';
  const size = large ? 12 : 8;
  const label = withLabel && (ap.iata || ap.icao) ? `<span class="ap-label">${escapeHtml(ap.iata || ap.icao)}</span>` : '';
  return L.divIcon({
    className: `airport-marker ${large ? 'ap-large' : 'ap-medium'}`,
    html: `<span class="ap-dot"></span>${label}`,
    iconSize: [size, size],
    iconAnchor: [size / 2, size / 2],
  });
}

async function syncAirportOverlay() {
  if (!map) return;
  const want = !!state.settings.airport_overlay_enabled;
  const btn = document.getElementById('toggle-airports');
  if (btn) {
    btn.setAttribute('aria-pressed', want ? 'true' : 'false');
    btn.classList.toggle('active', want);
  }
  syncLayersBadge();
  if (!want) {
    if (airportLayer) { map.removeLayer(airportLayer); airportLayer = null; }
    if (_airportZoomHandler) { map.off('zoomend', _airportZoomHandler); _airportZoomHandler = null; }
    return;
  }
  const data = await loadAirportData();
  if (!data.length || !state.settings.airport_overlay_enabled) return;
  if (!airportLayer) {
    airportLayer = L.layerGroup();
  }
  // Re-render the layer based on current zoom. Marker creation is cheap (~3000 divIcons)
  // and only happens on overlay toggle + zoom change, not on every map pan.
  const drawForZoom = () => {
    const zoom = map.getZoom();
    const showMedium = zoom >= 8;
    const withLabel = zoom >= 9;
    airportLayer.clearLayers();
    for (const ap of data) {
      if (ap.t === 'M' && !showMedium) continue;
      const marker = L.marker([ap.lat, ap.lon], {
        icon: makeAirportIcon(ap, withLabel),
        interactive: true,
        keyboard: false,
        // Behind aircraft markers — markersLayer is added later in setupMap.
        zIndexOffset: -1000,
      });
      marker.bindTooltip(`<strong>${escapeHtml(ap.iata || ap.icao || ap.i)}</strong> · ${escapeHtml(ap.n)}${ap.mun ? '<br>' + escapeHtml(ap.mun) : ''}`,
        { direction: 'top', offset: [0, -6] });
      airportLayer.addLayer(marker);
    }
  };
  drawForZoom();
  if (!_airportZoomHandler) {
    _airportZoomHandler = drawForZoom;
    map.on('zoomend', _airportZoomHandler);
  }
  airportLayer.addTo(map);
}

async function toggleAirportOverlay() {
  const newEnabled = !state.settings.airport_overlay_enabled;
  state.settings.airport_overlay_enabled = newEnabled;
  await syncAirportOverlay();
  try {
    await fetch(API.settings, { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ airport_overlay_enabled: newEnabled }) });
  } catch (e) { console.warn('failed to persist airport toggle', e); }
}

function drawCoordinateGrid() {
  removeCoordinateGrid();
  coordGridEl = document.createElement('canvas');
  coordGridEl.className = 'coord-grid';
  document.querySelector('.map-section').appendChild(coordGridEl);
  const render = () => {
    const rect = coordGridEl.getBoundingClientRect();
    const dpr = window.devicePixelRatio || 1;
    coordGridEl.width = rect.width * dpr;
    coordGridEl.height = rect.height * dpr;
    const ctx = coordGridEl.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, rect.width, rect.height);
    ctx.strokeStyle = getComputedStyle(document.documentElement).getPropertyValue('--accent-muted').trim() || '#996b00';
    ctx.lineWidth = 0.5;
    const step = 60;
    for (let x = 0; x < rect.width; x += step) {
      ctx.beginPath(); ctx.moveTo(x, 0); ctx.lineTo(x, rect.height); ctx.stroke();
    }
    for (let y = 0; y < rect.height; y += step) {
      ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(rect.width, y); ctx.stroke();
    }
  };
  render();
  // Keep the handler reference so removeCoordinateGrid can detach it. Without
  // this, every theme change / settings save while the terminal theme is active
  // leaked another resize listener, and after leaving the theme each orphaned
  // handler threw on the now-null coordGridEl on every window resize.
  coordGridResize = render;
  window.addEventListener('resize', coordGridResize);
}

function removeCoordinateGrid() {
  if (coordGridResize) { window.removeEventListener('resize', coordGridResize); coordGridResize = null; }
  if (coordGridEl) { coordGridEl.remove(); coordGridEl = null; }
}

// ---------- Aircraft markers ----------

function refreshMapMarkers() {
  if (!map) return;
  const seen = new Set();
  const variant = radar?.variant;
  const useSnapshots = !!variant;
  const aircraftToRender = useSnapshots
    ? buildSnapshotAircraft()
    : [...state.aircraft.values()];

  for (const ac of aircraftToRender) {
    if (ac.lat == null || ac.lon == null) continue;
    seen.add(ac.hex);
    const existing = aircraftMarkers.get(ac.hex);
    // Diff-skip: stringify everything visible into a signature and only touch the DOM
    // when the signature changes. With 600+ aircraft updating every 2 s, this drops
    // the per-tick CPU dramatically (most aircraft are unchanged from poll to poll).
    // display_name / type_code / registration / route / telemetry feed the label
    // and accessible name — include them so enrichment and route prefetches repaint.
    const labelMode = state.settings.map_label_mode || 'off';
    const cachedRoute = (labelMode === 'full' && ac.callsign) ? _routeCache.get(ac.callsign) : null;
    const routeKey = cachedRoute ? `${cachedRoute.origin_iata || ''}-${cachedRoute.destination_iata || ''}` : '';
    const sig = `${ac.lat}|${ac.lon}|${ac.heading ?? 0}|${ac.altitude_band}|`
              + `${ac.is_emergency_squawk?1:0}|${ac.on_ground?1:0}|${ac.military?1:0}|`
              + `${state.selectedHex === ac.hex?1:0}|${labelMode}|`
              + `${ac.display_name || ''}|${ac.registration || ''}|${ac.type_code || ''}|`
              + `${ac.category || ''}|${ac.altitude_baro ?? ''}|${ac.vertical_trend || ''}|`
              + `${ac.ground_speed ?? ''}|${routeKey}|${themeEpoch}`;
    if (existing) {
      if (existing._sig !== sig) {
        existing._sig = sig;
        existing.setLatLng([ac.lat, ac.lon]);
        updateMarkerVisual(existing, ac);
      }
    } else {
      const marker = createMarker(ac);
      marker._sig = sig;
      marker.addTo(markersLayer);   // the 'add' handler applies the visual state
      aircraftMarkers.set(ac.hex, marker);
    }
  }
  // Drop markers no longer present
  for (const [hex, marker] of aircraftMarkers) {
    if (!seen.has(hex)) {
      markersLayer.removeLayer(marker);
      aircraftMarkers.delete(hex);
    }
  }
}

function buildSnapshotAircraft() {
  const out = [];
  for (const [hex, snap] of radar.snapshots) {
    const ac = state.aircraft.get(hex);
    if (!ac) continue;
    out.push({ ...ac, lat: snap.lat, lon: snap.lon, heading: snap.heading });
  }
  return out;
}

// Marker hit box: the glyph is always 22 px, but the clickable box is 24 px with a
// mouse and 32 px on touch screens (WCAG 2.5.8 / Lighthouse target-size want ≥ 24 px).
// Must match the .aircraft-marker sizes in app.css.
const MARKER_BOX_PX = window.matchMedia && window.matchMedia('(pointer: coarse)').matches ? 32 : 24;

function createMarker(ac) {
  const icon = L.divIcon({
    className: 'aircraft-marker',
    html: MARKER_HTML,
    iconSize: [MARKER_BOX_PX, MARKER_BOX_PX],
    iconAnchor: [MARKER_BOX_PX / 2, MARKER_BOX_PX / 2],
  });
  const marker = L.marker([ac.lat, ac.lon], { icon, riseOnHover: true });
  // Belt-and-braces label click: the label sits outside the 22×22 icon bounding box,
  // and although standard DOM event bubbling makes Leaflet's marker click fire either
  // way, browser quirks around absolutely-positioned overflow have caught us before.
  // Attaching an explicit handler on the marker's DOM after first render guarantees
  // the label is a proper click target across all browsers.
  marker.on('add', () => {
    // The icon element only exists once the marker is on the map, so a brand-new (or
    // re-added) marker gets its rotation / colour / classes / accessible name here.
    // createMarker's own updateMarkerVisual() call runs before that and was a no-op,
    // which left new markers unstyled and unnamed until their signature next changed.
    updateMarkerVisual(marker, state.aircraft.get(ac.hex) || ac);
    const el = marker.getElement();
    const label = el?.querySelector('.ac-label');
    if (label) label.onclick = (e) => {
      e.stopPropagation();
      // Embed-mode hook: 'view' opens new tab, 'locked' swallows, 'full' falls through.
      if (window.__embed && embedHandleAircraftClick(ac.hex, state.aircraft.get(ac.hex))) return;
      selectAircraft(ac.hex, { pan: false });
    };
  });
  marker.on('click', () => {
    if (window.__embed && embedHandleAircraftClick(ac.hex, state.aircraft.get(ac.hex))) return;
    selectAircraft(ac.hex, { pan: false });
  });
  marker.on('contextmenu', (ev) => {
    const me = ev.originalEvent;
    me.preventDefault();
    const current = state.aircraft.get(ac.hex);
    showContextMenu(me.clientX, me.clientY, [
      { label: 'Open detail panel', run: () => selectAircraft(ac.hex, { pan: false }) },
      { label: 'Follow this aircraft', run: () => { state.selectedHex = ac.hex; if (!state.follow) toggleFollow(); else toast('Following ' + (current?.display_name || ac.hex)); } },
      { label: 'Copy hex to clipboard', run: () => copyText(ac.hex, 'Copied ' + ac.hex) },
      { label: 'Open on adsb.fi', run: () => window.open(`https://globe.adsb.fi/?icao=${ac.hex}`, '_blank', 'noopener') },
    ]);
  });
  return marker;
}

function updateMarkerVisual(marker, ac) {
  const el = marker.getElement();
  if (!el) return;
  const isSelected = ac.hex === state.selectedHex;
  const isGround = !!ac.on_ground;
  const heading = ac.heading != null ? ac.heading : 0;
  // Swap in the silhouette for this airframe class (only when it changes — the
  // category/type can arrive after the first position).
  const shape = markerShape(ac);
  if (el.dataset.shape !== shape) {
    const wrap = el.querySelector('.ac-svg-wrap');
    if (wrap) wrap.innerHTML = markerSvg(shape);
    el.dataset.shape = shape;
  }
  const scale = AIRCRAFT_SHAPES[shape].scale * (isSelected ? 1.35 : (isGround ? 0.6 : 1));
  const svg = el.querySelector('svg');
  if (svg) svg.style.transform = `rotate(${heading}deg) scale(${scale.toFixed(2)})`;
  let cls = 'aircraft-marker';
  if (isSelected) cls += ' selected';
  if (isGround) cls += ' ground';
  if (ac.is_emergency_squawk) cls += ' emergency';
  if (ac.military) cls += ' military';
  el.className = cls;
  // Leaflet gives keyboard-focusable markers role="button"; give that button a name
  // (screen readers announced an unnamed button per aircraft). Name + type only — both
  // stable, so this doesn't rewrite the DOM on every position update.
  const accName = (ac.display_name || ac.hex.toUpperCase()) + (ac.type_code ? `, ${ac.type_code}` : '');
  if (el.getAttribute('aria-label') !== accName) el.setAttribute('aria-label', accName);
  el.style.color = ac.is_emergency_squawk ? 'var(--alert)' : resolveBandColor(ac.altitude_band);
  el.style.zIndex = isSelected ? 1000 : (ac.is_emergency_squawk ? 800 : '');
  updateMarkerLabel(el, ac);
}

function updateMarkerLabel(el, ac) {
  const label = el.querySelector('.ac-label');
  if (!label) return;
  const mode = state.settings.map_label_mode || 'off';
  if (mode === 'off') {
    label.hidden = true;
    return;
  }
  if (mode === 'callsign') {
    label.hidden = false;
    label.className = 'ac-label callsign-only';
    label.textContent = ac.display_name || ac.hex.toUpperCase();
    return;
  }
  // Full mode — multi-line block.
  label.hidden = false;
  label.className = 'ac-label full';
  const regType = [ac.registration, ac.type_code].filter(Boolean).join(' ') || '';
  const alt = ac.on_ground ? 'GND' : (ac.altitude_baro != null ? `${ac.altitude_baro.toLocaleString()}ft` : '—');
  const altArrow = ac.vertical_trend === 'climb' ? '▲' : (ac.vertical_trend === 'descent' ? '▼' : '');
  const speed = ac.ground_speed != null ? `${Math.round(ac.ground_speed)}kt` : '';
  const speedAlt = `${speed} ${altArrow}${alt}`.trim();
  const callsign = ac.display_name || '';
  const route = _routeCache.get(ac.callsign || '');
  let routeStr = '';
  if (route && route.origin_iata && route.destination_iata) {
    routeStr = `${route.origin_iata} - ${route.destination_iata}`;
  }
  label.innerHTML = `
    ${regType ? `<div>${escapeHtml(regType)}</div>` : ''}
    ${speedAlt ? `<div class="ac-label-line2">${escapeHtml(speedAlt)}</div>` : ''}
    ${callsign ? `<div class="ac-label-line3">${escapeHtml(callsign)}</div>` : ''}
    ${routeStr ? `<div class="ac-label-line4 ac-label-route">${escapeHtml(routeStr)}</div>` : ''}
  `;
}

/* Pre-populate the route cache for visible aircraft when in full-label mode. We use the
 * existing /api/enrich/adsbdb endpoint (LRU-cached server-side) and store the result in
 * memory; subsequent label renders read it instantly. */
let _routePrefetchScheduled = false;
function maybePrefetchRoutes() {
  if (state.settings.map_label_mode !== 'full') return;
  if (_routePrefetchScheduled) return;
  _routePrefetchScheduled = true;
  setTimeout(async () => {
    let fetched = 0;
    try {
      const callsigns = new Set();
      for (const ac of state.aircraft.values()) {
        if (ac.callsign && !_routeCache.has(ac.callsign) && !_routeInFlight.has(ac.callsign)
            && !((_routeRetryAt.get(ac.callsign) || 0) > Date.now())) {
          callsigns.add(ac.callsign);
        }
      }
      // Cap per-cycle work — at 400 aircraft we'd hammer the server otherwise.
      const batch = [...callsigns].slice(0, 20);
      fetched = batch.length;
      // Bound the label route cache like the enrichment caches: a wall dashboard sees
      // thousands of callsigns a day. Oldest entries go first (Map insertion order).
      while (_routeCache.size > 4000) _routeCache.delete(_routeCache.keys().next().value);
      const recordRetry = (cs) => {
        _routeRetryAt.set(cs, Date.now() + 120000);
        if (_routeRetryAt.size > 4000) _routeRetryAt.delete(_routeRetryAt.keys().next().value);
      };
      for (const cs of batch) {
        _routeInFlight.add(cs);
        try {
          const data = await fetchJsonOk(API.adsbdb(cs));
          if (data === null) {
            recordRetry(cs);
          } else if (data.origin_iata || data.destination_iata) {
            _routeCache.set(cs, { origin_iata: data.origin_iata, destination_iata: data.destination_iata });
          } else {
            _routeCache.set(cs, null);
          }
        } catch (e) {
          recordRetry(cs);
        } finally {
          _routeInFlight.delete(cs);
        }
      }
    } finally {
      _routePrefetchScheduled = false;
    }
    // Re-render labels for aircraft we just learned about.
    if (fetched) refreshMapMarkers();
  }, 250);
}

/* Mirror the active label mode + zoom state onto the marker pane via data attributes
 * so the CSS can branch without per-marker class churn. */
function syncLabelPaneAttrs() {
  const pane = document.querySelector('.leaflet-marker-pane');
  if (!pane || !map) return;
  pane.setAttribute('data-labels', state.settings.map_label_mode || 'off');
  const minZoom = parseInt(state.settings.label_full_min_zoom, 10) || 8;
  pane.setAttribute('data-labels-zoomed-out', map.getZoom() < minZoom ? '1' : '0');
}

function resolveBandColor(band) {
  switch (band) {
    case 'low': return themeColors.low;
    case 'mid': return themeColors.mid;
    case 'high': return themeColors.high;
    case 'very_high': return themeColors.veryHigh;
    case 'ground': return themeColors.ground;
    default: return themeColors.accent;
  }
}

// ---------- Trails ----------

function altitudeBandColor(alt) {
  if (alt == null) return themeColors.ground || '#888';
  if (alt < 10000) return themeColors.low;
  if (alt < 25000) return themeColors.mid;
  if (alt < 35000) return themeColors.high;
  return themeColors.veryHigh;
}
function speedColor(speed) {
  if (speed == null) return '#888';
  const t = Math.max(0, Math.min(1, speed / 600));
  const r = Math.round(255 * Math.min(1, t * 2));
  const g = Math.round(255 * Math.min(1, (1 - t) * 2));
  return `rgb(${r},${g},80)`;
}

// Cache the parameters that drove the last trail render per hex, so we can short-circuit
// the (expensive) rebuild for aircraft that didn't actually move this poll. `last` is the
// newest point's array (a fresh object per append) — length alone can't be the key: once a
// trail reaches trail_length each append shifts one point out, the length stays constant,
// and the drawn trail froze while the aircraft flew on.
const _trailRenderCache = new Map();   // hex → { len, last, mode, fade, isSel, anySel, epoch }

function refreshTrails() {
  if (!map) return;
  const mode = state.settings.trail_colour_mode || 'single';
  const fade = state.settings.trail_fade !== false;
  const accent = themeColors.mapTrail;
  const anySel = !!state.selectedHex;
  const seen = new Set();
  for (const [hex, pts] of state.trails) {
    if (!pts.length) continue;
    seen.add(hex);
    const isSel = hex === state.selectedHex;
    // Diff-skip: if nothing that affects the trail's rendering changed since last poll,
    // leave the existing polylines alone. The hot path here is "the aircraft is on the
    // map but didn't move", which is most aircraft on most ticks.
    const last = pts[pts.length - 1];
    const cached = _trailRenderCache.get(hex);
    if (cached && cached.len === pts.length && cached.last === last && cached.mode === mode
        && cached.fade === fade && cached.isSel === isSel && cached.anySel === anySel
        && cached.epoch === themeEpoch) {
      continue;
    }
    _trailRenderCache.set(hex, { len: pts.length, last, mode, fade, isSel, anySel, epoch: themeEpoch });

    const baseOpacity = anySel ? (isSel ? 0.95 : 0.18) : 0.55;
    const weight = isSel ? 2.5 : 1.2;
    // Drop any previous rendering for this hex — we always rebuild rather than reuse polyline
    // segments because the per-segment style (colour by altitude band etc.) needs recompute
    // on every change anyway. The diff-skip above is what actually saves CPU.
    const old = aircraftTrails.get(hex);
    if (old) {
      if (Array.isArray(old)) old.forEach((p) => trailsLayer.removeLayer(p));
      else trailsLayer.removeLayer(old);
    }
    if (mode === 'single' && !fade) {
      const poly = L.polyline(pts.map((p) => [p[0], p[1]]),
        { color: accent, weight, opacity: baseOpacity, lineJoin: 'round' });
      poly.addTo(trailsLayer);
      aircraftTrails.set(hex, poly);
    } else {
      const segs = [];
      for (let i = 0; i < pts.length - 1; i++) {
        const a = pts[i], b = pts[i + 1];
        const alt = b[3], speed = b[4];
        let color = accent;
        if (mode === 'altitude') color = altitudeBandColor(alt);
        else if (mode === 'speed') color = speedColor(speed);
        const ageFactor = fade ? ((i + 1) / pts.length) : 1;
        const seg = L.polyline([[a[0], a[1]], [b[0], b[1]]],
          { color, weight, opacity: baseOpacity * ageFactor, lineJoin: 'round' });
        seg.addTo(trailsLayer);
        segs.push(seg);
      }
      aircraftTrails.set(hex, segs);
    }
  }
  for (const [hex, val] of aircraftTrails) {
    if (!seen.has(hex)) {
      if (Array.isArray(val)) val.forEach((p) => trailsLayer.removeLayer(p));
      else trailsLayer.removeLayer(val);
      aircraftTrails.delete(hex);
      _trailRenderCache.delete(hex);
    }
  }
}

// ---------- Range rings + receiver ----------

function refreshRangeRings() {
  if (!ringsLayer) return;
  ringsLayer.clearLayers();
  if (!state.receiver) return;
  if (!state.settings.range_rings_enabled) return;
  const ringStr = state.settings.range_rings_nm || '50,100,150,200';
  const rings = ringStr.split(',').map((s) => parseFloat(s.trim())).filter((n) => Number.isFinite(n) && n > 0);
  const ringColor = themeColors.mapRangeRing;
  for (const nm of rings) {
    const c = L.circle([state.receiver.lat, state.receiver.lon], {
      radius: nm * 1852,
      color: ringColor,
      weight: 1,
      dashArray: '4 6',
      fill: false,
    });
    c.addTo(ringsLayer);
  }
}

function refreshReceiverMarker() {
  if (!map) return;
  if (!state.receiver) {
    if (receiverMarker) { map.removeLayer(receiverMarker); receiverMarker = null; }
    return;
  }
  if (!receiverMarker) {
    // The pulse animation lives on the inner div — keeping it off the Leaflet marker root
    // is essential because the animation's `transform: scale(...)` would otherwise clobber
    // Leaflet's `transform: translate3d(...)` positioning.
    const icon = L.divIcon({ className: 'receiver-marker-host', html: '<div class="receiver-pulse"></div>', iconSize: [14, 14], iconAnchor: [7, 7] });
    receiverMarker = L.marker([state.receiver.lat, state.receiver.lon], { icon, interactive: false, keyboard: false });
    receiverMarker.addTo(map);
  } else {
    receiverMarker.setLatLng([state.receiver.lat, state.receiver.lon]);
  }
}

// ---------- Selection + detail panel ----------

function selectAircraft(hex, { pan }) {
  const prev = state.selectedHex;
  state.selectedHex = hex;
  if (prev) refreshRowSelection(prev, false);
  refreshRowSelection(hex, true);
  refreshMapMarkers();
  refreshTrails();
  routeLineLayer.clearLayers();
  const ac = state.aircraft.get(hex);
  closeSidebarDrawer();          // phone/tablet: get the list out of the way
  // Open the panel first so the pan below knows how much of the map it covers.
  renderDetailPanel(ac);
  if (ac && ac.lat != null) {
    if (pan) panToVisible([ac.lat, ac.lon], { animate: true });
    else ensureVisible([ac.lat, ac.lon]);
  }
  // Reflect the selection in the URL so the share-link round-trips.
  if (typeof scheduleUrlStateWrite === 'function') scheduleUrlStateWrite();
}

// Clear the current selection and return the detail panel to its empty state. The missing
// counterpart to selectAircraft — without it the panel had no close control, so on mobile
// (where it's a full-screen overlay) the only way out was a full page reload.
function deselectAircraft() {
  const prev = state.selectedHex;
  if (!prev) return;
  state.selectedHex = null;
  state.selectedEnrichment = null;
  state.selectedRoute = null;
  state._pendingSelect = null;   // drop any not-yet-consumed URL selection too
  refreshRowSelection(prev, false);
  refreshMapMarkers();
  refreshTrails();
  if (routeLineLayer) routeLineLayer.clearLayers();
  renderDetailPanel(null);
  // Strip select= from the share URL so a reload / next write doesn't re-open it.
  if (typeof scheduleUrlStateWrite === 'function') scheduleUrlStateWrite();
}

function refreshRowSelection(hex, on) {
  // CSS.escape: in global/extra-feed mode the hex comes from an upstream we don't
  // control, so a value containing a quote or backslash would otherwise throw a
  // SyntaxError out of querySelector and break selection.
  const row = document.querySelector(`.aircraft-row[data-hex="${CSS.escape(hex)}"]`);
  if (!row) return;
  row.classList.toggle('selected', !!on);
  // Picked on the map? Bring its row into view so list and map agree. `nearest` is a
  // no-op when the row is already visible (e.g. it was the thing clicked).
  if (on) row.scrollIntoView({ block: 'nearest' });
}

function renderDetailPanel(ac) {
  const empty = document.getElementById('detail-empty');
  const content = document.getElementById('detail-content');
  const panel = document.getElementById('detail');
  const root = document.documentElement;
  if (!ac) {
    empty.hidden = false;
    content.hidden = true;
    // .open is what slides the panel on screen (from the right on desktop, up from the
    // bottom as a sheet on phones); data-detail on <html> tells the map furniture and
    // mapInsets() that the panel is covering part of the map.
    if (panel) panel.classList.remove('open');
    delete root.dataset.detail;
    return;
  }
  empty.hidden = true;
  content.hidden = false;
  if (panel) panel.classList.add('open');
  root.dataset.detail = 'open';
  state.selectedEnrichment = { hex: ac.hex, callsign: ac.callsign };
  state.selectedRoute = null;
  content.innerHTML = `
    <div class="detail-hero">
      <div class="detail-photo skeleton" id="detail-photo"></div>
    </div>
    <section class="detail-head">
      <div class="detail-header">
        <span class="callsign">${escapeHtml(ac.display_name)}</span>
        <span class="badges-row">${badgesFor(ac)}</span>
      </div>
      <div class="detail-subtitle" id="detail-subtitle">${escapeHtml([ac.type_code, ac.registration, ac.hex.toUpperCase()].filter(Boolean).join(' · '))}</div>
      <div class="detail-actions">
        <button id="bookmark-toggle" class="secondary small" type="button">${icon('star')}<span>Bookmark</span></button>
        <button id="detail-follow" class="secondary small" type="button" aria-pressed="false">${icon('follow')}<span>Follow</span></button>
        <button id="detail-share" class="secondary small" type="button">${icon('link')}<span>Copy link</span></button>
      </div>
    </section>
    <section>
      <h3>${icon('route')}Route</h3>
      <div id="detail-route"><div class="skeleton skeleton-line wide"></div><div class="skeleton skeleton-line"></div></div>
    </section>
    <section id="detail-live">${liveSectionHtml(ac)}</section>
    <section id="ai-section" hidden>
      <h3>${icon('sparkles')}AI brief</h3>
      <div class="fa-action-row">
        <button class="secondary small" id="ai-explain-btn" type="button">${icon('sparkles')}<span>Explain this aircraft</span></button>
        <span class="hint" id="ai-explain-hint"></span>
      </div>
      <div id="ai-result"></div>
      <div id="ai-chat" hidden>
        <div id="ai-chat-history" class="ai-chat-history"></div>
        <div class="ai-chat-input-row">
          <textarea id="ai-chat-input" rows="2" maxlength="500" aria-label="Follow-up question" placeholder="Ask a follow-up… (Shift+Enter for newline)"></textarea>
          <button id="ai-chat-send" class="secondary" type="button">Send</button>
        </div>
      </div>
    </section>
    <section>
      <h3>${icon('plane')}FlightAware</h3>
      <div class="fa-action-row">
        <button class="secondary small" id="fa-fetch-btn" type="button">Fetch flight data</button>
        <span class="hint" id="fa-fetch-hint"></span>
      </div>
      <div id="fa-result"></div>
    </section>
    <section>
      <h3>${icon('external')}Quick links</h3>
      <div class="detail-quick-links" id="quick-links">${quickLinks(ac)}</div>
    </section>
  `;
  content.scrollTop = 0;
  // The ✕ (#detail-close) lives in index.html — it stays put while this content scrolls —
  // and is wired to deselectAircraft once, in bindUI.
  document.getElementById('fa-fetch-btn').addEventListener('click', () => fetchFlightAware(ac));
  document.getElementById('bookmark-toggle').addEventListener('click', toggleBookmarkSelected);
  document.getElementById('detail-follow').addEventListener('click', toggleFollow);
  document.getElementById('detail-share').addEventListener('click', copyShareLink);
  // Show the AI section only when /api/explain/status reports the backend is configured.
  // Status is fetched once per detail render so toggling the setting takes effect immediately.
  syncAiSection(ac);
  updateBookmarkStar();
  syncToggleButtons();
  fetchEnrichment(ac);
}

function bearingFromReceiver(ac) {
  if (!state.receiver || ac.lat == null || ac.lon == null) return null;
  const lat1 = state.receiver.lat * Math.PI / 180;
  const lat2 = ac.lat * Math.PI / 180;
  const dLon = (ac.lon - state.receiver.lon) * Math.PI / 180;
  const y = Math.sin(dLon) * Math.cos(lat2);
  const x = Math.cos(lat1) * Math.sin(lat2) - Math.sin(lat1) * Math.cos(lat2) * Math.cos(dLon);
  return ((Math.atan2(y, x) * 180 / Math.PI) + 360) % 360;
}
function compassDirection(deg) {
  if (deg == null) return '';
  const dirs = ['N','NE','E','SE','S','SW','W','NW'];
  return dirs[Math.round(deg / 45) % 8];
}
const COMPASS_NAMES = { N: 'North', NE: 'North-east', E: 'East', SE: 'South-east', S: 'South', SW: 'South-west', W: 'West', NW: 'North-west' };
// The few transponder codes worth spelling out. 7500/7600/7700 are the emergency set.
const SQUAWK_NOTES = {
  7500: 'Unlawful interference', 7600: 'Radio failure', 7700: 'General emergency',
  7000: 'VFR conspicuity', 1200: 'VFR', 2000: 'No code assigned',
};

function haversineNm(lat1, lon1, lat2, lon2) {
  const rad = Math.PI / 180;
  const dLat = (lat2 - lat1) * rad;
  const dLon = (lon2 - lon1) * rad;
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(lat1 * rad) * Math.cos(lat2 * rad) * Math.sin(dLon / 2) ** 2;
  return 2 * 3440.065 * Math.asin(Math.min(1, Math.sqrt(a)));
}

function signalBarSvg(rssi) {
  // rssi is in dBFS, typically -50 (weak) to 0 (very strong). Render as 5 stacked bars.
  if (rssi == null) return '';
  const norm = Math.max(0, Math.min(1, (rssi + 50) / 50));   // 0..1
  const filled = Math.max(1, Math.min(5, Math.round(norm * 5)));
  let bars = '';
  for (let i = 0; i < 5; i++) {
    const h = 3 + i * 2;
    bars += `<rect x="${i * 4}" y="${11 - h}" width="3" height="${h}" rx="1"${i < filled ? ' class="on"' : ''}/>`;
  }
  return `<svg class="signal-bars" viewBox="0 0 19 11" width="22" height="12" aria-hidden="true">${bars}</svg>`;
}

// One stat tile. Every argument is trusted markup built by the caller (escape there).
function tileHtml(label, value, unit, sub, { cls = '', subCls = '', extra = '' } = {}) {
  return `<div class="tile${cls ? ' ' + cls : ''}"><span class="tile-label">${label}</span>`
    + `<span class="tile-value">${value}${unit ? `<small>${unit}</small>` : ''}${extra}</span>`
    + `<span class="tile-sub${subCls ? ' ' + subCls : ''}">${sub || ''}</span></div>`;
}

function liveSectionHtml(ac) {
  const eta = etaToOverhead(ac);
  const bearing = bearingFromReceiver(ac);
  const vrate = ac.baro_rate != null ? ac.baro_rate : ac.geom_rate;
  const track = ac.track != null ? ac.track : ac.heading;

  // --- headline tiles ---------------------------------------------------------
  let altTile;
  if (ac.on_ground) {
    altTile = tileHtml('Altitude', 'GND', '', 'On the ground');
  } else {
    const moving = vrate != null && Math.abs(vrate) > 50;
    const vText = moving ? `${vrate > 0 ? '▲' : '▼'} ${Math.abs(vrate).toLocaleString()} fpm` : (vrate != null ? 'Level' : '');
    altTile = tileHtml('Altitude',
      ac.altitude_baro != null ? ac.altitude_baro.toLocaleString() : '—',
      ac.altitude_baro != null ? 'ft' : '', vText,
      { subCls: moving ? (vrate > 0 ? 'up' : 'down') : '' });
  }
  const speedSub = ac.mach != null ? `Mach ${ac.mach.toFixed(2)}` : (ac.ias != null ? `IAS ${Math.round(ac.ias)} kt` : '');
  const speedTile = tileHtml('Speed',
    ac.ground_speed != null ? Math.round(ac.ground_speed) : '—', ac.ground_speed != null ? 'kt' : '', speedSub);
  const trackTile = tileHtml('Track',
    track != null ? `${Math.round(track)}°` : '—', '',
    track != null ? COMPASS_NAMES[compassDirection(track)] : '',
    { extra: track != null ? `<svg class="icon track-arrow" style="transform:rotate(${Math.round(track)}deg)" aria-hidden="true"><use href="#i-arrow-up"/></svg>` : '' });
  const distTile = tileHtml('Distance',
    ac.distance_nm != null ? ac.distance_nm.toFixed(1) : '—', ac.distance_nm != null ? 'nm' : '',
    bearing != null ? `bearing ${Math.round(bearing)}° ${compassDirection(bearing)}` : '');
  // Name the position source only when the feed says what it is. dump1090-fa style
  // feeds (a local PiAware) carry no per-aircraft source, which arrives here as "other".
  const sourceKnown = sourceClass(ac.data_source) !== 'other';
  const signalTile = tileHtml('Signal',
    ac.rssi != null ? ac.rssi.toFixed(1) : '—', ac.rssi != null ? 'dBFS' : '',
    `${signalBarSvg(ac.rssi)}${sourceKnown ? ' ' + escapeHtml(sourceLabel(ac.data_source)) : ''}`);
  const squawkNote = SQUAWK_NOTES[ac.squawk]
    || (ac.emergency && ac.emergency !== 'none' ? ac.emergency : '');
  const squawkTile = tileHtml('Squawk', ac.squawk ? escapeHtml(ac.squawk) : '—', '',
    escapeHtml(squawkNote), { cls: ac.is_emergency_squawk ? 'alert' : '' });

  // --- everything else the transponder reports; only fields that are present -----
  const extras = [
    ['IAS', ac.ias != null ? `${Math.round(ac.ias)} kt` : null],
    ['TAS', ac.tas != null ? `${Math.round(ac.tas)} kt` : null],
    ['Mach', ac.mach != null ? ac.mach.toFixed(3) : null],
    ['Geom. alt.', ac.altitude_geom != null ? `${ac.altitude_geom.toLocaleString()} ft` : null],
    ['Selected alt.', ac.nav_altitude_mcp != null ? `${ac.nav_altitude_mcp.toLocaleString()} ft` : null],
    ['Selected QNH', ac.nav_qnh != null ? `${ac.nav_qnh.toFixed(1)} mb` : null],
    ['Roll', ac.roll != null ? `${ac.roll.toFixed(1)}° ${Math.abs(ac.roll) < 1 ? 'level' : (ac.roll > 0 ? 'right' : 'left')}` : null],
    ['Turn rate', ac.track_rate != null ? `${ac.track_rate >= 0 ? '+' : ''}${ac.track_rate.toFixed(1)} °/s` : null],
    ['Wind', ac.wind_speed != null && ac.wind_direction != null ? `${ac.wind_direction}° / ${ac.wind_speed} kt` : null],
    ['Outside temp', ac.oat != null ? `${ac.oat} °C` : null],
    ['CPA', eta ? `${eta.minutes.toFixed(1)} min · ${eta.distance_nm.toFixed(1)} nm` : null],
    ['Position', ac.lat != null ? `${ac.lat.toFixed(4)}, ${ac.lon.toFixed(4)}` : null],
  ].filter((r) => r[1] != null);

  const seen = ac.seen != null ? `<span class="h3-aside">seen ${ac.seen.toFixed(1)} s ago</span>` : '';
  return `
    <h3>${icon('live')}Live${seen}</h3>
    <div class="tiles">${altTile}${speedTile}${trackTile}${distTile}${signalTile}${squawkTile}</div>
    ${extras.length ? `<dl class="kv">${extras.map(([k, v]) => `<div><dt>${escapeHtml(k)}</dt><dd>${escapeHtml(v)}</dd></div>`).join('')}</dl>` : ''}
  `;
}

function sourceLabel(src) {
  if (!src) return '—';
  if (src.startsWith('adsb')) return 'ADS-B';
  if (src === 'mlat') return 'MLAT';
  if (src.startsWith('tisb')) return 'TIS-B';
  if (src === 'mode_s') return 'Mode-S';
  return src;
}

function quickLinks(ac) {
  const cs = encodeURIComponent(ac.callsign || '');
  const hex = encodeURIComponent(ac.hex);
  const reg = encodeURIComponent(ac.registration || '');
  const links = [];
  const ext = icon('external');
  if (ac.callsign) links.push(`<a target="_blank" rel="noopener" href="https://flightaware.com/live/flight/${cs}">FlightAware${ext}</a>`);
  if (ac.callsign) links.push(`<a target="_blank" rel="noopener" href="https://www.flightradar24.com/${cs}">FR24${ext}</a>`);
  links.push(`<a target="_blank" rel="noopener" href="https://globe.adsb.fi/?icao=${hex}">adsb.fi${ext}</a>`);
  links.push(`<a target="_blank" rel="noopener" href="https://www.planespotters.net/hex/${hex}">Planespotters${ext}</a>`);
  if (reg) links.push(`<a target="_blank" rel="noopener" href="https://www.jetphotos.com/photo/keyword/${reg}">JetPhotos${ext}</a>`);
  return links.join('');
}

function updateDetailLiveSection() {
  if (!state.selectedHex) return;
  const ac = state.aircraft.get(state.selectedHex);
  const live = document.getElementById('detail-live');
  if (!live) return;
  if (!ac) {
    // Aircraft left coverage
    live.innerHTML = `<h3>${icon('live')}Live</h3><p class="hint err">Aircraft has left coverage.</p>`;
    return;
  }
  live.innerHTML = liveSectionHtml(ac);
  updateRouteProgress(ac);
}

/* ---------- Route strip ----------------------------------------------------- */
// How far along origin → destination the aircraft is, from great-circle distances.
// adsbdb routes are keyed by callsign and are sometimes stale (the same flight number
// reused on another leg), so if the aircraft is nowhere near the line between the two
// airports the progress is withheld rather than drawn wrong.
function routeProgress(route, ac) {
  if (!route || !ac || ac.lat == null || ac.lon == null) return null;
  if (route.origin_lat == null || route.destination_lat == null) return null;
  const flown = haversineNm(route.origin_lat, route.origin_lon, ac.lat, ac.lon);
  const toGo = haversineNm(ac.lat, ac.lon, route.destination_lat, route.destination_lon);
  const direct = haversineNm(route.origin_lat, route.origin_lon, route.destination_lat, route.destination_lon);
  if (!(flown + toGo > 0) || flown + toGo > direct * 1.35 + 80) return null;
  return { pct: Math.max(3, Math.min(97, (flown / (flown + toGo)) * 100)), toGo };
}

function routeHtml(route, ac) {
  const prog = routeProgress(route, ac);
  const operator = route.airline_name
    ? (route.airline_icao
      ? `<button type="button" class="link-button operator-link" data-operator-icao="${escapeHtml(route.airline_icao)}" data-operator-name="${escapeHtml(route.airline_name)}" title="Show fleet currently in view">${escapeHtml(route.airline_name)}</button>`
      : `<span>${escapeHtml(route.airline_name)}</span>`)
    : '<span></span>';
  return `
    <div class="route${prog ? ' has-progress' : ''}" style="--progress:${prog ? prog.pct.toFixed(1) : 50}%">
      <div class="route-end">
        <span class="code">${escapeHtml(route.origin_iata || route.origin_icao)}</span>
        <span class="name">${escapeHtml(route.origin_name || '')}</span>
      </div>
      <div class="route-track"><span class="route-fill"></span><span class="route-plane"><svg class="icon" viewBox="0 0 32 32" aria-hidden="true"><path d="${AIRCRAFT_SHAPES.jet.d}"/></svg></span></div>
      <div class="route-end dest">
        <span class="code">${escapeHtml(route.destination_iata || route.destination_icao)}</span>
        <span class="name">${escapeHtml(route.destination_name || '')}</span>
      </div>
    </div>
    <div class="route-meta">${operator}<span class="route-togo">${prog ? `${Math.round(prog.toGo).toLocaleString()} nm to go` : ''}</span></div>
  `;
}

// Keep the strip moving as positions arrive (called from the live-section refresh).
function updateRouteProgress(ac) {
  const el = document.querySelector('#detail-route .route');
  if (!el || !state.selectedRoute) return;
  const prog = routeProgress(state.selectedRoute, ac);
  el.classList.toggle('has-progress', !!prog);
  if (prog) el.style.setProperty('--progress', `${prog.pct.toFixed(1)}%`);
  setText(document.querySelector('#detail-route .route-togo'), prog ? `${Math.round(prog.toGo).toLocaleString()} nm to go` : '');
}

// ---------- Enrichment fetches ----------

async function fetchEnrichment(ac) {
  // hexdb (registration, type)
  const hex = ac.hex;
  cachedFetch('hexdb', hex, () => fetchJsonOk(API.hexdb(hex))).then((data) => {
    if (!data) return;
    // Guard against a slow lookup for a previously-selected aircraft repainting
    // the now-current aircraft's subtitle (the photo/route callbacks below
    // already guard via isConnected; this one didn't).
    if (hex !== state.selectedHex) return;
    const subtitle = document.getElementById('detail-subtitle');
    if (subtitle && (data.manufacturer || data.type || data.registered_owners)) {
      const parts = [data.manufacturer && data.type ? `${data.manufacturer} ${data.type}` : (data.type || data.manufacturer), data.registration || ac.registration, data.registered_owners].filter(Boolean);
      subtitle.textContent = parts.join(' · ');
    }
  });

  // photo gallery — render a small carousel for any aircraft with more than one photo.
  const photoEl = document.getElementById('detail-photo');
  if (photoEl) {
    cachedFetch('photo', hex, () => fetchJsonOk(API.photo(hex))).then((data) => {
      if (!photoEl.isConnected) return;
      const photos = Array.isArray(data?.photos) ? data.photos
        : (data?.photo_url ? [{ url: data.photo_url, photographer: data.photographer, link: data.link }] : []);
      renderPhotoGallery(photos);
    }).catch(() => { renderPhotoGallery([]); });
  }

  // Sighting history from the analytics ledger (days seen, extremes).
  renderSightingHistory(hex);

  // Personal note on this aircraft.
  renderNoteField(hex);

  // route
  const routeEl = document.getElementById('detail-route');
  if (routeEl) {
    if (!ac.callsign) { routeEl.innerHTML = '<span class="hint">No callsign — cannot look up route.</span>'; return; }
    cachedFetch('adsbdb', ac.callsign, () => fetchJsonOk(API.adsbdb(ac.callsign))).then((data) => {
      if (!routeEl.isConnected) return;
      if (hex !== state.selectedHex) return;
      if (data && data.origin_icao && data.destination_icao) {
        state.selectedRoute = data;
        // Position may have moved on while the lookup was in flight — use the latest.
        routeEl.innerHTML = routeHtml(data, state.aircraft.get(hex) || ac);
        // The link only does something useful when we know the operator's ICAO prefix to match against.
        routeEl.querySelector('.operator-link')?.addEventListener('click', (e) => {
          openOperatorProfile(e.currentTarget.dataset.operatorIcao, e.currentTarget.dataset.operatorName);
        });
        drawRouteLineOnMap(data, ac);
      } else if (data === null) {
        // Upstream hiccup (502/429) — not cached, so re-selecting retries it.
        routeEl.innerHTML = '<span class="hint err">Route lookup unavailable — try again shortly</span>';
      } else {
        routeEl.innerHTML = '<span class="hint">No route found</span>';
      }
    }).catch(() => routeEl.innerHTML = '<span class="hint err">Route lookup failed</span>');
  }
}

// JSON body of a successful response, or null for any non-2xx (the enrichment
// endpoints answer 502 when an upstream is down). Throws only on network errors.
async function fetchJsonOk(url) {
  const r = await fetch(url);
  return r.ok ? r.json() : null;
}

const _ENRICH_CACHE_CAP = 2000;   // per kind (hexdb/adsbdb/photo)
function cachedFetch(cacheKey, key, fn) {
  const cache = state.enrichmentCache[cacheKey];
  if (!cache) return fn();
  if (cache.has(key)) {
    // Refresh recency (Map preserves insertion order → re-insert moves to newest).
    const v = cache.get(key);
    cache.delete(key); cache.set(key, v);
    return Promise.resolve(v);
  }
  return fn().then((data) => {
    // null = transient failure: don't pin it for the whole session (the server backs
    // off upstream retries itself), so the next selection can succeed.
    if (data == null) return data;
    cache.set(key, data);
    // Bound growth: a busy receiver sees thousands of distinct hexes/callsigns a
    // day, so an uncapped Map leaked tens of MB over a multi-day wall-dashboard
    // session. Evict oldest beyond the cap (the backend caps its own at 8192).
    while (cache.size > _ENRICH_CACHE_CAP) cache.delete(cache.keys().next().value);
    return data;
  });
}

function drawRouteLineOnMap(route, ac) {
  routeLineLayer.clearLayers();
  if (route.origin_lat != null && route.destination_lat != null) {
    const acPos = ac.lat != null ? [ac.lat, ac.lon] : null;
    const origin = [route.origin_lat, route.origin_lon];
    const dest = [route.destination_lat, route.destination_lon];
    const accent = getComputedStyle(document.documentElement).getPropertyValue('--accent').trim();
    const style = { color: accent, weight: 1.5, dashArray: '4 6', opacity: 0.8 };
    if (acPos) {
      L.polyline([origin, acPos], style).addTo(routeLineLayer);
      L.polyline([acPos, dest], style).addTo(routeLineLayer);
    } else {
      L.polyline([origin, dest], style).addTo(routeLineLayer);
    }
  }
}

// ---------- AI explain (Ollama) -------------------------------------------
// The Explain section in the detail panel hides itself when Ollama isn't configured,
// so the feature is invisible to anyone who hasn't opted in. Status comes from a
// single REST call per render — the result is intentionally not cached client-side
// so a fresh settings change is reflected on the very next selection.

async function syncAiSection(ac) {
  const sec = document.getElementById('ai-section');
  if (!sec) return;
  try {
    const status = await fetch('/piscope/api/explain/status').then((r) => r.json());
    if (!status.configured) { sec.hidden = true; return; }
    sec.hidden = false;
    const btn = document.getElementById('ai-explain-btn');
    const hint = document.getElementById('ai-explain-hint');
    if (hint) {
      // Prefer the iteration-7 structured `provider` block (gives a meaningful label for
      // any provider). Fall back to legacy `model` for browsers still on the iter-6 shell.
      const label = status.provider?.model || status.model || '';
      // reachable === false → the last background ping failed (e.g. the claude-shim
      // is down); say so up front instead of letting every click fail. null = unknown.
      if (status.provider?.reachable === false) {
        hint.textContent = `${label || 'AI provider'} unreachable`;
        hint.title = status.provider.error || '';
        hint.classList.add('err');
      } else {
        hint.textContent = label ? `via ${label}` : '';
        hint.title = '';
        hint.classList.remove('err');
      }
    }
    // Replace the click handler each render so it always targets the current aircraft.
    btn.onclick = () => fetchExplain(ac);
    // Chat wiring (iteration 8). The detail panel re-renders on live updates, so we
    // re-bind the send handlers every time. The chat state is anchored to ac.hex: if
    // the user has just selected a different aircraft, drop the prior thread.
    if (_aiChatState.hex && _aiChatState.hex !== ac.hex) {
      _aiChatState.hex = null;
      _aiChatState.turns = [];
    }
    renderAiChat();
    const sendBtn = document.getElementById('ai-chat-send');
    const inputEl = document.getElementById('ai-chat-input');
    if (sendBtn) sendBtn.onclick = () => sendAiChat(ac);
    if (inputEl) {
      inputEl.onkeydown = (e) => {
        // Enter sends; Shift+Enter adds a newline.
        if (e.key === 'Enter' && !e.shiftKey) {
          e.preventDefault();
          sendAiChat(ac);
        }
      };
    }
  } catch (e) {
    sec.hidden = true;
  }
}

// Show only the sub-panel that matches the currently-selected AI provider. Called on
// settings open and when the provider dropdown changes. Iteration-7 multi-provider UI.
function updateAIProviderPanel() {
  const selected = document.getElementById('setting-ai-provider')?.value || '';
  for (const name of ['ollama', 'cloud_api', 'claude_cli']) {
    const panel = document.getElementById(`ai-panel-${name}`);
    if (panel) panel.hidden = (selected !== name);
  }
}

// Cloud-API vendor dropdown: the Base URL field is only relevant to the
// `openai_compatible` vendor (Ollama Cloud / LiteLLM / vLLM / Groq / …), so
// show it only for that choice. Called on settings open and on vendor change.
function updateCloudApiVendorFields() {
  const vendor = document.getElementById('setting-cloud-api-vendor')?.value || 'anthropic';
  const field = document.getElementById('cloud-api-base-url-field');
  if (field) field.hidden = (vendor !== 'openai_compatible');
}

// Settings → AI "Test connection" buttons. All three save the user's typed values
// first so the test reflects what they'd actually be saving (you don't want to
// confuse "I changed the URL but didn't save" with "the URL doesn't work").
async function testOllamaConnection() {
  const out = document.getElementById('test-ollama-result');
  if (!out) return;
  out.textContent = 'Testing…';
  out.style.color = '';
  const url = document.getElementById('setting-ollama-url')?.value.trim();
  const model = document.getElementById('setting-ollama-model')?.value.trim();
  try {
    // Persist URL+model first so /api/ollama/test reads the right values.
    await fetch(API.settings, { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ollama_url: url, ollama_model: model }) });
    const res = await fetch('/piscope/api/ollama/test', { method: 'POST' });
    const data = await res.json();
    if (data.ok) {
      const m = data.configured_model;
      if (m && !data.model_present) {
        out.textContent = `✓ reachable, but model "${m}" not found (have: ${(data.models || []).slice(0,5).join(', ') || 'none'})`;
        out.style.color = 'var(--alert-text)';
      } else {
        out.textContent = `✓ reachable — ${data.models?.length || 0} models available`;
        out.style.color = 'var(--accent-text)';
      }
    } else {
      out.textContent = `✗ ${data.error || 'unreachable'}`;
      out.style.color = 'var(--alert-text)';
    }
  } catch (e) {
    out.textContent = `✗ ${e.message}`;
    out.style.color = 'var(--alert-text)';
  }
}

async function testCloudApiConnection() {
  const out = document.getElementById('test-cloud-api-result');
  if (!out) return;
  out.textContent = 'Testing…';
  out.style.color = '';
  const vendor = document.getElementById('setting-cloud-api-vendor')?.value || 'anthropic';
  const model = document.getElementById('setting-cloud-api-model')?.value.trim() || '';
  const baseUrl = document.getElementById('setting-cloud-api-base-url')?.value.trim() || '';
  const body = { cloud_api_vendor: vendor, cloud_api_model: model, cloud_api_base_url: baseUrl };
  const key = document.getElementById('setting-cloud-api-key')?.value;
  if (key && key !== '***') body.cloud_api_key = key;
  try {
    await fetch(API.settings, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const res = await fetch('/piscope/api/cloud-api/test', { method: 'POST' });
    const data = await res.json();
    if (data.ok) {
      // "endpoint reachable" reads right for the keyless openai_compatible vendor;
      // the hosted vendors are validating an API key, so "key works" is accurate there.
      const okPhrase = vendor === 'openai_compatible' ? 'endpoint reachable' : `${vendor} key works`;
      const m = data.configured_model;
      if (m && !data.model_present) {
        out.textContent = `✓ ${okPhrase}, but model "${m}" wasn't in the list (have: ${(data.models || []).slice(0,3).join(', ') || 'none'})`;
        out.style.color = 'var(--alert-text)';
      } else {
        out.textContent = `✓ ${okPhrase} — ${data.models?.length || 0} models available`;
        out.style.color = 'var(--accent-text)';
      }
    } else {
      out.textContent = `✗ ${data.error || 'unreachable'}`;
      out.style.color = 'var(--alert-text)';
    }
  } catch (e) {
    out.textContent = `✗ ${e.message}`;
    out.style.color = 'var(--alert-text)';
  }
}

async function testClaudeCliConnection() {
  const out = document.getElementById('test-claude-cli-result');
  if (!out) return;
  out.textContent = 'Testing…';
  out.style.color = '';
  const url = document.getElementById('setting-claude-cli-url')?.value.trim() || '';
  const body = { claude_cli_url: url };
  const token = document.getElementById('setting-claude-cli-token')?.value;
  if (token && token !== '***') body.claude_cli_token = token;
  try {
    await fetch(API.settings, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const res = await fetch('/piscope/api/claude-cli/test', { method: 'POST' });
    const data = await res.json();
    if (data.ok) {
      const parts = [];
      if (data.version) parts.push(data.version);
      if (data.model && data.model !== '(default)') parts.push(data.model);
      out.textContent = `✓ shim reachable${parts.length ? ` — ${parts.join(', ')}` : ''}`;
      out.style.color = 'var(--accent-text)';
    } else {
      out.textContent = `✗ ${data.error || 'unreachable'}`;
      out.style.color = 'var(--alert-text)';
    }
  } catch (e) {
    out.textContent = `✗ ${e.message}`;
    out.style.color = 'var(--alert-text)';
  }
}

// Chat state. Persisted across detail re-renders so the conversation survives
// live-state updates of the same aircraft. Reset whenever the user selects a
// different aircraft (hex change) or re-fetches the initial Explain.
const _aiChatState = { hex: null, turns: [] };

// Build the structured aircraft payload we send to /api/explain and to
// /api/explain/followup. Extracted from the original inline payload-build in
// fetchExplain so the chat can reuse it without duplication.
function _aircraftAiPayload(ac) {
  const enr = (ac.callsign && state.enrichmentCache.adsbdb.get(ac.callsign)) || {};
  return {
    hex: ac.hex,
    callsign: ac.callsign,
    type_code: ac.type_code,
    registration: ac.registration,
    airline_name: enr.airline_name,
    origin_name: enr.origin_name,
    origin_municipality: enr.origin_municipality,
    origin_iata: enr.origin_iata,
    origin_icao: enr.origin_icao,
    origin_country_iso: enr.origin_country_iso,
    destination_name: enr.destination_name,
    destination_municipality: enr.destination_municipality,
    destination_iata: enr.destination_iata,
    destination_icao: enr.destination_icao,
    destination_country_iso: enr.destination_country_iso,
    altitude_baro: ac.altitude_baro,
    ground_speed: ac.ground_speed,
    heading: ac.heading,
    vertical_rate: ac.vertical_rate,
    distance_nm: ac.distance_nm,
    on_ground: ac.on_ground,
    squawk: ac.squawk,
    is_emergency_squawk: ac.is_emergency_squawk,
    military: ac.military,
    watchlist_match: isWatchlisted(ac),
  };
}

function renderAiChat() {
  const wrap = document.getElementById('ai-chat');
  const history = document.getElementById('ai-chat-history');
  if (!wrap || !history) return;
  if (!_aiChatState.turns.length) { wrap.hidden = true; return; }
  wrap.hidden = false;
  // Skip rendering the very first assistant turn (it's already shown above
  // as the main brief) so the chat panel only displays the back-and-forth.
  const turns = _aiChatState.turns.slice(1);
  history.innerHTML = turns.map((t) => {
    const cls = t.role === 'user' ? 'ai-chat-turn user' : 'ai-chat-turn assistant';
    return `<div class="${cls}">${escapeHtml(t.content || '')}</div>`;
  }).join('');
  // Auto-scroll to the latest message.
  history.scrollTop = history.scrollHeight;
}

async function sendAiChat(ac) {
  const input = document.getElementById('ai-chat-input');
  const send = document.getElementById('ai-chat-send');
  if (!input || !send) return;
  const question = (input.value || '').trim();
  if (!question) return;
  // Snapshot the history *before* we append the user turn — the backend's
  // `history` field is everything prior; `question` is the new turn.
  const priorHistory = _aiChatState.turns.slice();
  _aiChatState.turns.push({ role: 'user', content: question });
  // Render immediately so the user sees their question while we wait.
  input.value = '';
  input.disabled = true;
  send.disabled = true;
  send.textContent = '…';
  renderAiChat();
  try {
    const res = await fetch('/piscope/api/explain/followup', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        aircraft: _aircraftAiPayload(ac),
        history: priorHistory,
        question,
      }),
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      if (ac.hex !== state.selectedHex) return;
      _aiChatState.turns.push({ role: 'assistant', content: `(failed: ${err.detail || res.statusText})` });
      renderAiChat();
      return;
    }
    const data = await res.json();
    if (ac.hex !== state.selectedHex) return;
    if (data.source === 'unavailable') {
      _aiChatState.turns.push({ role: 'assistant', content: `(unavailable: ${data.error || 'unknown'})` });
    } else {
      _aiChatState.turns.push({ role: 'assistant', content: data.text || '' });
    }
    renderAiChat();
  } catch (e) {
    if (ac.hex !== state.selectedHex) return;
    _aiChatState.turns.push({ role: 'assistant', content: `(network error: ${e.message})` });
    renderAiChat();
  } finally {
    input.disabled = false;
    send.disabled = false;
    send.textContent = 'Send';
    if (ac.hex === state.selectedHex) input.focus();
  }
}

async function fetchExplain(ac) {
  const btn = document.getElementById('ai-explain-btn');
  const result = document.getElementById('ai-result');
  if (!btn || !result) return;
  // Guard against double-fire — the backend de-dups concurrent requests, but the user
  // still sees a frozen button if we don't reflect it visually.
  if (btn.disabled) return;
  btn.disabled = true;
  const label = btn.querySelector('span') || btn;
  const originalText = label.textContent;
  label.textContent = 'Generating…';
  result.innerHTML = '<div class="skeleton skeleton-line wide"></div><div class="skeleton skeleton-line"></div><div class="skeleton skeleton-line"></div>';
  try {
    // Only send the structured enrichment fields the backend allow-lists; anything else
    // is dropped server-side anyway, but keeping the payload small saves bytes. Route info
    // comes from the adsbdb cache (keyed by callsign), which the existing detail flow has
    // already warmed by the time the user clicks Explain.
    const payload = _aircraftAiPayload(ac);
    const res = await fetch('/piscope/api/explain', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      if (ac.hex !== state.selectedHex) return;
      result.innerHTML = `<p class="hint err">Explain failed: ${escapeHtml(err.detail || res.statusText)}</p>`;
      return;
    }
    const data = await res.json();
    if (ac.hex !== state.selectedHex) return;
    if (data.source === 'unavailable') {
      result.innerHTML = `<p class="hint err">AI unavailable: ${escapeHtml(data.error || 'unknown')}</p>`;
      return;
    }
    // Render with paragraph breaks. The brief is plain prose; we escape it and replace
    // double-newlines with <p> tags. No raw HTML from the model ever reaches the DOM.
    const safe = escapeHtml(data.text || '');
    const paragraphs = safe.split(/\n\n+/).map((p) => `<p>${p.replace(/\n/g, '<br>')}</p>`).join('');
    // Verify-the-claim links: Wikipedia for the type, Skybrary as a more rigorous backup.
    // Static URLs — no server-side outbound calls, just user-facing affordances.
    const typeForLink = (ac.type_code || '').toUpperCase();
    const wikipediaLink = typeForLink
      ? `<a target="_blank" rel="noopener noreferrer" href="https://en.wikipedia.org/wiki/Special:Search?search=${encodeURIComponent(typeForLink + ' aircraft')}">Wikipedia</a>`
      : '';
    const skybraryLink = typeForLink
      ? `<a target="_blank" rel="noopener noreferrer" href="https://skybrary.aero/aircraft/${encodeURIComponent(typeForLink.toLowerCase())}">Skybrary</a>`
      : '';
    const verifyRow = typeForLink
      ? `<div class="ai-verify"><span class="hint">Cross-check:</span> ${wikipediaLink}${wikipediaLink && skybraryLink ? ' · ' : ''}${skybraryLink}</div>`
      : '';
    const sourceLabel = data.source === 'cache' ? 'Cached response' : 'Fresh AI response';
    result.innerHTML = `<div class="ai-brief">${paragraphs}</div>${verifyRow}<p class="hint">${sourceLabel}</p>`;
    // Seed the chat thread with the brief as the first assistant message. Any follow-up
    // exchange is appended in sendAiChat. Anchor the chat to this aircraft so a later
    // selection of a different hex resets the conversation.
    _aiChatState.hex = ac.hex;
    _aiChatState.turns = [{ role: 'assistant', content: data.text || '' }];
    renderAiChat();
  } catch (e) {
    if (ac.hex !== state.selectedHex) return;
    result.innerHTML = `<p class="hint err">Network error: ${escapeHtml(e.message)}</p>`;
  } finally {
    btn.disabled = false;
    label.textContent = originalText;
  }
}

// ---------- FlightAware ----------

async function fetchFlightAware(ac) {
  if (!ac.callsign) {
    document.getElementById('fa-fetch-hint').textContent = 'No callsign available';
    return;
  }
  const btn = document.getElementById('fa-fetch-btn');
  const hint = document.getElementById('fa-fetch-hint');
  const result = document.getElementById('fa-result');
  btn.disabled = true;
  hint.textContent = 'Loading…';

  let res;
  try {
    res = await fetch(API.faLookup(ac.callsign, false), { method: 'POST' });
  } catch (e) {
    hint.textContent = 'Network error';
    btn.disabled = false;
    return;
  }
  // Guard JSON parsing: a lighttpd 502/503 during a deploy restart returns an
  // HTML error body, and an unguarded res.json() would throw past the finally-less
  // path and leave the button stuck disabled at "Loading…".
  let payload;
  try {
    payload = await res.json();
    if (payload.blocked === 'over_budget') {
      const ok = confirm(`Monthly FlightAware budget reached ($${(payload.budget.spent_cents / 100).toFixed(2)} of $${(payload.budget.limit_cents / 100).toFixed(2)}). Continue anyway?`);
      if (!ok) { btn.disabled = false; hint.textContent = 'Cancelled'; return; }
      res = await fetch(API.faLookup(ac.callsign, true), { method: 'POST' });
      payload = await res.json();
    }
  } catch (e) {
    btn.disabled = false;
    hint.textContent = 'FlightAware lookup failed';
    return;
  }
  btn.disabled = false;
  hint.textContent = '';
  if (payload.error) {
    result.innerHTML = `<p class="hint err">${escapeHtml(payload.error)}</p>`;
    return;
  }
  if (!payload.flight) {
    result.innerHTML = `<p class="hint">No flight match found for ${escapeHtml(ac.callsign)}.</p>`;
    return;
  }
  result.innerHTML = renderFlightAwareFlight(payload.flight);
  if (payload.budget) updateBudgetBar(payload.budget);
}

function renderFlightAwareFlight(f) {
  const fmt = (k) => f[k] ? new Date(f[k]).toLocaleTimeString() : '—';
  const block = (label, kind) => `
    <dt>${label} ${kind.toUpperCase()}</dt>
    <dd>${fmt('scheduled_' + kind)} <span class="hint">sch</span> · ${fmt('estimated_' + kind)} <span class="hint">est</span> · ${fmt('actual_' + kind)} <span class="hint">act</span></dd>
  `;
  return `
    <dl class="detail-grid">
      <dt>Operator</dt><dd>${escapeHtml(f.operator || '—')}${f.operator_iata ? ` (${escapeHtml(String(f.operator_iata))})` : ''}</dd>
      <dt>Aircraft</dt><dd>${escapeHtml(f.aircraft_type || '—')} · ${escapeHtml(f.registration || '—')}</dd>
      <dt>Status</dt><dd>${escapeHtml(f.status || '—')}${f.progress_percent != null ? ` (${Number(f.progress_percent)}%)` : ''}</dd>
      <dt>Origin</dt><dd>${escapeHtml(f.origin_code_icao || '—')}${f.gate_origin ? ' · gate ' + escapeHtml(f.gate_origin) : ''}${f.terminal_origin ? ' · term ' + escapeHtml(f.terminal_origin) : ''}</dd>
      <dt>Destination</dt><dd>${escapeHtml(f.destination_code_icao || '—')}${f.gate_destination ? ' · gate ' + escapeHtml(f.gate_destination) : ''}${f.terminal_destination ? ' · term ' + escapeHtml(f.terminal_destination) : ''}${f.baggage_claim ? ' · bag ' + escapeHtml(f.baggage_claim) : ''}</dd>
      <dt>Route</dt><dd>${escapeHtml(f.route || '—')}</dd>
      <dt>Filed</dt><dd>${f.filed_altitude != null ? Number(f.filed_altitude) * 100 + ' ft' : '—'} · ${f.filed_airspeed != null ? Number(f.filed_airspeed) + ' kts' : '—'}</dd>
      ${block('OUT (gate)', 'out')}
      ${block('OFF (wheels up)', 'off')}
      ${block('ON (wheels down)', 'on')}
      ${block('IN (gate)', 'in')}
    </dl>
  `;
}

// ---------- Notifications ----------

function fireNotifications() {
  const s = state.settings;
  const browserOK = (typeof Notification !== 'undefined') && Notification.permission === 'granted';
  for (const ac of state.aircraft.values()) {
    if (state.notifiedHexes.has(ac.hex)) continue;
    let kind = null;
    if (s.notify_military && ac.military) kind = 'military';
    else if (s.notify_emergency && ac.is_emergency_squawk) kind = 'emergency';
    else if (s.notify_watchlist && isWatchlisted(ac)) kind = 'watchlist';
    if (!kind) continue;
    state.notifiedHexes.add(ac.hex);
    if (browserOK) {
      const title = kind === 'emergency' ? 'Emergency squawk!'
                  : kind === 'military'  ? 'Military aircraft detected'
                  : 'Watchlist match';
      notify(title, `${ac.display_name} · ${formatDistance(ac)}`);
    }
    if (state.audioEnabled) chimeFor(kind, ac);
    if (kind === 'emergency') autoSnapshotEmergency(ac);
    // Bump events badge — full list is loaded on demand from the server.
    state.eventsUnread += 1;
    updateEventsBadge();
  }
}

function updateEventsBadge() {
  const b = document.getElementById('events-badge');
  if (!b) return;
  if (state.eventsUnread > 0) {
    b.hidden = false;
    b.textContent = state.eventsUnread > 99 ? '99+' : String(state.eventsUnread);
  } else {
    b.hidden = true;
  }
}

/* Trigger a one-off PNG screenshot of the map area when an emergency squawk fires.
 * We use the browser's existing canvas — the Leaflet tile pane is HTML, so we draw
 * everything we have into a fresh canvas (markers via dom-to-image would be heavy;
 * instead we save the marker locations + map URL into a metadata JSON the user can use). */
let _emergencySnapshotCount = 0;
const _EMERGENCY_SNAPSHOT_CAP = 10;   // per page session
async function autoSnapshotEmergency(ac) {
  // Emergency squawks (7500/7600/7700) and hex are RF-spoofable, so cap how many
  // automatic file downloads a session can trigger — otherwise a spoofer cycling
  // hexes could shower the user's downloads folder. The dedup in fireNotifications
  // already limits this to one per hex; this bounds the distinct-hex flood too.
  if (_emergencySnapshotCount >= _EMERGENCY_SNAPSHOT_CAP) return;
  _emergencySnapshotCount += 1;
  try {
    const url = `https://globe.adsb.fi/?icao=${encodeURIComponent(ac.hex)}`;
    const blob = new Blob([JSON.stringify({
      ts: new Date().toISOString(),
      aircraft: ac, receiver: state.receiver, external_link: url,
    }, null, 2)], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `emergency-${ac.hex}-${Date.now()}.json`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 5000);
  } catch (e) { console.warn('emergency snapshot failed', e); }
}

function notify(title, body) {
  try { new Notification(title, { body, icon: '/piscope/static/icons/aircraft.svg' }); } catch (e) {}
}

// ---------- Settings ----------

async function loadSettings() {
  const res = await fetch(API.settings);
  state.settings = await res.json();
  applySettingsToUI();
  populateSettingsModal();
  // The FlightAware budget bar isn't needed to draw the map; don't hold map setup
  // (and so the first tile, the LCP) behind another round-trip.
  refreshBudget();
}

// Single source of truth for theme application — both the topbar select and the
// Appearance dropdown route through this. `persist: true` POSTs the change so it
// survives reload; we use it for user-initiated changes but NOT for the "load from
// server" pass (which would create a no-op POST race on every page load).
function applyTheme(theme, { persist } = {}) {
  if (!theme) return;
  state.settings.theme = theme;
  document.documentElement.dataset.theme = theme;
  syncThemeSelects(theme);
  syncThemeChrome(theme);
  if (persist) rememberTheme(theme);
  refreshThemeColorCache();
  radar?.setVariant(RADAR_VARIANTS[theme] || null);
  if (map) applyTileLayerForTheme();
  // Re-render dependent visuals so the new accent/band colours take effect immediately.
  refreshMapMarkers();
  refreshTrails();
  refreshRangeRings();
  if (state.selectedRoute && state.selectedHex && routeLineLayer) {
    const sel = state.aircraft.get(state.selectedHex);
    if (sel) drawRouteLineOnMap(state.selectedRoute, sel);
  }
  if (typeof scheduleUrlStateWrite === 'function') scheduleUrlStateWrite();
  if (persist) {
    fetch(API.settings, { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ theme }) }).catch(() => {});
  }
}

function syncThemeSelects(theme) {
  const top = document.getElementById('theme-select');
  const setting = document.getElementById('setting-theme');
  if (top && top.value !== theme) top.value = theme;
  if (setting && setting.value !== theme) setting.value = theme;
}

// Theme gallery — one card per <option> of #theme-select, in the top-bar popover and in
// Settings → Appearance. Each swatch carries its own data-theme, so the colours it
// shows are that theme's real tokens from themes.css rather than a copy kept here.
function buildThemeGalleries() {
  const select = document.getElementById('theme-select');
  if (!select) return;
  const makeCard = (opt) => {
    const card = document.createElement('button');
    card.type = 'button';
    card.className = 'theme-card';
    card.dataset.themeId = opt.value;
    card.setAttribute('aria-pressed', 'false');
    card.innerHTML = `<span class="theme-swatch" data-theme="${escapeHtml(opt.value)}">`
      + '<i class="sw-accent"></i><i class="sw-text"></i><i class="sw-text2"></i>'
      + '<i class="sw-band sw-b1"></i><i class="sw-band sw-b2"></i><i class="sw-band sw-b3"></i><i class="sw-band sw-b4"></i>'
      + `</span><span class="theme-name">${escapeHtml(opt.textContent)}</span>`;
    card.addEventListener('click', () => applyTheme(opt.value, { persist: true }));
    return card;
  };
  for (const gridId of ['theme-grid', 'setting-theme-grid']) {
    const grid = document.getElementById(gridId);
    if (!grid || grid.childElementCount) continue;
    // The <optgroup>s in #theme-select become headed sections of the gallery.
    for (const child of select.children) {
      if (child.tagName === 'OPTGROUP') {
        const heading = document.createElement('div');
        heading.className = 'theme-group';
        heading.textContent = child.label;
        grid.appendChild(heading);
        for (const opt of child.children) grid.appendChild(makeCard(opt));
      } else {
        grid.appendChild(makeCard(child));
      }
    }
  }
}

// Things outside the stylesheet that follow the theme: which gallery card is marked
// active, and the browser-chrome colour (mobile address bar / installed-PWA title bar).
function syncThemeChrome(theme) {
  for (const card of document.querySelectorAll('.theme-card')) {
    card.setAttribute('aria-pressed', card.dataset.themeId === theme ? 'true' : 'false');
  }
  const meta = document.querySelector('meta[name="theme-color"]');
  const panel = getComputedStyle(document.documentElement).getPropertyValue('--panel-bg').trim();
  if (meta && panel) meta.setAttribute('content', panel);
}

// Remember the persisted theme in this browser so the next load can paint it before
// /api/settings answers (see the bootstrap in index.html). Only called for the stored
// theme — never for a share-link `#theme=` preview — and never from an embed.
function rememberTheme(theme) {
  if (window.__embed) return;
  try { localStorage.setItem('piscope_theme', theme); } catch (e) { /* storage blocked */ }
}

function applySettingsToUI() {
  const theme = state.settings.theme || DEFAULT_THEME;
  // Sync both theme selects without re-POSTing (server just told us this value).
  document.documentElement.dataset.theme = theme;
  syncThemeSelects(theme);
  syncThemeChrome(theme);
  rememberTheme(theme);
  refreshThemeColorCache();
  state.filters.showGround = !!state.settings.show_ground;
  document.getElementById('show-ground').checked = state.filters.showGround;

  // Persisted feature flags ↔ runtime state
  state.audioEnabled = !!state.settings.audio_alerts_enabled;
  state.audioDirectional = !!state.settings.audio_directional;
  state.follow = !!state.settings.follow_selected;
  syncToggleButtons();
  // Re-apply optional overlays based on persisted settings.
  if (map) {
    syncWeatherOverlay();
    if (state.settings.day_night_enabled) drawTerminator(); else removeTerminator();
  }

  // tell radar which variant to use
  if (radar) radar.setVariant(RADAR_VARIANTS[theme] || null);
  radar?.setAntennaRange(parseFloat(state.settings.antenna_range_nm) || 200);

  // re-apply map tiles for the new theme
  if (map) applyTileLayerForTheme();
  if (map && state.receiver) refreshRangeRings();
  if (map) syncAeroOverlay();
  if (map) syncAirportOverlay();
  if (map) {
    syncLabelPaneAttrs();
    refreshMapMarkers();   // re-render labels in the new mode
    maybePrefetchRoutes();
  }
}

function syncToggleButtons() {
  const setBtn = (id, on, tipOn, tipOff) => {
    const b = document.getElementById(id); if (!b) return;
    b.classList.toggle('active', on);
    b.setAttribute('aria-pressed', on ? 'true' : 'false');
    if (tipOn) b.dataset.tip = on ? tipOn : tipOff;
  };
  setBtn('toggle-audio', state.audioEnabled, 'Audio alerts on · A', 'Audio alerts off · A');
  // Speaker icon follows the state (both the top-bar button and its phone-menu twin).
  const speaker = state.audioEnabled ? '#i-volume' : '#i-volume-off';
  for (const use of document.querySelectorAll('#toggle-audio use, [data-proxy="toggle-audio"] use')) use.setAttribute('href', speaker);
  setBtn('toggle-follow', state.follow, 'Following selected · F', 'Follow selected · F');
  setBtn('detail-follow', state.follow);
  setBtn('toggle-replay', state.replayActive, 'Exit replay · P', 'Replay · P');
  setBtn('toggle-weather', !!state.settings.weather_overlay_enabled);
  setBtn('toggle-day-night', !!state.settings.day_night_enabled);
  setBtn('toggle-heatmap', !!heatmapLayer);
  setBtn('toggle-rings', !!state.settings.range_rings_enabled);
  const mode = state.settings.map_label_mode || 'off';
  for (const b of document.querySelectorAll('#label-mode [data-label-mode]')) {
    b.setAttribute('aria-pressed', b.dataset.labelMode === mode ? 'true' : 'false');
  }
  syncLayersBadge();
}

// ---------- Quick map settings (Layers popover) -------------------------------
// Range rings and label mode also live in Settings → Map; these are the one-click
// versions. Both write through to the server straight away, and openSettings()
// re-reads state.settings, so the modal never saves a stale copy back over them.
function persistSettings(patch) {
  return fetch(API.settings, { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(patch) }).catch(() => {});
}
function toggleRangeRings() {
  state.settings.range_rings_enabled = !state.settings.range_rings_enabled;
  refreshRangeRings();
  syncToggleButtons();
  persistSettings({ range_rings_enabled: state.settings.range_rings_enabled });
}
function setLabelMode(mode) {
  if (!['off', 'callsign', 'full'].includes(mode) || mode === state.settings.map_label_mode) return;
  state.settings.map_label_mode = mode;
  syncLabelPaneAttrs();
  refreshMapMarkers();
  maybePrefetchRoutes();
  syncToggleButtons();
  persistSettings({ map_label_mode: mode });
}

// "Translucent panels" is a per-browser preference (a slow kiosk and a fast laptop can
// share one Pi), so it lives in localStorage rather than the settings table.
function setGlassPreference(on) {
  if (on) delete document.documentElement.dataset.glass;
  else document.documentElement.dataset.glass = 'off';
  try { localStorage.setItem('piscope_glass', on ? '1' : '0'); } catch (e) { /* storage blocked */ }
}

function populateSettingsModal() {
  const s = state.settings;
  document.querySelector(`input[name="feed_mode"][value="${s.feed_mode || 'global'}"]`).checked = true;
  document.getElementById('setting-tar-url').value = s.tar1090_base_url || '';
  document.getElementById('setting-poll').value = s.poll_interval || 2;
  document.getElementById('setting-global-lat').value = s.global_center_lat ?? '';
  document.getElementById('setting-global-lon').value = s.global_center_lon ?? '';
  document.getElementById('setting-global-rad').value = s.global_radius_nm || 250;

  const themeSelect = document.getElementById('setting-theme');
  if (themeSelect && !themeSelect.options.length) {
    for (const opt of document.getElementById('theme-select').options) {
      const o = document.createElement('option');
      o.value = opt.value; o.textContent = opt.textContent;
      themeSelect.appendChild(o);
    }
  }
  themeSelect.value = s.theme || DEFAULT_THEME;
  const glassPref = document.getElementById('pref-glass');
  if (glassPref) glassPref.checked = document.documentElement.dataset.glass !== 'off';

  document.getElementById('setting-rings').value = s.range_rings_nm || '50,100,150,200';
  document.getElementById('setting-rings-enabled').checked = !!s.range_rings_enabled;
  document.getElementById('setting-antenna-range').value = s.antenna_range_nm || 200;
  document.getElementById('setting-trail').value = s.trail_length || 30;

  // Populate the map-style dropdown lazily — once. Always re-select the stored value.
  const mapStyleSel = document.getElementById('setting-map-style');
  if (mapStyleSel && mapStyleSel.options.length <= 1) {
    for (const [key, preset] of Object.entries(TILE_PRESETS)) {
      const opt = document.createElement('option');
      opt.value = key;
      opt.textContent = preset.label;
      mapStyleSel.appendChild(opt);
    }
  }
  mapStyleSel.value = s.map_style && (TILE_PRESETS[s.map_style] || s.map_style === 'automatic') ? s.map_style : 'automatic';

  document.getElementById('setting-fa-key').value = '';
  document.getElementById('fa-key-status').textContent = s.fa_api_key_set ? 'Key stored.' : 'No key stored.';
  document.getElementById('setting-fa-limit').value = ((s.fa_monthly_limit_cents || 0) / 100).toFixed(2);

  const openaipKeyInput = document.getElementById('setting-openaip-key');
  if (openaipKeyInput) openaipKeyInput.value = '';
  const openaipStatus = document.getElementById('openaip-key-status');
  if (openaipStatus) openaipStatus.textContent = s.openaip_api_key_set ? 'Key stored.' : 'No key stored — overlay is disabled until you add one.';

  document.getElementById('setting-notify-military').checked = !!s.notify_military;
  document.getElementById('setting-notify-emergency').checked = !!s.notify_emergency;
  document.getElementById('setting-notify-watchlist').checked = !!s.notify_watchlist;
  document.getElementById('setting-audio-enabled').checked = !!s.audio_alerts_enabled;
  document.getElementById('setting-audio-directional').checked = !!s.audio_directional;
  document.getElementById('setting-watchlist').value = s.watchlist || '';
  const wdEl = document.getElementById('setting-watchdog');
  if (wdEl) wdEl.value = s.watchdog_outage_minutes ?? 5;

  document.getElementById('setting-receiver-lat').value = s.receiver_lat ?? '';
  document.getElementById('setting-receiver-lon').value = s.receiver_lon ?? '';
  document.getElementById('setting-contact-url').value = s.contact_url || '';
  document.getElementById('setting-trail-colour').value = s.trail_colour_mode || 'single';
  document.getElementById('setting-trail-fade').checked = s.trail_fade !== false;
  document.getElementById('setting-backup-dir').value = s.daily_backup_dir || '';
  document.getElementById('setting-label-mode').value = s.map_label_mode || 'off';
  document.getElementById('setting-label-min-zoom').value = s.label_full_min_zoom || 8;

  // Render extra feeds back as "Name|url" lines.
  try {
    const arr = JSON.parse(s.extra_feeds_json || '[]');
    document.getElementById('setting-extra-feeds').value =
      (Array.isArray(arr) ? arr : []).map((f) => `${f.name || ''}|${f.url || ''}`).join('\n');
  } catch (e) {
    document.getElementById('setting-extra-feeds').value = '';
  }

  // AI / digest / SMTP (iteration 5+7). Password inputs intentionally stay blank — the
  // backend returns `***` for SECRET_KEYS so we don't echo them; submitting `***`
  // keeps the stored value as-is.
  const el = (id) => document.getElementById(id);
  // Multi-provider AI (iteration 7). Provider dropdown drives which sub-panel is visible.
  if (el('setting-ai-provider'))     el('setting-ai-provider').value = s.ai_provider || '';
  if (el('setting-ai-chat-max-turns')) el('setting-ai-chat-max-turns').value = s.ai_chat_max_turns || 5;
  if (el('setting-frame-ancestors')) el('setting-frame-ancestors').value = s.frame_ancestors || "'self'";
  if (el('setting-host-guard'))      el('setting-host-guard').checked = !!s.host_guard_enabled;
  if (el('setting-allowed-hosts'))   el('setting-allowed-hosts').value = s.allowed_hosts || '';
  if (el('setting-ollama-url'))      el('setting-ollama-url').value = s.ollama_url || '';
  if (el('setting-ollama-model'))    el('setting-ollama-model').value = s.ollama_model || 'gemma4:latest';
  if (el('setting-ollama-enabled'))  el('setting-ollama-enabled').checked = !!s.ollama_enabled;
  if (el('setting-cloud-api-vendor'))   el('setting-cloud-api-vendor').value = s.cloud_api_vendor || 'anthropic';
  if (el('setting-cloud-api-base-url')) el('setting-cloud-api-base-url').value = s.cloud_api_base_url || '';
  if (el('setting-cloud-api-key'))      el('setting-cloud-api-key').value = '';
  if (el('cloud-api-key-status'))       el('cloud-api-key-status').textContent = s.cloud_api_key_set ? 'A key is currently stored. Leave blank to keep it.' : 'No key stored yet.';
  if (el('setting-cloud-api-model'))    el('setting-cloud-api-model').value = s.cloud_api_model || '';
  if (el('setting-cloud-api-enabled'))  el('setting-cloud-api-enabled').checked = !!s.cloud_api_enabled;
  updateCloudApiVendorFields();
  if (el('setting-claude-cli-url'))     el('setting-claude-cli-url').value = s.claude_cli_url || '';
  if (el('setting-claude-cli-token'))   el('setting-claude-cli-token').value = '';
  if (el('claude-cli-token-status'))    el('claude-cli-token-status').textContent = s.claude_cli_token_set ? 'A token is currently stored. Leave blank to keep it.' : 'No token stored yet.';
  if (el('setting-claude-cli-enabled')) el('setting-claude-cli-enabled').checked = !!s.claude_cli_enabled;
  updateAIProviderPanel();
  if (el('setting-digest-enabled'))  el('setting-digest-enabled').checked = s.digest_enabled !== false;
  if (el('setting-digest-time'))     el('setting-digest-time').value = s.digest_local_time || '07:30';
  if (el('setting-digest-inapp'))    el('setting-digest-inapp').checked = s.digest_deliver_in_app !== false;
  if (el('setting-digest-webhook'))  el('setting-digest-webhook').checked = !!s.digest_deliver_webhook;
  if (el('setting-digest-email'))    el('setting-digest-email').checked = !!s.digest_deliver_email;
  if (el('setting-weekly-enabled'))  el('setting-weekly-enabled').checked = !!s.weekly_digest_enabled;
  if (el('setting-weekly-day'))      el('setting-weekly-day').value = s.weekly_digest_day || 'sun';
  if (el('setting-weekly-time'))     el('setting-weekly-time').value = s.weekly_digest_local_time || '19:00';
  if (el('setting-smtp-host'))       el('setting-smtp-host').value = s.smtp_host || '';
  if (el('setting-smtp-port'))       el('setting-smtp-port').value = s.smtp_port || 587;
  if (el('setting-smtp-user'))       el('setting-smtp-user').value = s.smtp_user || '';
  if (el('setting-smtp-pass'))       el('setting-smtp-pass').value = '';
  if (el('smtp-pass-status'))        el('smtp-pass-status').textContent = s.smtp_pass_set ? 'A password is currently stored. Leave blank to keep it.' : 'No password stored.';
  if (el('setting-smtp-from'))       el('setting-smtp-from').value = s.smtp_from || '';
  if (el('setting-smtp-to'))         el('setting-smtp-to').value = s.smtp_to || '';
  if (el('setting-smtp-starttls'))   el('setting-smtp-starttls').checked = s.smtp_use_starttls !== false;
  if (el('setting-smtp-ssl'))        el('setting-smtp-ssl').checked = !!s.smtp_use_ssl;
}

// Latitude / longitude validators — returns the parsed number or null. Anything outside the
// real-world range is rejected (the most common typo is DMS like 513025.9 instead of 51.5072).
function _parseLat(v) {
  const n = parseFloat(v);
  return Number.isFinite(n) && n >= -90 && n <= 90 ? n : null;
}
function _parseLon(v) {
  const n = parseFloat(v);
  return Number.isFinite(n) && n >= -180 && n <= 180 ? n : null;
}

async function saveSettings() {
  // Pre-validate any coordinate fields and bail with a useful message if they're out of range,
  // so a typo doesn't take the global feed offline silently.
  const fields = {
    'setting-global-lat':  _parseLat(document.getElementById('setting-global-lat').value),
    'setting-global-lon':  _parseLon(document.getElementById('setting-global-lon').value),
    'setting-receiver-lat':_parseLat(document.getElementById('setting-receiver-lat').value),
    'setting-receiver-lon':_parseLon(document.getElementById('setting-receiver-lon').value),
  };
  for (const [id, val] of Object.entries(fields)) {
    const raw = document.getElementById(id).value;
    if (raw.trim() !== '' && val === null) {
      const isLat = id.endsWith('-lat');
      toast(`${isLat ? 'Latitude' : 'Longitude'} "${raw}" is out of range (${isLat ? '-90..90' : '-180..180'}). Decimal degrees, e.g. 51.5072.`);
      document.getElementById(id).focus();
      return;
    }
  }
  const body = {
    feed_mode: document.querySelector('input[name="feed_mode"]:checked')?.value || 'global',
    tar1090_base_url: document.getElementById('setting-tar-url').value.trim(),
    poll_interval: parseInt(document.getElementById('setting-poll').value, 10) || 2,
    global_center_lat: fields['setting-global-lat'],
    global_center_lon: fields['setting-global-lon'],
    global_radius_nm: parseInt(document.getElementById('setting-global-rad').value, 10) || 250,
    // Read theme from the TOPBAR control, not the Appearance-tab dropdown. The topbar is
    // the canonical source of truth (it POSTs on its own change), and reading from the
    // Settings dropdown was overwriting an in-session topbar choice with whatever stale
    // value the modal happened to have. Both stay in sync via syncThemeSelects().
    theme: document.getElementById('theme-select').value,
    map_style: document.getElementById('setting-map-style').value,
    range_rings_nm: document.getElementById('setting-rings').value.trim(),
    range_rings_enabled: document.getElementById('setting-rings-enabled').checked,
    antenna_range_nm: parseInt(document.getElementById('setting-antenna-range').value, 10) || 200,
    trail_length: parseInt(document.getElementById('setting-trail').value, 10) || 30,
    fa_monthly_limit_cents: Math.round(parseFloat(document.getElementById('setting-fa-limit').value || 0) * 100),
    notify_military: document.getElementById('setting-notify-military').checked,
    notify_emergency: document.getElementById('setting-notify-emergency').checked,
    notify_watchlist: document.getElementById('setting-notify-watchlist').checked,
    audio_alerts_enabled: document.getElementById('setting-audio-enabled').checked,
    audio_directional: document.getElementById('setting-audio-directional').checked,
    watchlist: document.getElementById('setting-watchlist').value.trim(),
    watchdog_outage_minutes: Math.max(0, parseInt(document.getElementById('setting-watchdog')?.value, 10) || 0),
    receiver_lat: fields['setting-receiver-lat'],
    receiver_lon: fields['setting-receiver-lon'],
    extra_feeds_json: parseExtraFeeds(document.getElementById('setting-extra-feeds').value),
    contact_url: document.getElementById('setting-contact-url').value.trim(),
    trail_colour_mode: document.getElementById('setting-trail-colour').value,
    trail_fade: document.getElementById('setting-trail-fade').checked,
    daily_backup_dir: document.getElementById('setting-backup-dir').value.trim(),
    map_label_mode: document.getElementById('setting-label-mode').value,
    label_full_min_zoom: parseInt(document.getElementById('setting-label-min-zoom').value, 10) || 8,
    // AI / digest / SMTP — iteration 5+7. Multi-provider AI lives in `ai_provider`;
    // each provider's settings persist independently so switching back doesn't lose config.
    ai_provider:     document.getElementById('setting-ai-provider')?.value || '',
    ai_chat_max_turns: Math.max(1, Math.min(parseInt(document.getElementById('setting-ai-chat-max-turns')?.value, 10) || 5, 20)),
    frame_ancestors: (document.getElementById('setting-frame-ancestors')?.value || "'self'").trim() || "'self'",
    ollama_url:      document.getElementById('setting-ollama-url')?.value.trim() || '',
    ollama_model:    document.getElementById('setting-ollama-model')?.value.trim() || 'gemma4:latest',
    ollama_enabled:  !!document.getElementById('setting-ollama-enabled')?.checked,
    cloud_api_vendor:  document.getElementById('setting-cloud-api-vendor')?.value || 'anthropic',
    cloud_api_base_url: document.getElementById('setting-cloud-api-base-url')?.value.trim() || '',
    cloud_api_model:   document.getElementById('setting-cloud-api-model')?.value.trim() || '',
    cloud_api_enabled: !!document.getElementById('setting-cloud-api-enabled')?.checked,
    claude_cli_url:     document.getElementById('setting-claude-cli-url')?.value.trim() || '',
    claude_cli_enabled: !!document.getElementById('setting-claude-cli-enabled')?.checked,
    digest_enabled:  !!document.getElementById('setting-digest-enabled')?.checked,
    digest_local_time:       document.getElementById('setting-digest-time')?.value.trim() || '07:30',
    digest_deliver_in_app:   !!document.getElementById('setting-digest-inapp')?.checked,
    digest_deliver_webhook:  !!document.getElementById('setting-digest-webhook')?.checked,
    digest_deliver_email:    !!document.getElementById('setting-digest-email')?.checked,
    weekly_digest_enabled:    !!document.getElementById('setting-weekly-enabled')?.checked,
    weekly_digest_day:        document.getElementById('setting-weekly-day')?.value || 'sun',
    weekly_digest_local_time: document.getElementById('setting-weekly-time')?.value.trim() || '19:00',
    smtp_host:    document.getElementById('setting-smtp-host')?.value.trim() || '',
    smtp_port:    parseInt(document.getElementById('setting-smtp-port')?.value, 10) || 587,
    smtp_user:    document.getElementById('setting-smtp-user')?.value.trim() || '',
    smtp_from:    document.getElementById('setting-smtp-from')?.value.trim() || '',
    smtp_to:      document.getElementById('setting-smtp-to')?.value.trim() || '',
    smtp_use_starttls: !!document.getElementById('setting-smtp-starttls')?.checked,
    smtp_use_ssl: !!document.getElementById('setting-smtp-ssl')?.checked,
  };
  // Network access. Only sent when the controls exist, so a mismatched cached shell
  // can never silently switch the guard off. The server adds the Host this page was
  // loaded from to allowed_hosts if the save would otherwise lock it out.
  const hostGuardEl = document.getElementById('setting-host-guard');
  if (hostGuardEl) {
    body.host_guard_enabled = hostGuardEl.checked;
    body.allowed_hosts = document.getElementById('setting-allowed-hosts')?.value.trim() || '';
  }
  // SMTP password — only send if the user typed something. Blank means "leave the stored value alone";
  // backend treats `***` the same way (it's the redacted sentinel returned from get_all).
  const pw = document.getElementById('setting-smtp-pass')?.value;
  if (pw && pw !== '***') body.smtp_pass = pw;
  // Same convention for the iteration-7 cloud API key + Claude CLI bearer token: only
  // include in the POST body if the user just typed something. An empty value means
  // "keep what's stored"; this lets the password input safely render as blank on every open.
  const cloudKey = document.getElementById('setting-cloud-api-key')?.value;
  if (cloudKey && cloudKey !== '***') body.cloud_api_key = cloudKey;
  const claudeTok = document.getElementById('setting-claude-cli-token')?.value;
  if (claudeTok && claudeTok !== '***') body.claude_cli_token = claudeTok;
  let res;
  try {
    res = await fetch(API.settings, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  } catch (e) {
    toast('Could not save settings (network error)');
    return;
  }
  // Only adopt the response when it's a real settings object. On a non-2xx
  // (e.g. 422 validation error, or a 502 mid-deploy) res.json() is an error
  // envelope like {detail: …}; assigning that to state.settings would break
  // theme/filter lookups until reload. Keep the existing settings instead.
  if (res.ok) {
    try { state.settings = await res.json(); } catch (e) { /* keep current */ }
  } else {
    toast('Settings save was rejected by the server');
    return;
  }
  const whOk = await saveWebhooks();  // persist whatever's in the settings modal's webhook editor
  applySettingsToUI();
  if (whOk) closeSettings();
  refreshBudget();
}

function parseExtraFeeds(raw) {
  const feeds = [];
  for (const line of (raw || '').split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const parts = trimmed.split('|');
    if (parts.length < 2) continue;
    const name = parts[0].trim();
    const url = parts.slice(1).join('|').trim();   // allow | in URLs (rare)
    if (!name || !url) continue;
    if (!/^https?:\/\//.test(url)) continue;       // basic sanity
    feeds.push({ name, url, type: 'tar1090' });
  }
  return JSON.stringify(feeds);
}

async function saveFaKey() {
  const key = document.getElementById('setting-fa-key').value.trim();
  if (!key) return;
  const res = await fetch(API.faKey, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ key }) });
  const data = await res.json();
  document.getElementById('fa-key-status').textContent = data.fa_api_key_set ? 'Key stored.' : 'No key stored.';
  document.getElementById('setting-fa-key').value = '';
}

async function refreshBudget() {
  try {
    const res = await fetch(API.faBudget);
    const data = await res.json();
    updateBudgetBar(data);
  } catch (e) {}
}

function updateBudgetBar(b) {
  document.getElementById('fa-spent').textContent = `$${(b.spent_cents / 100).toFixed(2)}`;
  document.getElementById('fa-limit-display').textContent = `$${(b.limit_cents / 100).toFixed(2)}`;
  const box = document.getElementById('fa-budget-box');
  const pct = b.limit_cents ? Math.min(100, (b.spent_cents / b.limit_cents) * 100) : 0;
  document.getElementById('fa-budget-bar-fill').style.width = pct + '%';
  box.classList.toggle('over', !!b.over_budget);
}

// ---------- Test connection ----------

async function testConnection() {
  const url = document.getElementById('setting-tar-url').value.trim();
  const out = document.getElementById('test-result');
  if (!url) { out.textContent = 'Enter a tar1090 URL first.'; return; }
  out.textContent = 'Testing…';
  try {
    const res = await fetch(API.testConn, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ url }) });
    const data = await res.json();
    if (data.ok) {
      out.className = 'hint ok';
      out.textContent = `OK — ${data.count} aircraft visible`;
    } else {
      out.className = 'hint err';
      out.textContent = `Failed: ${data.error || 'unknown'}`;
    }
  } catch (e) {
    out.className = 'hint err';
    out.textContent = `Failed: ${e.message}`;
  }
}

// ---------- Modal + UI wiring ----------

function openSettings() {
  closePopover();
  // Refill from state.settings on every open: the quick toggles (audio, labels, range
  // rings, …) change settings outside this form, and reopening should also discard
  // whatever was typed before a Cancel.
  populateSettingsModal();
  document.getElementById('settings-modal').hidden = false;
  loadWebhooksIntoSettings();
}
function closeSettings() { document.getElementById('settings-modal').hidden = true; }

/* ---------- Weather radar overlay (RainViewer, no key) -------------------- */
async function syncWeatherOverlay() {
  const enabled = !!state.settings.weather_overlay_enabled;
  if (enabled && !weatherOverlayLayer && map) {
    try {
      const res = await fetch('https://api.rainviewer.com/public/weather-maps.json');
      const data = await res.json();
      const frame = (data.radar?.past || []).slice(-1)[0];
      if (!frame) return;
      if (!state.settings.weather_overlay_enabled || weatherOverlayLayer) return;
      // Use RainViewer's 512px tiles — sharper at high zoom than the default 256px.
      // RainViewer serves data up to z12 reliably; Leaflet upscales beyond that with
      // `maxNativeZoom`, so the layer stays useful all the way to street level instead
      // of cutting out at z10 like the old config did.
      const url = `${data.host}${frame.path}/512/{z}/{x}/{y}/4/1_1.png`;
      weatherOverlayLayer = L.tileLayer(url, {
        opacity: 0.55, attribution: '© RainViewer',
        minZoom: 3, maxZoom: 18, minNativeZoom: 3, maxNativeZoom: 12,
        tileSize: 512, zoomOffset: -1,    // 512px tile, account for it
        pane: 'overlayPane',
      });
      weatherOverlayLayer.addTo(map);
    } catch (e) { console.warn('weather overlay failed', e); }
  } else if (!enabled && weatherOverlayLayer) {
    map.removeLayer(weatherOverlayLayer);
    weatherOverlayLayer = null;
  }
  syncToggleButtons();
}
function toggleWeatherOverlay() {
  state.settings.weather_overlay_enabled = !state.settings.weather_overlay_enabled;
  fetch(API.settings, { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ weather_overlay_enabled: state.settings.weather_overlay_enabled }) }).catch(() => {});
  syncWeatherOverlay();
}

/* ---------- Traffic heatmap ----------------------------------------------- */
let _heatmapWanted = false;
let _heatmapToken = 0;
async function toggleHeatmap() {
  if (_heatmapWanted || heatmapLayer) {
    _heatmapWanted = false;
    _heatmapToken += 1;
    if (heatmapLayer) {
      map.removeLayer(heatmapLayer);
      heatmapLayer = null;
    }
    syncToggleButtons();
    return;
  }
  if (typeof L.heatLayer !== 'function') { toast('Heatmap library not loaded'); return; }
  _heatmapWanted = true;
  const tok = ++_heatmapToken;
  try {
    const data = await fetch(API.heatmap).then((r) => r.json());
    if (!_heatmapWanted || tok !== _heatmapToken) return;
    const points = (data.points || []).map((p) => [p.lat, p.lon, Math.min(1, p.hits / 50)]);
    if (!points.length) { _heatmapWanted = false; toast('No heatmap data yet'); syncToggleButtons(); return; }
    heatmapLayer = L.heatLayer(points, { radius: 22, blur: 18, maxZoom: 8, max: 1.0,
      gradient: { 0.2: '#00ffaa', 0.5: '#ffd400', 0.8: '#ff7a00', 1.0: '#ff0040' } });
    heatmapLayer.addTo(map);
  } catch (e) { _heatmapWanted = false; console.warn('heatmap fetch failed', e); }
  syncToggleButtons();
}

/* ---------- Day / night terminator ---------------------------------------- */
function toggleDayNight() {
  state.settings.day_night_enabled = !state.settings.day_night_enabled;
  if (state.settings.day_night_enabled) drawTerminator(); else removeTerminator();
  fetch(API.settings, { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ day_night_enabled: state.settings.day_night_enabled }) }).catch(() => {});
  syncToggleButtons();
}
function removeTerminator() { if (terminatorLayer) { map.removeLayer(terminatorLayer); terminatorLayer = null; } }
function drawTerminator() {
  removeTerminator();
  if (!map) return;
  const now = new Date();
  const rad = Math.PI / 180, deg = 180 / Math.PI;
  const julian = now.getTime() / 86400000 + 2440587.5;
  const T = (julian - 2451545.0) / 36525;
  const L0 = (280.46646 + 36000.76983 * T) % 360;
  const M = (357.52911 + 35999.05029 * T) * rad;
  const C = (1.914602 - 0.004817 * T) * Math.sin(M)
          + (0.019993 - 0.000101 * T) * Math.sin(2 * M)
          + 0.000289 * Math.sin(3 * M);
  const trueLong = (L0 + C) * rad;
  const obliq = 23.4392911 * rad;
  const decl = Math.asin(Math.sin(obliq) * Math.sin(trueLong));
  const gmst = (18.697374558 + 24.06570982441908 * (julian - 2451545.0)) % 24;
  const subsolarLon = -gmst * 15;
  const points = [];
  for (let lon = -180; lon <= 180; lon += 2) {
    const H = ((lon - subsolarLon) * rad);
    const lat = Math.atan(-Math.cos(H) / Math.tan(decl)) * deg;
    points.push([lat, lon]);
  }
  const nightAtNorthPole = Math.sin(decl) < 0;
  if (nightAtNorthPole) points.push([90, 180], [90, -180]);
  else points.push([-90, 180], [-90, -180]);
  terminatorLayer = L.polygon(points, { className: 'terminator-shade', interactive: false }).addTo(map);
}

/* ---------- Notes (in detail panel) --------------------------------------- */
const noteSaveTimers = new Map();
async function renderSightingHistory(hex) {
  const detail = document.getElementById('detail-content');
  if (!detail) return;
  // Drop any stale history section from a previously-selected aircraft.
  detail.querySelectorAll('.detail-history').forEach((el) => el.remove());
  let h;
  try {
    const res = await fetch(API.analyticsAircraft(hex));
    if (res.status === 404) return;          // never logged — show nothing
    if (!res.ok) return;
    h = await res.json();
  } catch (e) { return; }
  // The fetch is async; bail if the user switched aircraft meanwhile.
  if (hex !== state.selectedHex || !h || !h.days_seen) return;
  const ex = h.extremes || {};
  const fmtDate = (ts) => ts ? new Date(ts * 1000).toLocaleDateString() : '—';
  const bits = [];
  bits.push(`<dt>Days seen</dt><dd>${Number(h.days_seen)}</dd>`);
  bits.push(`<dt>First seen</dt><dd>${escapeHtml(fmtDate(h.first_seen))}</dd>`);
  bits.push(`<dt>Last seen</dt><dd>${escapeHtml(fmtDate(h.last_seen))}</dd>`);
  if (ex.max_alt != null) bits.push(`<dt>Highest</dt><dd>${Number(ex.max_alt).toLocaleString()} ft</dd>`);
  if (ex.max_gs != null) bits.push(`<dt>Fastest</dt><dd>${Math.round(Number(ex.max_gs))} kt</dd>`);
  if (ex.max_range_nm != null) bits.push(`<dt>Max range</dt><dd>${Math.round(Number(ex.max_range_nm))} nm</dd>`);
  const section = document.createElement('section');
  section.className = 'detail-history';
  section.innerHTML = `<h3>Sighting history</h3><dl class="detail-grid">${bits.join('')}</dl>`;
  const ql = detail.querySelector('#quick-links')?.closest('section');
  if (ql) detail.insertBefore(section, ql); else detail.appendChild(section);
}

async function renderNoteField(hex) {
  const detail = document.getElementById('detail-content');
  if (!detail || detail.querySelector(`.detail-note[data-hex="${CSS.escape(hex)}"]`)) return;
  let existing = '';
  try { const data = await fetch(API.notes(hex)).then((r) => r.json()); existing = data.note || ''; } catch (e) {}
  // The fetch above is async; if the user switched aircraft while it was in
  // flight, the panel now belongs to a different hex. Bailing here stops a stale
  // section being grafted onto the wrong aircraft's panel (which also caused
  // duplicate note-area/note-status IDs and notes saved against the wrong hex).
  if (hex !== state.selectedHex) return;
  const section = document.createElement('section');
  section.className = 'detail-note';
  section.dataset.hex = hex;
  // No element IDs here — the panel can briefly hold more than one note section
  // during rapid switching, and duplicate IDs make getElementById ambiguous.
  // Scope every lookup to `section` instead.
  section.innerHTML = `
    <h3>Personal note</h3>
    <textarea class="note-area" placeholder="Spot something notable? Add a private note attached to this aircraft."></textarea>
    <span class="hint note-status"></span>
  `;
  const ql = detail.querySelector('#quick-links')?.closest('section');
  if (ql) detail.insertBefore(section, ql); else detail.appendChild(section);
  const area = section.querySelector('.note-area');
  const status = section.querySelector('.note-status');
  area.value = existing;
  area.addEventListener('input', () => {
    const prev = noteSaveTimers.get(hex);
    if (prev) clearTimeout(prev);
    status.textContent = 'Saving…';
    const val = area.value;
    const t = setTimeout(async () => {
      noteSaveTimers.delete(hex);
      try {
        const res = await fetch(API.notes(hex), { method: 'PUT', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ note: val }) });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        status.textContent = 'Saved.';
      } catch (e) { status.textContent = 'Save failed.'; }
    }, 500);
    noteSaveTimers.set(hex, t);
  });
}

/* ---------- Photo carousel ----------------------------------------------- */
function renderPhotoGallery(photos) {
  const root = document.getElementById('detail-photo');
  if (!root) return;
  detailPhotos = (photos || []).filter((p) => /^https:\/\//i.test(p.url || ''));
  detailPhotoIndex = 0;
  root.innerHTML = '';
  root.classList.add('detail-photos');
  root.classList.remove('skeleton');
  // Without a photo the hero collapses to a slim band instead of an empty 16:9 box.
  root.classList.toggle('no-photo', !detailPhotos.length);
  if (!detailPhotos.length) {
    const span = document.createElement('span'); span.className = 'hint';
    span.innerHTML = `${icon('image')}<span>No photo on file</span>`;
    root.appendChild(span);
    return;
  }
  const img = document.createElement('img');
  img.id = 'detail-photo-img';
  img.src = detailPhotos[0].url;
  img.alt = 'aircraft photo';
  img.referrerPolicy = 'no-referrer';
  img.loading = 'lazy';
  root.appendChild(img);
  const credit = document.createElement('div');
  credit.className = 'credit';
  credit.id = 'detail-photo-credit';
  credit.textContent = `© ${detailPhotos[0].photographer || 'planespotters.net'}`;
  root.appendChild(credit);
  if (detailPhotos.length > 1) {
    const prev = document.createElement('button'); prev.className = 'photo-nav prev'; prev.type = 'button';
    prev.setAttribute('aria-label', 'Previous photo'); prev.innerHTML = icon('chevron-left');
    const next = document.createElement('button'); next.className = 'photo-nav next'; next.type = 'button';
    next.setAttribute('aria-label', 'Next photo'); next.innerHTML = icon('chevron-right');
    prev.onclick = (e) => { e.stopPropagation(); rotatePhoto(-1); };
    next.onclick = (e) => { e.stopPropagation(); rotatePhoto(1); };
    root.appendChild(prev); root.appendChild(next);
    const counter = document.createElement('div');
    counter.className = 'photo-counter';
    counter.id = 'detail-photo-counter';
    counter.textContent = `1 / ${detailPhotos.length}`;
    root.appendChild(counter);
  }
}
function rotatePhoto(delta) {
  if (!detailPhotos.length) return;
  detailPhotoIndex = (detailPhotoIndex + delta + detailPhotos.length) % detailPhotos.length;
  const img = document.getElementById('detail-photo-img');
  if (img) img.src = detailPhotos[detailPhotoIndex].url;
  const credit = document.getElementById('detail-photo-credit');
  if (credit) credit.textContent = `© ${detailPhotos[detailPhotoIndex].photographer || 'planespotters.net'}`;
  const counter = document.getElementById('detail-photo-counter');
  if (counter) counter.textContent = `${detailPhotoIndex + 1} / ${detailPhotos.length}`;
}

/* ---------- First-run onboarding wizard ----------------------------------- */
// Shows on first visit only — localStorage key `piscope_onboarded_v1`. The version suffix
// lets us re-trigger the wizard on a future release that introduces a new mandatory setting.
const ONBOARDING_KEY = 'piscope_onboarded_v1';
const WIZARD_TOTAL_STEPS = 4;
let _wizardStep = 1;

function maybeShowOnboarding() {
  if (localStorage.getItem(ONBOARDING_KEY)) return;
  // Skip the wizard if the user already configured receiver coords (e.g. they backed up + restored).
  if (state.settings?.receiver_lat != null && state.settings?.receiver_lon != null) {
    localStorage.setItem(ONBOARDING_KEY, '1');
    return;
  }
  showWizard();
}

function showWizard() {
  const m = document.getElementById('wizard-modal');
  if (!m) return;
  // Pre-fill any existing values so the user can just confirm.
  const latEl = document.getElementById('wizard-lat');
  const lonEl = document.getElementById('wizard-lon');
  const contactEl = document.getElementById('wizard-contact');
  if (latEl) latEl.value = state.settings?.receiver_lat ?? '';
  if (lonEl) lonEl.value = state.settings?.receiver_lon ?? '';
  if (contactEl) contactEl.value = state.settings?.contact_url ?? '';
  _wizardStep = 1;
  renderWizardStep();
  m.hidden = false;
}

function closeWizard(markDone) {
  const m = document.getElementById('wizard-modal');
  if (m) m.hidden = true;
  if (markDone) localStorage.setItem(ONBOARDING_KEY, '1');
}

function renderWizardStep() {
  for (const sec of document.querySelectorAll('.wizard-step')) {
    sec.hidden = String(_wizardStep) !== sec.dataset.step;
  }
  document.getElementById('wizard-back').disabled = _wizardStep === 1;
  document.getElementById('wizard-next').textContent =
    _wizardStep === WIZARD_TOTAL_STEPS ? 'Finish' : 'Next →';
  document.getElementById('wizard-progress').textContent = `${_wizardStep} / ${WIZARD_TOTAL_STEPS}`;
}

// Returns true if the step accepted; false if validation failed (e.g. out-of-range lat).
async function wizardAdvance() {
  if (_wizardStep === 2) {
    // Apply receiver coords. Blank fields → skip (user might just want defaults).
    const latRaw = document.getElementById('wizard-lat').value.trim();
    const lonRaw = document.getElementById('wizard-lon').value.trim();
    if (latRaw || lonRaw) {
      const lat = _parseLat(latRaw);
      const lon = _parseLon(lonRaw);
      const status = document.getElementById('wizard-loc-status');
      if (lat === null || lon === null) {
        status.textContent = 'Invalid coords — lat is -90..90, lon is -180..180.';
        status.style.color = 'var(--alert-text)';
        return false;
      }
      await setReceiverLocation(lat, lon);
      status.textContent = 'Saved.';
      status.style.color = 'var(--accent-text)';
    }
  } else if (_wizardStep === 3) {
    const contact = document.getElementById('wizard-contact').value.trim();
    if (contact) {
      state.settings.contact_url = contact;
      try {
        await fetch(API.settings, { method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ contact_url: contact }) });
      } catch (e) { /* non-fatal */ }
    }
  }
  return true;
}

function bindWizard() {
  const nextBtn = document.getElementById('wizard-next');
  const backBtn = document.getElementById('wizard-back');
  const skipBtn = document.getElementById('wizard-skip');
  const pickBtn = document.getElementById('wizard-pick-map');
  if (!nextBtn) return;
  nextBtn.addEventListener('click', async () => {
    const ok = await wizardAdvance();
    if (!ok) return;
    if (_wizardStep === WIZARD_TOTAL_STEPS) {
      closeWizard(true);
      toast('Setup complete — press ? for the keyboard shortcut help.');
    } else {
      _wizardStep++;
      renderWizardStep();
    }
  });
  backBtn.addEventListener('click', () => {
    if (_wizardStep > 1) { _wizardStep--; renderWizardStep(); }
  });
  skipBtn.addEventListener('click', () => closeWizard(true));
  pickBtn.addEventListener('click', () => {
    // Hide the modal, hand off to the existing pick-on-map flow, and re-open the wizard
    // once the user clicks the map (or hits Esc). The lat/lon inputs will be pre-filled
    // from the freshly-saved settings.
    closeWizard(false);
    enterPickMode();
    // Watch for the next setReceiverLocation completion via a one-shot polling check.
    const start = state.settings?.receiver_lat;
    const check = setInterval(() => {
      if (state.settings?.receiver_lat !== start && state.settings?.receiver_lat != null) {
        clearInterval(check);
        showWizard();
        _wizardStep = 2;
        renderWizardStep();
        document.getElementById('wizard-lat').value = state.settings.receiver_lat;
        document.getElementById('wizard-lon').value = state.settings.receiver_lon;
      }
    }, 400);
    // Give up after 60 s so we don't leak an interval if the user navigates away.
    setTimeout(() => clearInterval(check), 60_000);
  });
}

/* ---------- Operator profile (click airline name in detail panel) --------- */
// Match aircraft to an operator by the 3-letter ICAO callsign prefix (e.g. BAW = British
// Airways). It's not perfect — some carriers don't follow the convention — but it's good
// enough for the 95% case and needs zero extra API calls.
function openOperatorProfile(icao, name) {
  const modal = document.getElementById('operator-modal');
  if (!modal) return;
  icao = (icao || '').toUpperCase().trim();
  const title = document.getElementById('operator-title');
  const list = document.getElementById('operator-list');
  const summary = document.getElementById('operator-summary');
  title.textContent = name || icao || 'Operator';
  list.innerHTML = '';

  // Filter the current feed by callsign prefix. Skip aircraft without a callsign — they can't be matched.
  const fleet = [...state.aircraft.values()]
    .filter((a) => a.callsign && a.callsign.toUpperCase().startsWith(icao))
    .sort((a, b) => (a.distance_nm ?? Infinity) - (b.distance_nm ?? Infinity));

  if (!fleet.length) {
    summary.textContent = `No other ${name || icao} flights currently in view.`;
  } else {
    summary.textContent = `${fleet.length} ${name || icao} aircraft in the current feed, sorted by distance.`;
    for (const ac of fleet) {
      const li = document.createElement('li');
      const dist = ac.distance_nm != null ? `${ac.distance_nm.toFixed(0)} nm` : '—';
      const alt = ac.altitude_baro != null ? `FL${Math.round(ac.altitude_baro / 100)}` : '—';
      li.innerHTML = `
        <span>
          <div class="vname">${escapeHtml(ac.display_name || ac.hex)}</div>
          <div class="vmeta">${escapeHtml([ac.type_code, ac.registration].filter(Boolean).join(' · ') || '—')} · ${alt} · ${dist}</div>
        </span>
        <button class="secondary">Select</button>
      `;
      li.querySelector('button').onclick = () => {
        closeOperatorProfile();
        selectAircraft(ac.hex, { pan: true });
      };
      list.appendChild(li);
    }
  }
  modal.hidden = false;
}
function closeOperatorProfile() {
  const m = document.getElementById('operator-modal');
  if (m) m.hidden = true;
}

/* ---------- Saved views --------------------------------------------------- */
async function openViews() { closePopover(); document.getElementById('views-modal').hidden = false; await loadViews(); }
function closeViews() { document.getElementById('views-modal').hidden = true; }
async function loadViews() {
  try { const data = await fetch(API.views).then((r) => r.json()); savedViewsCache = data.views || []; }
  catch (e) { savedViewsCache = []; }
  const list = document.getElementById('views-list');
  list.innerHTML = '';
  if (!savedViewsCache.length) {
    const li = document.createElement('li');
    li.innerHTML = '<span class="hint">No saved views yet.</span>';
    list.appendChild(li);
    return;
  }
  savedViewsCache.forEach((v) => {
    const li = document.createElement('li');
    li.innerHTML = `
      <span><div class="vname">${escapeHtml(v.name)}</div><div class="vmeta">${Number(v.lat).toFixed(2)}, ${Number(v.lon).toFixed(2)} · z${Number(v.zoom) || ''}</div></span>
      <button class="secondary go" type="button">Go</button>
      <button class="secondary danger del" type="button">Delete</button>
    `;
    li.querySelector('.go').onclick = () => { map.setView([v.lat, v.lon], v.zoom); closeViews(); };
    li.querySelector('.del').onclick = async () => {
      savedViewsCache = savedViewsCache.filter((x) => x !== v);
      await fetch(API.views, { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ views: savedViewsCache }) });
      loadViews();
    };
    list.appendChild(li);
  });
}
async function saveCurrentView() {
  const name = document.getElementById('new-view-name').value.trim();
  if (!name) return;
  const c = map.getCenter();
  savedViewsCache.push({ name, lat: c.lat, lon: c.lng, zoom: map.getZoom() });
  await fetch(API.views, { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ views: savedViewsCache }) });
  document.getElementById('new-view-name').value = '';
  loadViews();
  toast(`Saved view "${name}"`);
}

/* ---------- Webhooks settings UI ----------------------------------------- */
async function loadWebhooksIntoSettings() {
  try { const data = await fetch(API.webhooks).then((r) => r.json()); webhooksCache = data.webhooks || []; }
  catch (e) { webhooksCache = []; }
  renderWebhookList();
}
function renderWebhookList() {
  const root = document.getElementById('webhook-list');
  if (!root) return;
  root.innerHTML = '';
  webhooksCache.forEach((hook, idx) => {
    const row = document.createElement('div');
    row.className = 'webhook-row';
    row.innerHTML = `
      <input class="wh-label" type="text" placeholder="Label (optional)" value="${escapeHtml(hook.label || '')}" />
      <select class="wh-kind">
        <option value="discord">Discord webhook</option>
        <option value="slack">Slack webhook</option>
        <option value="mattermost">Mattermost webhook</option>
        <option value="ntfy">ntfy.sh</option>
        <option value="generic">Generic JSON POST</option>
      </select>
      <input class="wh-url" type="url" placeholder="https://discord.com/api/webhooks/..." value="${escapeHtml(hook.url || '')}" />
      <div class="types-row">
        <label><input type="checkbox" class="wh-t-emergency"> Emergency</label>
        <label><input type="checkbox" class="wh-t-military"> Military</label>
        <label><input type="checkbox" class="wh-t-watchlist"> Watchlist</label>
        <label><input type="checkbox" class="wh-t-rare"> Rare type</label>
        <label><input type="checkbox" class="wh-t-feed_down" title="Watchdog: receiver offline"> Feed down</label>
        <label><input type="checkbox" class="wh-t-feed_recovered" title="Watchdog: receiver back online"> Recovered</label>
        <label><input type="checkbox" class="wh-t-digest" title="Daily digest"> Digest</label>
        <label><input type="checkbox" class="wh-t-weekly_digest" title="Weekly summary"> Weekly</label>
      </div>
      <div class="controls-row">
        <button class="secondary small wh-test" type="button">Send test</button>
        <button class="secondary small danger wh-remove" type="button">Remove</button>
      </div>
    `;
    row.querySelector('.wh-kind').value = hook.kind || 'discord';
    const types = hook.types || [];
    row.querySelector('.wh-t-emergency').checked = types.includes('emergency');
    row.querySelector('.wh-t-military').checked  = types.includes('military');
    row.querySelector('.wh-t-watchlist').checked = types.includes('watchlist');
    row.querySelector('.wh-t-rare').checked      = types.includes('rare');
    row.querySelector('.wh-t-feed_down').checked      = types.includes('feed_down');
    row.querySelector('.wh-t-feed_recovered').checked = types.includes('feed_recovered');
    row.querySelector('.wh-t-digest').checked         = types.includes('digest');
    row.querySelector('.wh-t-weekly_digest').checked  = types.includes('weekly_digest');
    row.querySelector('.wh-remove').onclick = () => {
      webhooksCache = collectWebhooks(true);
      webhooksCache.splice(idx, 1);
      renderWebhookList();
    };
    row.querySelector('.wh-test').onclick = async () => {
      const url = row.querySelector('.wh-url').value.trim();
      const kind = row.querySelector('.wh-kind').value;
      if (!url) { toast('Enter a URL first'); return; }
      try {
        const res = await fetch(API.webhookTest, { method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ url, kind }) });
        const data = await res.json().catch(() => ({}));
        if (res.ok && data.ok !== false) toast('Test sent — check the destination.');
        else toast(`Test failed: ${data.error || data.detail || res.statusText}`);
      } catch (e) { toast('Test failed.'); }
    };
    root.appendChild(row);
  });
}
function collectWebhooks(keepEmpty = false) {
  const out = [];
  document.querySelectorAll('#webhook-list .webhook-row').forEach((row) => {
    const url = row.querySelector('.wh-url').value.trim();
    if (!url && !keepEmpty) return;
    out.push({
      kind: row.querySelector('.wh-kind').value,
      url,
      label: row.querySelector('.wh-label').value.trim(),
      types: [
        row.querySelector('.wh-t-emergency').checked ? 'emergency' : null,
        row.querySelector('.wh-t-military').checked  ? 'military'  : null,
        row.querySelector('.wh-t-watchlist').checked ? 'watchlist' : null,
        row.querySelector('.wh-t-rare').checked      ? 'rare'      : null,
        row.querySelector('.wh-t-feed_down').checked      ? 'feed_down'      : null,
        row.querySelector('.wh-t-feed_recovered').checked ? 'feed_recovered' : null,
        row.querySelector('.wh-t-digest').checked         ? 'digest'         : null,
        row.querySelector('.wh-t-weekly_digest').checked  ? 'weekly_digest'  : null,
      ].filter(Boolean),
    });
  });
  return out;
}
async function saveWebhooks() {
  const list = collectWebhooks();
  try {
    const res = await fetch(API.webhooks, { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ webhooks: list }) });
    if (!res.ok) {
      toast('Webhook save failed');
      return false;
    }
    webhooksCache = list;
    return true;
  } catch (e) {
    toast('Webhook save failed');
    return false;
  }
}
function addWebhook() {
  webhooksCache = collectWebhooks(true);
  webhooksCache.push({ kind: 'discord', url: '', label: '',
    types: ['emergency', 'military', 'watchlist', 'rare'] });
  renderWebhookList();
}

/* ---------- Polar coverage chart ----------------------------------------- */
let polarBinsCache = [];
let polarMaxNmCache = 0;

async function renderPolarCoverage() {
  const canvas = document.getElementById('polar-canvas');
  if (!canvas) return;
  let bins = [];
  try { const data = await fetch(API.coverage).then((r) => r.json()); bins = data.bins || []; } catch (e) { return; }
  polarBinsCache = bins;
  // Draw at device resolution (capped at 2x) so the chart is crisp on HiDPI screens;
  // CSS scales the canvas box, the drawing code keeps working in 480-unit space.
  const SIZE = 480;
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  if (canvas.width !== SIZE * dpr) { canvas.width = SIZE * dpr; canvas.height = SIZE * dpr; }
  const ctx = canvas.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  const W = SIZE, H = SIZE;
  ctx.clearRect(0, 0, W, H);
  const cx = W / 2, cy = H / 2;
  const maxNm = Math.max(50, ...bins.map((b) => b.max_nm || 0));
  const R = Math.min(W, H) / 2 - 34;
  const css = getComputedStyle(document.documentElement);
  const accent = (css.getPropertyValue('--accent').trim() || '#3ddcb0');
  const text = (css.getPropertyValue('--secondary-text').trim() || '#aaa');
  const grid = colorWithAlpha(css.getPropertyValue('--primary-text').trim() || '#ffffff', 0.14);
  ctx.font = '11px ui-sans-serif, system-ui, sans-serif';
  // Range rings + spokes
  ctx.strokeStyle = grid; ctx.lineWidth = 1;
  for (let i = 1; i <= 4; i++) {
    ctx.beginPath(); ctx.arc(cx, cy, (R * i) / 4, 0, Math.PI * 2); ctx.stroke();
  }
  for (let d = 0; d < 360; d += 45) {
    const rd = (d - 90) * Math.PI / 180;
    ctx.beginPath(); ctx.moveTo(cx, cy); ctx.lineTo(cx + R * Math.cos(rd), cy + R * Math.sin(rd)); ctx.stroke();
  }
  // Coverage polygon. colorWithAlpha (radar.js) copes with rgb()/hex theme tokens —
  // the old `accent + '33'` only produced a valid colour for #hex themes, so in the
  // rgb() ones the fill silently fell back to an opaque blob.
  if (bins.length) {
    ctx.beginPath();
    bins.forEach((b, i) => {
      const r = ((b.max_nm || 0) / maxNm) * R;
      const rd = (b.bearing - 90) * Math.PI / 180;
      const x = cx + r * Math.cos(rd), y = cy + r * Math.sin(rd);
      if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
    });
    ctx.closePath();
    const fill = ctx.createRadialGradient(cx, cy, 0, cx, cy, R);
    fill.addColorStop(0, colorWithAlpha(accent, 0.08));
    fill.addColorStop(1, colorWithAlpha(accent, 0.34));
    ctx.fillStyle = fill; ctx.fill();
    ctx.strokeStyle = accent; ctx.lineWidth = 1.75; ctx.lineJoin = 'round'; ctx.stroke();
  }
  // Labels last so they sit on top of the fill.
  ctx.fillStyle = text; ctx.textBaseline = 'middle';
  ctx.textAlign = 'left';
  for (let i = 1; i <= 4; i++) {
    ctx.fillText(`${Math.round((maxNm * i) / 4)} nm`, cx + 5, cy - (R * i) / 4 + 8);
  }
  ctx.textAlign = 'center';
  ctx.font = '600 12px ui-sans-serif, system-ui, sans-serif';
  for (const [label, d] of [['N', 0], ['E', 90], ['S', 180], ['W', 270]]) {
    const rd = (d - 90) * Math.PI / 180;
    ctx.fillText(label, cx + (R + 16) * Math.cos(rd), cy + (R + 16) * Math.sin(rd));
  }
  // Receiver at the centre
  ctx.beginPath(); ctx.arc(cx, cy, 3, 0, Math.PI * 2); ctx.fillStyle = accent; ctx.fill();
  polarMaxNmCache = maxNm;
  if (!canvas._polarHover) { canvas._polarHover = true; canvas.addEventListener('mousemove', polarMouseMove); canvas.addEventListener('mouseleave', polarMouseLeave); }
}

function polarMouseMove(e) {
  const canvas = e.currentTarget;
  const rect = canvas.getBoundingClientRect();
  const cx = rect.width / 2, cy = rect.height / 2;
  const dx = e.clientX - rect.left - cx;
  const dy = e.clientY - rect.top - cy;
  const ang = (Math.atan2(dy, dx) * 180 / Math.PI + 90 + 360) % 360;
  const bearing = Math.round(ang);
  const bin = polarBinsCache.find((b) => b.bearing === bearing) || { max_nm: 0 };
  let tip = document.getElementById('polar-tooltip');
  if (!tip) {
    tip = document.createElement('div'); tip.id = 'polar-tooltip'; tip.className = 'context-menu polar-tip';
    document.body.appendChild(tip);
  }
  const compass = ['N','NE','E','SE','S','SW','W','NW'][Math.round(bearing/45)%8];
  tip.innerHTML = `<strong>${bearing}°</strong> ${compass}<br>${(bin.max_nm || 0).toFixed(1)} nm`;
  tip.style.left = (e.clientX + 14) + 'px';
  tip.style.top = (e.clientY + 14) + 'px';
  tip.style.display = 'block';
}
function polarMouseLeave() { const tip = document.getElementById('polar-tooltip'); if (tip) tip.style.display = 'none'; }

async function renderLeaderboard() {
  let types = [];
  try { const data = await fetch(API.leaderboard).then((r) => r.json()); types = data.types || []; } catch (e) {}
  const tbody = document.getElementById('leaderboard-rows');
  if (!tbody) return;
  tbody.innerHTML = '';
  if (!types.length) {
    const tr = document.createElement('tr');
    tr.innerHTML = '<td colspan="4" class="hint">No type history yet — let it run for a while.</td>';
    tbody.appendChild(tr);
    return;
  }
  for (const t of types) {
    const tr = document.createElement('tr');
    tr.innerHTML = `
      <td>${escapeHtml(t.type_code)}</td>
      <td>${(t.sightings || 0).toLocaleString()}</td>
      <td>${t.first_seen ? new Date(t.first_seen * 1000).toLocaleDateString() : '—'}</td>
      <td>${t.last_seen ? new Date(t.last_seen * 1000).toLocaleString() : '—'}</td>
    `;
    tbody.appendChild(tr);
  }
}

/* ---------- Analytics tab (iteration 12) ----------------------------------- */
// All charts are plain HTML/CSS (divs sized by percentage + native title tooltips) —
// no chart library, consistent with the hand-drawn polar canvas and theme-aware via
// the existing CSS custom properties. Hour-of-day data is keyed in UTC server-side,
// so axis labels say so.

let analyticsRange = '7d';
const DOW_LABELS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

function setAnalyticsRange(range) {
  analyticsRange = range;
  for (const b of document.querySelectorAll('#analytics-range .range-btn')) {
    b.classList.toggle('active', b.dataset.range === range);
  }
  renderAnalytics();
}

function _anaBar(label, value, max, { title = '', color = 'var(--accent)', valueText = null } = {}) {
  const pct = max > 0 ? Math.max(1, Math.round((value / max) * 100)) : 0;
  return `
    <div class="bar-row" title="${escapeHtml(title)}">
      <span class="bar-label">${label}</span>
      <div class="bar-track"><div class="bar-fill" style="width:${pct}%; background:${color}"></div></div>
      <span class="bar-value">${valueText != null ? valueText : value.toLocaleString()}</span>
    </div>`;
}

function _anaColumns(points, { labelOf, valueOf, titleOf }) {
  // Vertical column chart. `points` already ordered left→right.
  const max = Math.max(1, ...points.map(valueOf));
  const cols = points.map((p) => {
    const v = valueOf(p);
    const h = Math.max(2, Math.round((v / max) * 100));
    return `<div class="col" title="${escapeHtml(titleOf(p))}">
      <div class="col-fill" style="height:${h}%"></div>
      <span class="col-label">${escapeHtml(labelOf(p))}</span>
    </div>`;
  }).join('');
  return `<div class="col-chart">${cols}</div>`;
}

function _anaHeatmap(matrix) {
  if (!matrix || !matrix.length) return '<p class="hint">No hourly data yet — accumulates from first run.</p>';
  const byCell = new Map();
  let max = 0;
  for (const m of matrix) {
    byCell.set(`${m.dow}:${m.hod}`, m);
    if (m.avg_unique > max) max = m.avg_unique;
  }
  let html = '<div class="hm-grid"><span class="hm-corner"></span>';
  for (let h = 0; h < 24; h++) html += `<span class="hm-head">${h % 3 === 0 ? h : ''}</span>`;
  for (let d = 0; d < 7; d++) {
    html += `<span class="hm-dow">${DOW_LABELS[d]}</span>`;
    for (let h = 0; h < 24; h++) {
      const m = byCell.get(`${d}:${h}`);
      const v = m ? m.avg_unique : 0;
      const op = max > 0 && v > 0 ? (0.12 + 0.88 * (v / max)).toFixed(2) : 0;
      const title = m
        ? `${DOW_LABELS[d]} ${String(h).padStart(2, '0')}:00 UTC — avg ${v} aircraft (${m.hours_counted}h sampled)`
        : `${DOW_LABELS[d]} ${String(h).padStart(2, '0')}:00 UTC — no data`;
      html += `<span class="hm-cell" title="${escapeHtml(title)}"><i style="opacity:${op}"></i></span>`;
    }
  }
  return html + '</div>';
}

function _anaChip(label, value, title = '') {
  if (value == null || value === '') return '';
  return `<div class="ana-chip" title="${escapeHtml(title)}"><span class="chip-value">${value}</span><span class="chip-label">${escapeHtml(label)}</span></div>`;
}

function _anaName(x) {
  return escapeHtml(x.callsign || x.registration || (x.hex || '').toUpperCase() || '—');
}

function _anaNotableList(entries, emptyText) {
  if (!entries || !entries.length) return `<p class="hint">${escapeHtml(emptyText)}</p>`;
  return `<ul class="notable-list">${entries.slice(0, 12).map((e) => {
    const chips = (e.reasons || []).map((r) => `<span class="reason-chip" title="rule: ${escapeHtml(r.rule)}">${escapeHtml(r.label)}</span>`).join('');
    const type = e.type_code ? ` <code>${escapeHtml(e.type_code)}</code>` : '';
    const when = e.last_seen ? new Date(e.last_seen * 1000).toLocaleString() : '—';
    return `<li><div class="notable-head"><strong>${_anaName(e)}</strong>${type}<span class="hint">${escapeHtml(when)}</span></div><div class="notable-chips">${chips}</div></li>`;
  }).join('')}</ul>`;
}

function _anaEmergencies(list) {
  if (!list || !list.length) return '<p class="hint">No emergency squawks in this window. Good.</p>';
  return `<ul class="ana-records">${list.slice(0, 8).map((e) => {
    const sq = e.squawk ? ` squawk <code>${escapeHtml(e.squawk)}</code>` : '';
    return `<li>${icon('alert', 'alert')}<span><strong>${_anaName(e)}</strong>${sq} — ${new Date(e.ts * 1000).toLocaleString()}</span></li>`;
  }).join('')}</ul>`;
}

function _anaReturning(data) {
  const list = (data && data.aircraft) || [];
  if (!list.length) {
    return '<p class="hint">Nothing seen on 2+ distinct days yet — this fills in as the sighting ledger accumulates history.</p>';
  }
  const rows = list.slice(0, 20).map((r) => `
    <tr>
      <td><code>${escapeHtml((r.hex || '').toUpperCase())}</code></td>
      <td>${_anaName(r)}${r.is_new ? ' <span class="ana-badge new" title="Became a returning visitor in this window">NEW</span>' : ''}${r.military ? ' <span class="ana-badge mil">MIL</span>' : ''}</td>
      <td>${escapeHtml(r.type_code || '—')}</td>
      <td>${r.days_seen}</td>
      <td>${r.first_seen ? new Date(r.first_seen * 1000).toLocaleDateString() : '—'}</td>
      <td>${r.last_seen ? new Date(r.last_seen * 1000).toLocaleString() : '—'}</td>
    </tr>`).join('');
  return `<table class="stats-table"><thead><tr><th>Hex</th><th>Aircraft</th><th>Type</th><th>Days</th><th>First seen</th><th>Last seen</th></tr></thead><tbody>${rows}</tbody></table>`;
}

async function _fetchJsonOrNull(url) {
  try {
    const r = await fetch(url);
    if (!r.ok) return null;
    return await r.json();
  } catch (e) { return null; }
}

async function renderAnalytics() {
  const body = document.getElementById('analytics-body');
  const caption = document.getElementById('analytics-caption');
  if (!body) return;
  body.innerHTML = '<div class="skeleton skeleton-line wide"></div><div class="skeleton skeleton-line"></div><div class="skeleton skeleton-line"></div>';
  let d, notable, returning;
  try {
    const [r, nt, rt] = await Promise.all([
      fetch(API.analytics(analyticsRange)),
      _fetchJsonOrNull(API.analyticsNotable(analyticsRange)),
      _fetchJsonOrNull(API.analyticsReturning(analyticsRange)),
    ]);
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    d = await r.json();
    notable = nt;
    returning = rt;
  } catch (e) {
    body.innerHTML = `<p class="hint err">Failed to load analytics: ${escapeHtml(e.message)}</p>`;
    if (caption) caption.textContent = '';
    return;
  }

  const t = d.totals || {};
  const tr = d.traffic || {};

  // --- toolbar caption: honest coverage note -------------------------------
  if (caption) {
    const bits = [];
    if (d.meta?.sightings_coverage_start) bits.push(`per-aircraft data since ${d.meta.sightings_coverage_start}`);
    bits.push(`generated ${new Date((d.generated_at || 0) * 1000).toLocaleTimeString()}`);
    caption.textContent = bits.join(' · ');
  }

  // --- summary chips --------------------------------------------------------
  const bh = tr.busiest_hour, bd = tr.busiest_dow, bday = tr.busiest_day;
  const chips =
    _anaChip('unique aircraft', (t.unique_aircraft ?? 0).toLocaleString(), 'Distinct hexes in the window (sighting ledger)') +
    _anaChip('aircraft-days', (t.aircraft_days ?? 0).toLocaleString(), 'Sum of per-day unique counts — covers full day history') +
    _anaChip('military', (t.military_unique ?? 0).toLocaleString(), 'Distinct military/government aircraft in window — DB flag, hex-allocation, or callsign rules (matches the Military panel)') +
    _anaChip('alerts', (t.events ?? 0).toLocaleString(), Object.entries(t.events_by_kind || {}).map(([k, v]) => `${k}: ${v}`).join(', ') || 'No events in window') +
    _anaChip('max range', t.max_range_nm ? `${Math.round(t.max_range_nm)} nm` : null) +
    _anaChip('busiest hour', bh ? `${String(bh.hod).padStart(2, '0')}:00z` : null, bh ? `avg ${bh.avg_unique} aircraft` : '') +
    _anaChip('busiest day', bd ? DOW_LABELS[bd.dow] : null, bd ? `avg ${bd.avg_obs_per_hour} obs/h` : '') +
    _anaChip('peak date', bday ? bday.date : null, bday ? `${bday.unique_aircraft} unique aircraft` : '');

  // --- traffic over time: hourly columns for 24h, daily columns otherwise ---
  let trafficChart, trafficTitle;
  if (analyticsRange === '24h') {
    const hours = (tr.hourly || []).slice(-24);
    trafficTitle = 'Traffic by hour (UTC)';
    trafficChart = hours.length
      ? _anaColumns(hours, {
          labelOf: (h) => parseInt(h.hour.slice(11), 10) % 3 === 0 ? h.hour.slice(11) : '',
          valueOf: (h) => h.unique_aircraft || 0,
          titleOf: (h) => `${h.hour}:00 UTC — ${h.unique_aircraft} unique, ${h.obs.toLocaleString()} obs`,
        })
      : '<p class="hint">No hourly data yet.</p>';
  } else {
    const days = (tr.daily || []).slice(-90);
    trafficTitle = days.length === (tr.daily || []).length ? 'Traffic by day' : 'Traffic by day (last 90 shown)';
    trafficChart = days.length
      ? _anaColumns(days, {
          labelOf: (x) => x.date.slice(8),
          valueOf: (x) => x.unique_aircraft || 0,
          titleOf: (x) => `${x.date} — ${(x.unique_aircraft || 0).toLocaleString()} unique aircraft, max range ${Math.round(x.max_range_nm || 0)} nm`,
        })
      : '<p class="hint">No daily history yet.</p>';
  }

  // --- type + operator breakdowns -------------------------------------------
  const types = (d.types || []).slice(0, 12);
  const typeMax = Math.max(1, ...types.map((x) => x.sightings));
  const typeBars = types.map((x) => _anaBar(
    `<code>${escapeHtml(x.type_code)}</code>`, x.sightings, typeMax,
    { title: `${x.type_code}: ${x.unique_aircraft} aircraft (${x.category})` },
  )).join('') || '<p class="hint">No typed sightings in window yet.</p>';

  const ops = (d.operators || []).slice(0, 12);
  const opMax = Math.max(1, ...ops.map((x) => x.sightings));
  const opBars = ops.map((x) => _anaBar(
    escapeHtml(x.name || `${x.prefix} (unresolved)`), x.sightings, opMax,
    { title: `${x.prefix} — ${x.name || 'unknown operator'}${x.country ? ', ' + x.country : ''} · ${x.unique_aircraft} aircraft` },
  )).join('') || '<p class="hint">No airline-style callsigns in window yet.</p>';
  const cov = d.operator_coverage || {};
  const opNote = cov.airline_style
    ? `<p class="hint">${cov.resolved.toLocaleString()} of ${cov.airline_style.toLocaleString()} airline-style sightings resolved (${cov.with_callsign.toLocaleString()} had any callsign).</p>` : '';

  // --- altitude bands + range histogram --------------------------------------
  const bands = d.altitude_bands || {};
  const bandDefs = [
    ['ground', 'GND'], ['low', '<10k'], ['mid', '10–25k'], ['high', '25–35k'], ['very_high', '35k+'],
  ];
  const bandMax = Math.max(1, ...bandDefs.map(([k]) => bands[k] || 0));
  const bandBars = bandDefs.map(([k, label]) => _anaBar(
    label, bands[k] || 0, bandMax,
    { color: bandColorVar(k), title: `${label}: ${(bands[k] || 0).toLocaleString()} observations` },
  )).join('');

  const hist = (d.ranges?.histogram) || [];
  const histMax = Math.max(1, ...hist.map((h) => h.count));
  const histBars = hist.map((h) => _anaBar(
    h.bucket_nm >= 250 ? '250+' : `${h.bucket_nm}–${h.bucket_nm + 25}`, h.count, histMax,
    { title: `${h.count} aircraft peaked in this range band (nm)` },
  )).join('') || '<p class="hint">No range data in window yet.</p>';
  const rangeNote = (d.ranges?.max_nm)
    ? `<p class="hint">Window extremes: furthest ${d.ranges.max_nm} nm · closest ${d.ranges.min_nm ?? '—'} nm</p>` : '';

  // --- records broken in window ----------------------------------------------
  const broken = (d.records?.broken_in_window) || [];
  const recordsHtml = broken.length
    ? `<ul class="ana-records">${broken.map((r) => {
        const who = escapeHtml(r.callsign || r.registration || r.hex || '—');
        const unit = (r.category === 'lowest_alt' || r.category === 'highest') ? ' ft'
          : r.category === 'fastest' ? ' kts' : ' nm';
        return `<li>${icon('star-fill')}<span><strong>${escapeHtml(r.label || r.category)}</strong> — ${Number(r.value).toLocaleString()}${unit} by ${who} (${new Date(r.recorded_at * 1000).toLocaleDateString()})</span></li>`;
      }).join('')}</ul>`
    : '<p class="hint">No all-time records broken in this window. See the Records tab for the standing bests.</p>';

  // --- notable + returning (phase 3 — rule matches + multi-day visitors) -----
  const notableHtml = notable ? `
    <div class="ana-grid2">
      <div class="ana-section"><h4>Military / government</h4>${_anaNotableList(notable.military, 'No military or government contacts matched in this window.')}</div>
      <div class="ana-section"><h4>Unusual</h4>${_anaNotableList(notable.unusual, 'Nothing unusual matched in this window.')}</div>
    </div>
    <div class="ana-section"><h4>Emergency squawks</h4>${_anaEmergencies(notable.emergencies)}</div>`
    : '<p class="hint">Notable-aircraft data unavailable.</p>';
  const returningHtml = `
    <div class="ana-section"><h4>Returning aircraft (2+ distinct days, active in window)</h4>${_anaReturning(returning)}</div>`;

  body.innerHTML = `
    <div class="ana-chips">${chips}</div>
    <div class="ana-section"><h4>${trafficTitle}</h4>${trafficChart}</div>
    <div class="ana-section"><h4>Busy hours — hour of day (UTC) × day of week</h4>${_anaHeatmap(tr.matrix)}</div>
    <div class="ana-grid2">
      <div class="ana-section"><h4>Top aircraft types</h4>${typeBars}</div>
      <div class="ana-section"><h4>Top operators</h4>${opBars}${opNote}</div>
    </div>
    <div class="ana-grid2">
      <div class="ana-section"><h4>Altitude bands (observation-weighted)</h4>${bandBars}</div>
      <div class="ana-section"><h4>Range distribution (per-aircraft best, nm)</h4>${histBars}${rangeNote}</div>
    </div>
    ${notableHtml}
    ${returningHtml}
    <div class="ana-section"><h4>Records broken in window</h4>${recordsHtml}</div>
  `;
}

function switchStatsTab(name) {
  for (const t of document.querySelectorAll('.tab[data-stats-tab]')) t.classList.toggle('active', t.dataset.statsTab === name);
  for (const s of document.querySelectorAll('.stats-section')) s.classList.toggle('active', s.dataset.statsSection === name);
  if (name === 'analytics') renderAnalytics();
  if (name === 'today') renderTodayDigest();
  if (name === 'coverage') renderPolarCoverage();
  if (name === 'leaderboard') renderLeaderboard();
  if (name === 'records') renderRecords();
  if (name === 'bookmarks') renderBookmarksPanel();
}

/* ---------- Today digest card (iteration 5) ------------------------------- */
// Pulls the most-recent persisted digest from /api/digest. Either pre-baked by the
// daily scheduler, or fresh via the "Generate now" button (calls /api/digest/run).
async function renderTodayDigest() {
  const card = document.getElementById('today-card');
  const stamp = document.getElementById('today-generated');
  if (!card || !stamp) return;
  card.innerHTML = '<div class="skeleton skeleton-line wide"></div><div class="skeleton skeleton-line"></div><div class="skeleton skeleton-line"></div>';
  stamp.textContent = 'Loading…';
  try {
    const data = await fetch('/piscope/api/digest').then((r) => r.json());
    paintDigestCard(data.digest);
  } catch (e) {
    card.innerHTML = `<p class="hint err">Failed to load digest: ${escapeHtml(e.message)}</p>`;
    stamp.textContent = '';
  }
}

function paintDigestCard(digest) {
  const card = document.getElementById('today-card');
  const stamp = document.getElementById('today-generated');
  if (!card || !stamp) return;
  if (!digest) {
    card.innerHTML = '<p class="hint">No digest yet — click Generate now or wait until the configured time.</p>';
    stamp.textContent = '';
    return;
  }
  const gen = new Date((digest.generated_at || 0) * 1000);
  stamp.textContent = `Generated ${gen.toLocaleString()} · window ${digest.window_hours || 24}h`;
  const t = digest.totals || {};
  const by = t.by_kind || {};
  const byBits = Object.entries(by).sort((a, b) => b[1] - a[1])
    .map(([k, v]) => `<span class="digest-pill">${escapeHtml(k)} ×${Number(v) || 0}</span>`).join('');
  const topTypes = (digest.top_types || []).slice(0, 8)
    .map((r) => `<tr><td>${escapeHtml(r.type_code)}</td><td>${Number(r.sightings) || 0}</td></tr>`).join('');
  const newTypes = (digest.new_types_in_window || []).map((t) => `<code>${escapeHtml(t)}</code>`).join(' ');
  const callouts = (digest.callouts || []).slice(0, 10).map((c) => {
    const when = new Date((c.ts || 0) * 1000).toLocaleTimeString();
    const name = escapeHtml(c.display_name || c.callsign || c.hex || '—');
    const type = c.type_code ? ` <span class="hint">(${escapeHtml(c.type_code)})</span>` : '';
    const dist = (typeof c.distance_nm === 'number') ? ` · ${c.distance_nm.toFixed(0)}nm` : '';
    return `<li><span class="digest-kind digest-kind-${escapeHtml(c.kind)}">${escapeHtml(c.kind)}</span> <strong>${name}</strong>${type}<span class="hint">${dist} · ${when}</span></li>`;
  }).join('');
  const ai = digest.ai_commentary
    ? `<section class="digest-ai"><h4>${icon('sparkles')}AI commentary</h4><p>${escapeHtml(digest.ai_commentary)}</p></section>`
    : '';
  card.innerHTML = `
    <section class="digest-headlines">
      <div class="digest-stat"><div class="digest-stat-value">${Number(t.events) || 0}</div><div class="hint">alerts</div></div>
      <div class="digest-stat"><div class="digest-stat-value">${Number(t.unique_aircraft_today) || 0}</div><div class="hint">unique today</div></div>
      <div class="digest-stat"><div class="digest-stat-value">${Number(t.peak_concurrent_aircraft) || 0}</div><div class="hint">peak concurrent</div></div>
      <div class="digest-stat"><div class="digest-stat-value">${Math.round(Number(t.max_range_nm_today) || 0)}</div><div class="hint">max range nm</div></div>
    </section>
    ${byBits ? `<div class="digest-breakdown">${byBits}</div>` : ''}
    ${topTypes ? `<section><h4>Top types in window</h4><table class="stats-table"><thead><tr><th>Type</th><th>Sightings</th></tr></thead><tbody>${topTypes}</tbody></table></section>` : ''}
    ${newTypes ? `<section><h4>New types in window</h4><p>${newTypes}</p></section>` : ''}
    ${callouts ? `<section><h4>Notable sightings</h4><ul class="digest-callouts">${callouts}</ul></section>` : ''}
    ${ai}
  `;
}

async function runDigestNow() {
  const btn = document.getElementById('today-refresh');
  if (!btn || btn.disabled) return;
  btn.disabled = true;
  const orig = btn.textContent;
  btn.textContent = 'Generating…';
  try {
    const res = await fetch('/piscope/api/digest/run', { method: 'POST' });
    const data = await res.json();
    if (res.ok && data.digest) {
      paintDigestCard(data.digest);
      const delivery = data.digest.delivery || {};
      const summary = Object.entries(delivery).map(([k, v]) => `${k}: ${v}`).join(' · ');
      toast(`Digest generated · ${summary}`);
    } else {
      toast(`Digest failed: ${data.detail || res.statusText}`);
    }
  } catch (e) {
    toast(`Digest failed: ${e.message}`);
  } finally {
    btn.disabled = false;
    btn.textContent = orig;
  }
}

async function runWeeklyDigestNow() {
  const btn = document.getElementById('run-weekly-digest');
  const status = document.getElementById('weekly-digest-status');
  if (!btn || btn.disabled) return;
  btn.disabled = true;
  const orig = btn.textContent;
  btn.textContent = 'Sending…';
  if (status) status.textContent = '';
  try {
    const res = await fetch('/piscope/api/digest/weekly/run', { method: 'POST' });
    const data = await res.json();
    if (res.ok && data.digest) {
      const delivery = data.digest.delivery || {};
      const summary = Object.entries(delivery).map(([k, v]) => `${k}: ${v}`).join(' · ') || 'built';
      if (status) status.textContent = `Sent — ${summary}. Check webhooks subscribed to weekly_digest.`;
      toast('Weekly summary sent.');
    } else {
      if (status) status.textContent = `Failed: ${data.detail || res.statusText}`;
      toast('Weekly summary failed.');
    }
  } catch (e) {
    if (status) status.textContent = `Failed: ${e.message}`;
    toast('Weekly summary failed.');
  } finally {
    btn.disabled = false;
    btn.textContent = orig;
  }
}

/* ---------- Records panel ------------------------------------------------- */
async function renderRecords() {
  const tbody = document.getElementById('records-rows');
  if (!tbody) return;
  let rows = [];
  try { const data = await fetch(API.records).then((r) => r.json()); rows = data.records || []; } catch (e) {}
  tbody.innerHTML = '';
  for (const r of rows) {
    const tr = document.createElement('tr');
    if (r.value == null) {
      tr.innerHTML = `<td>${escapeHtml(r.label)}</td><td class="hint">—</td><td class="hint">—</td><td class="hint">—</td>`;
    } else {
      const ac = escapeHtml(r.callsign || r.registration || r.hex || '—');
      const type = r.type_code ? ` · ${escapeHtml(r.type_code)}` : '';
      const valueText = r.category === 'lowest_alt' || r.category === 'highest'
        ? `${(r.value).toLocaleString()} ft`
        : r.category === 'fastest'
          ? `${Math.round(r.value)} kts`
          : `${(r.value).toFixed(1)} nm`;
      tr.innerHTML = `
        <td>${escapeHtml(r.label)}</td>
        <td><strong>${valueText}</strong></td>
        <td>${ac}${type}</td>
        <td>${new Date(r.recorded_at * 1000).toLocaleString()}</td>
      `;
    }
    tbody.appendChild(tr);
  }
}

/* ---------- Bookmarks ----------------------------------------------------- */
async function refreshBookmarkCache() {
  try {
    const data = await fetch(API.bookmarks).then((r) => r.json());
    bookmarkedHexes = new Set((data.bookmarks || []).map((b) => b.hex));
  } catch (e) { bookmarkedHexes = new Set(); }
  updateBookmarkStar();
}

async function renderBookmarksPanel() {
  const list = document.getElementById('bookmarks-list');
  if (!list) return;
  let items = [];
  try { const data = await fetch(API.bookmarks).then((r) => r.json()); items = data.bookmarks || []; } catch (e) {}
  list.innerHTML = '';
  if (!items.length) {
    const li = document.createElement('li');
    li.innerHTML = '<span class="hint">No bookmarks yet. Use Bookmark in the detail panel to add one.</span>';
    list.appendChild(li);
    return;
  }
  for (const b of items) {
    const li = document.createElement('li');
    const label = b.label || b.callsign || b.registration || b.hex.toUpperCase();
    const meta = [b.type_code, b.registration, b.hex.toUpperCase()].filter(Boolean).join(' · ');
    li.innerHTML = `
      <span><div class="vname">${escapeHtml(label)}</div><div class="vmeta">${escapeHtml(meta)}</div></span>
      <button class="secondary find" type="button">Find</button>
      <button class="secondary danger del" type="button">Remove</button>
    `;
    li.querySelector('.find').onclick = () => {
      // Try to find a live aircraft with this hex.
      const ac = state.aircraft.get(b.hex);
      if (ac && ac.lat != null) {
        selectAircraft(b.hex, { pan: true });
        document.getElementById('stats-modal').hidden = true;
      } else {
        toast(`${label} not currently in coverage`);
      }
    };
    li.querySelector('.del').onclick = async () => {
      await fetch(API.bookmark(b.hex), { method: 'DELETE' });
      bookmarkedHexes.delete(b.hex);
      renderBookmarksPanel();
      updateBookmarkStar();
    };
    list.appendChild(li);
  }
}

function updateBookmarkStar() {
  const btn = document.getElementById('bookmark-toggle');
  if (!btn || !state.selectedHex) return;
  const isBookmarked = bookmarkedHexes.has(state.selectedHex);
  btn.innerHTML = isBookmarked ? `${icon('star-fill')}<span>Bookmarked</span>` : `${icon('star')}<span>Bookmark</span>`;
  btn.classList.toggle('active', isBookmarked);
  btn.setAttribute('aria-pressed', isBookmarked ? 'true' : 'false');
}

async function toggleBookmarkSelected() {
  if (!state.selectedHex) return;
  const ac = state.aircraft.get(state.selectedHex);
  if (bookmarkedHexes.has(state.selectedHex)) {
    await fetch(API.bookmark(state.selectedHex), { method: 'DELETE' });
    bookmarkedHexes.delete(state.selectedHex);
    toast('Bookmark removed');
  } else {
    await fetch(API.bookmark(state.selectedHex), {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        label: ac?.display_name || '',
        callsign: ac?.callsign || null,
        registration: ac?.registration || null,
        type_code: ac?.type_code || null,
      }),
    });
    bookmarkedHexes.add(state.selectedHex);
    toast('Bookmark added');
  }
  updateBookmarkStar();
}

/* ---------- DB import ----------------------------------------------------- */
async function handleDbImport(e) {
  const f = e.target.files?.[0];
  if (!f) return;
  const status = document.getElementById('import-status');
  status.textContent = 'Uploading…'; status.className = 'hint';
  const fd = new FormData(); fd.append('file', f);
  try {
    // X-PiScope-Import marks this as a same-origin request; the server rejects
    // imports without it so a cross-origin form can't restore over the DB.
    const res = await fetch(API.importDb, { method: 'POST', headers: { 'X-PiScope-Import': '1' }, body: fd });
    const data = await res.json();
    if (!res.ok) { status.textContent = `Failed: ${data.detail || res.statusText}`; status.className = 'hint err'; return; }
    // The server resets settings rows the backup carried invalid values for; give the
    // user time to read which ones before the reload.
    const reset = Array.isArray(data.settings_reset) ? data.settings_reset : [];
    status.textContent = reset.length
      ? `Restored, but these settings were invalid and reset to defaults: ${reset.join(', ')}. Reloading…`
      : 'Restored! Reloading…';
    status.className = 'hint ok';
    setTimeout(() => location.reload(), reset.length ? 5000 : 800);
  } catch (err) {
    status.textContent = `Error: ${err.message}`; status.className = 'hint err';
  } finally { e.target.value = ''; }
}

/* ---------- Toast --------------------------------------------------------- */
let toastTimer = null;
function toast(message) {
  let el = document.getElementById('toast');
  if (!el) { el = document.createElement('div'); el.id = 'toast'; el.className = 'toast'; document.body.appendChild(el); }
  el.textContent = message;
  el.classList.add('visible');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('visible'), 2200);
}

// Copy text and confirm with a toast. navigator.clipboard only exists in a secure
// context, and PiScope is usually served over plain HTTP on the LAN — fall back to the
// selection-based copy there instead of silently doing nothing.
async function copyText(text, okMessage) {
  let ok = false;
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text);
      ok = true;
    }
  } catch (e) { /* fall through to the legacy path */ }
  if (!ok) {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.cssText = 'position:fixed;top:0;left:0;opacity:0';
    document.body.appendChild(ta);
    ta.select();
    try { ok = document.execCommand('copy'); } catch (e) { ok = false; }
    ta.remove();
  }
  toast(ok ? (okMessage || 'Copied') : 'Could not copy to the clipboard');
  return ok;
}

// "Copy link" in the detail panel: the address bar already mirrors view + selection.
function copyShareLink() {
  clearTimeout(_urlStateWriteTimer);
  writeUrlState();                    // flush any pending debounce so select= is current
  return copyText(location.href, 'Link copied — opens this view and aircraft');
}

/* ---------- Popovers -------------------------------------------------------- */
// One popover open at a time (layers, themes, the phone overflow menu). Light-dismiss
// on outside press, Escape (see handleKeyboard) and window resize.
let _popover = null;   // { el, anchor }
function positionPopover(el, anchor, placement) {
  const a = anchor.getBoundingClientRect();
  const w = el.offsetWidth;
  const h = el.offsetHeight;
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const m = 8;
  let left;
  let top;
  if (placement === 'right') { left = a.right + 10; top = a.top - 4; }   // beside the map rail
  else { left = a.right - w; top = a.bottom + 10; }                       // below, right edges aligned
  left = Math.max(m, Math.min(left, vw - m - w));
  top = Math.max(m, Math.min(top, vh - m - h));
  el.style.left = `${Math.round(left)}px`;
  el.style.top = `${Math.round(top)}px`;
}
function openPopover(id, anchor, placement) {
  closePopover();
  const el = document.getElementById(id);
  if (!el || !anchor) return;
  hideContextMenu();
  el.hidden = false;
  positionPopover(el, anchor, placement);
  anchor.setAttribute('aria-expanded', 'true');
  _popover = { el, anchor };
  // Deferred so the press that opened it doesn't count as an outside press.
  setTimeout(() => { if (_popover) document.addEventListener('pointerdown', _popoverOutside, true); }, 0);
}
function closePopover() {
  if (!_popover) return;
  _popover.el.hidden = true;
  _popover.anchor.setAttribute('aria-expanded', 'false');
  document.removeEventListener('pointerdown', _popoverOutside, true);
  _popover = null;
}
function togglePopover(id, anchor, placement) {
  if (_popover && _popover.el.id === id) closePopover();
  else openPopover(id, anchor, placement);
}
function _popoverOutside(e) {
  if (!_popover) return;
  if (_popover.el.contains(e.target) || _popover.anchor.contains(e.target)) return;
  closePopover();
}
// A top-bar button that is folded into the phone overflow menu has no box to anchor
// to; hang its popover off the overflow button instead.
function popoverAnchor(id) {
  const el = document.getElementById(id);
  return el && el.offsetParent !== null ? el : document.getElementById('open-more');
}

/* ---------- Aircraft list: collapse / drawer / filters ----------------------- */
// <html data-sidebar>: "collapsed" hides the list on desktop (remembered per browser);
// "open" shows it as a drawer on tablet/phone, where it is closed by default.
function syncSidebarToggle() {
  const state_ = document.documentElement.dataset.sidebar;
  const visible = isDrawerLayout() ? state_ === 'open' : state_ !== 'collapsed';
  const btn = document.getElementById('toggle-sidebar');
  if (btn) {
    btn.setAttribute('aria-pressed', visible ? 'true' : 'false');
    btn.dataset.tip = visible ? 'Hide aircraft list · [' : 'Show aircraft list · [';
  }
  const scrim = document.getElementById('scrim');
  if (scrim) scrim.hidden = !(isDrawerLayout() && state_ === 'open');
}
function toggleSidebar() {
  const root = document.documentElement;
  if (isDrawerLayout()) {
    if (root.dataset.sidebar === 'open') delete root.dataset.sidebar;
    else root.dataset.sidebar = 'open';
  } else {
    const collapse = root.dataset.sidebar !== 'collapsed';
    if (collapse) root.dataset.sidebar = 'collapsed'; else delete root.dataset.sidebar;
    try { localStorage.setItem('piscope_sidebar', collapse ? 'collapsed' : 'open'); } catch (e) { /* storage blocked */ }
  }
  syncSidebarToggle();
}
function closeSidebarDrawer() {
  const root = document.documentElement;
  if (root.dataset.sidebar !== 'open') return;
  delete root.dataset.sidebar;
  syncSidebarToggle();
}
// Re-derive the attribute when the layout crosses the drawer breakpoint (rotate, resize).
function applySidebarLayout() {
  const root = document.documentElement;
  let pref = null;
  try { pref = localStorage.getItem('piscope_sidebar'); } catch (e) { /* storage blocked */ }
  if (!isDrawerLayout() && pref === 'collapsed') root.dataset.sidebar = 'collapsed';
  else delete root.dataset.sidebar;
  syncSidebarToggle();
}

function setFiltersOpen(open) {
  const panel = document.getElementById('filter-panel');
  const btn = document.getElementById('toggle-filters');
  if (!panel || !btn) return;
  panel.hidden = !open;
  btn.setAttribute('aria-expanded', open ? 'true' : 'false');
  btn.classList.toggle('active', open);
  try { localStorage.setItem('piscope_filters', open ? '1' : '0'); } catch (e) { /* storage blocked */ }
}
// Dot on the filter button while the tucked-away sliders are narrowing the list.
function updateFiltersBadge() {
  const f = state.filters;
  const narrowed = f.altMin > 0 || f.altMax < 60000 || f.distMax < 500 || !f.showGround;
  const badge = document.getElementById('filters-badge');
  if (badge) badge.hidden = !narrowed;
}
function syncCategoryChips() {
  for (const chip of document.querySelectorAll('#category-chips .chip-btn')) {
    const on = chip.dataset.category === state.filters.category;
    chip.classList.toggle('active', on);
    chip.setAttribute('aria-pressed', on ? 'true' : 'false');
  }
}
function resetFilters() {
  const set = (id, value, evt) => {
    const el = document.getElementById(id);
    if (!el) return;
    if (el.type === 'checkbox') el.checked = value; else el.value = value;
    el.dispatchEvent(new Event(evt, { bubbles: true }));
  };
  set('filter-search', '', 'input');
  set('filter-category', 'all', 'change');
  set('alt-min', '0', 'input');
  set('alt-max', '60000', 'input');
  set('dist-max', '500', 'input');
  set('show-ground', true, 'change');
}

/* ---------- Context menu -------------------------------------------------- */
let contextMenuEl = null;
function showContextMenu(x, y, items) {
  hideContextMenu();
  const m = document.createElement('div');
  m.className = 'context-menu';
  m.style.left = `${x}px`; m.style.top = `${y}px`;
  for (const item of items) {
    const b = document.createElement('button');
    b.textContent = item.label;
    b.onclick = () => { hideContextMenu(); item.run(); };
    m.appendChild(b);
  }
  document.body.appendChild(m);
  contextMenuEl = m;
  setTimeout(() => document.addEventListener('click', hideContextMenu, { once: true }), 0);
}
function hideContextMenu() { if (contextMenuEl) { contextMenuEl.remove(); contextMenuEl = null; } }

/* ---------- Keyboard shortcuts -------------------------------------------- */
function handleKeyboard(e) {
  const tag = (e.target?.tagName || '').toLowerCase();
  if (tag === 'input' || tag === 'textarea' || tag === 'select') return;
  // Ignore browser/OS chords (Ctrl+R reload, Ctrl+F find, Cmd+S save, …) — the
  // single-key shortcuts below must not hijack them. Shift is allowed (it's how
  // '?' is typed); Ctrl/Meta/Alt are not.
  if (e.ctrlKey || e.metaKey || e.altKey) return;
  if (e.key === '/') { e.preventDefault(); document.getElementById('filter-search')?.focus(); return; }
  if (e.key === '?') { e.preventDefault(); showKeyboardHelp(); return; }
  if (e.key === 'f' || e.key === 'F') { toggleFollow(); return; }
  if (e.key === 'r' || e.key === 'R') { recenterOnReceiver(); return; }
  if (e.key === 'z' || e.key === 'Z') { fitToData(); return; }
  if (e.key === 'a' || e.key === 'A') { toggleAudio(); return; }
  if (e.key === 'e' || e.key === 'E') { openEvents(); return; }
  if (e.key === 's' || e.key === 'S') { openStats(); return; }
  if (e.key === 'v' || e.key === 'V') { openViews(); return; }
  if (e.key === 'p' || e.key === 'P') { toggleReplay(); return; }
  if (e.key === 'w' || e.key === 'W') { toggleWeatherOverlay(); return; }
  if (e.key === 'n' || e.key === 'N') { toggleDayNight(); return; }
  if (e.key === 'l' || e.key === 'L') { togglePopover('layers-popover', document.getElementById('open-layers'), 'right'); return; }
  if (e.key === '[') { toggleSidebar(); return; }
  // Sidebar navigation: ↑/↓ cycle through visible aircraft rows; Enter pans to the
  // current selection. The arrow keys deliberately don't pan (selectAircraft({pan:false}))
  // so the user can scrub the list quickly without yanking the map around.
  if (e.key === 'ArrowDown') { e.preventDefault(); moveSidebarFocus(1); return; }
  if (e.key === 'ArrowUp')   { e.preventDefault(); moveSidebarFocus(-1); return; }
  if (e.key === 'Enter') {
    if (state.selectedHex && map) {
      const ac = state.aircraft.get(state.selectedHex);
      if (ac && ac.lat != null) panToVisible([ac.lat, ac.lon], { animate: true });
    }
    return;
  }
  if (e.key === 'Escape') {
    // Escape dismisses the topmost layer: an open popover first, then the phone list
    // drawer. Past those, if a modal or the context menu is open it closes that and
    // leaves the aircraft selection intact; otherwise it closes the detail panel.
    if (_popover) { closePopover(); return; }
    if (isDrawerLayout() && document.documentElement.dataset.sidebar === 'open') { closeSidebarDrawer(); return; }
    const modalWasOpen = !!document.querySelector('.modal:not([hidden])');
    const menuWasOpen = !!contextMenuEl;
    hideContextMenu(); closeSettings(); closeEvents(); closeStats(); closeViews(); closeKeyboardHelp(); closeOperatorProfile();
    if (!modalWasOpen && !menuWasOpen && state.selectedHex) deselectAircraft();
  }
}

// Move the sidebar selection by `delta` rows (1 = down, -1 = up). Reads order directly
// from the live DOM rather than re-sorting the aircraft list — guarantees the cursor
// matches what the user sees, regardless of which sort/filter combo is active.
function moveSidebarFocus(delta) {
  const rows = [...document.querySelectorAll('#aircraft-list .aircraft-row')];
  if (!rows.length) return;
  const currentIdx = rows.findIndex((r) => r.dataset.hex === state.selectedHex);
  let nextIdx;
  if (currentIdx === -1) {
    nextIdx = delta > 0 ? 0 : rows.length - 1;
  } else {
    nextIdx = (currentIdx + delta + rows.length) % rows.length;
  }
  const target = rows[nextIdx];
  selectAircraft(target.dataset.hex, { pan: false });
  target.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
}
function showKeyboardHelp() {
  closePopover();
  let m = document.getElementById('kb-help-modal');
  if (m) { m.hidden = false; return; }
  const rows = [
    ['Focus search', ['/']],
    ['Cycle aircraft list', ['↑', '↓']],
    ['Pan map to selected aircraft', ['Enter']],
    ['Toggle follow mode', ['F']],
    ['Recenter on receiver', ['R']],
    ['Zoom to fit data', ['Z']],
    ['Show / hide aircraft list', ['[']],
    ['Map layers', ['L']],
    ['Weather overlay', ['W']],
    ['Day/night terminator', ['N']],
    ['Toggle audio alerts', ['A']],
    ['Open event log', ['E']],
    ['Open stats', ['S']],
    ['Saved views', ['V']],
    ['Replay (playback)', ['P']],
    ['This help', ['?']],
    ['Close panel / dialog', ['Esc']],
  ];
  m = document.createElement('div');
  m.id = 'kb-help-modal'; m.className = 'modal';
  m.innerHTML = `
    <div class="modal-shade" data-close-help></div>
    <div class="modal-panel modal-narrow" role="dialog" aria-modal="true" aria-label="Keyboard shortcuts">
      <header class="modal-header"><h2>${icon('keyboard')}Keyboard shortcuts</h2><button class="icon-button" type="button" aria-label="Close" data-close-help>${icon('x')}</button></header>
      <div class="tab-body">
        <div class="help-grid">
          ${rows.map(([label, keys]) => `<div><span>${label}</span><span>${keys.map((k) => `<kbd>${k}</kbd>`).join('')}</span></div>`).join('')}
        </div>
      </div>
    </div>
  `;
  document.body.appendChild(m);
  for (const el of m.querySelectorAll('[data-close-help]')) el.onclick = closeKeyboardHelp;
}
function closeKeyboardHelp() { const m = document.getElementById('kb-help-modal'); if (m) m.hidden = true; }

// ---------- Audio + follow toggles ----------------------------------------
async function toggleAudio() {
  state.audioEnabled = !state.audioEnabled;
  state.settings.audio_alerts_enabled = state.audioEnabled;
  syncToggleButtons();
  if (state.audioEnabled) chime({ pitch: 660, duration: 0.12 });   // confirmation blip
  fetch(API.settings, { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ audio_alerts_enabled: state.audioEnabled }) }).catch(() => {});
}

async function toggleFollow() {
  state.follow = !state.follow;
  state.settings.follow_selected = state.follow;
  syncToggleButtons();
  // If turning on with a selection, immediately re-centre.
  if (state.follow && state.selectedHex) {
    const ac = state.aircraft.get(state.selectedHex);
    if (ac && ac.lat != null) panToVisible([ac.lat, ac.lon], { animate: true });
  }
  fetch(API.settings, { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ follow_selected: state.follow }) }).catch(() => {});
}

// ---------- Events panel --------------------------------------------------
let eventsCurrentTab = 'all';

async function openEvents() {
  closePopover();
  state.eventsUnread = 0; updateEventsBadge();
  document.getElementById('events-modal').hidden = false;
  await loadEvents(eventsCurrentTab);
}
function closeEvents() { document.getElementById('events-modal').hidden = true; }

async function switchEventsTab(name) {
  eventsCurrentTab = name;
  for (const t of document.querySelectorAll('.tab[data-events-tab]')) {
    t.classList.toggle('active', t.dataset.eventsTab === name);
  }
  await loadEvents(name);
}

async function loadEvents(tab) {
  const kind = tab === 'all' ? '' : tab;
  let events = [];
  try {
    const res = await fetch(API.events(kind, 200));
    const data = await res.json();
    events = data.events || [];
  } catch (e) {}
  const list = document.getElementById('events-list');
  const empty = document.getElementById('events-empty');
  list.innerHTML = '';
  if (!events.length) { empty.hidden = false; return; }
  empty.hidden = true;
  for (const ev of events) {
    const li = document.createElement('li');
    const t = new Date(ev.ts * 1000).toLocaleTimeString();
    const d = new Date(ev.ts * 1000).toLocaleDateString();
    li.innerHTML = `
      <span class="ev-time">${escapeHtml(d)}<br>${escapeHtml(t)}</span>
      <span class="ev-kind ${escapeHtml(ev.kind)}">${escapeHtml(ev.kind)}</span>
      <span class="ev-info">
        <span class="callsign">${escapeHtml(ev.callsign || ev.registration || ev.hex || '—')}</span>
        <span class="meta">${escapeHtml(ev.registration || ev.hex || '')}${ev.payload?.altitude ? ` · ${escapeHtml(ev.payload.altitude)} ft` : ''}${ev.payload?.squawk ? ` · sq ${escapeHtml(ev.payload.squawk)}` : ''}</span>
      </span>
      <span class="ev-distance">${ev.distance_nm != null ? ev.distance_nm.toFixed(0) + ' nm' : '—'}</span>
    `;
    // An event whose aircraft is still in the feed is a shortcut to it.
    if (ev.hex && state.aircraft.has(ev.hex)) {
      li.classList.add('live');
      li.title = 'Show on map';
      li.addEventListener('click', () => { closeEvents(); selectAircraft(ev.hex, { pan: true }); });
    }
    list.appendChild(li);
  }
}

// ---------- Stats / health -------------------------------------------------
async function openStats() {
  closePopover();
  document.getElementById('stats-modal').hidden = false;
  await refreshStatsPanel();
}
function closeStats() { document.getElementById('stats-modal').hidden = true; }

async function refreshStatsPanel() {
  const [healthRes, statsRes] = await Promise.all([
    fetch(API.health).then((r) => r.json()).catch(() => null),
    fetch(API.stats).then((r) => r.json()).catch(() => null),
  ]);
  // Health
  const hg = document.getElementById('health-grid');
  if (healthRes && hg) {
    const fmtSec = (s) => {
      if (s == null) return '—';
      const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = Math.floor(s % 60);
      return `${h}h ${m}m ${sec}s`;
    };
    const num = (v) => (v == null ? '—' : escapeHtml(typeof v === 'number' ? v.toLocaleString() : v));
    const tiles = [
      ['Uptime', escapeHtml(fmtSec(healthRes.uptime_seconds))],
      ['Connection state', escapeHtml(CONNECTION_LABELS[healthRes.connection_state] || healthRes.connection_state || '—')],
      ['Aircraft tracked', num(healthRes.aircraft_count)],
      ['Polls', num(healthRes.polls)],
      ['Polls / minute', num(healthRes.polls_per_min)],
      ['Last poll duration', `${num(healthRes.last_poll_duration_ms)}<small>ms</small>`],
      ['Errors', num(healthRes.errors)],
      ['WS subscribers', num(healthRes.subscriber_count)],
      ['Trails kept', num(healthRes.trails_count)],
      ['Today — unique', num(healthRes.daily?.unique_aircraft)],
      ['Today — max range', `${num(healthRes.daily?.max_range_nm)}<small>nm</small>`],
      ['Today — emergencies', num(healthRes.daily?.emergencies)],
      ['Today — military', num(healthRes.daily?.military_seen)],
      ['Receiver', healthRes.receiver ? `${healthRes.receiver.lat.toFixed(3)}, ${healthRes.receiver.lon.toFixed(3)}` : '—'],
    ];
    hg.innerHTML = tiles.map(([k, v]) => `<div class="tile"><span class="tile-label">${escapeHtml(k)}</span><span class="tile-value">${v}</span></div>`).join('');
    const feedsEl = document.getElementById('health-feeds');
    if (feedsEl) {
      const feedRows = Object.entries(healthRes.feeds || {}).map(([n, f]) => `
        <div class="feed-row">
          <span class="status-dot${f.ok ? '' : ' fail'}"></span>
          <span class="feed-name">${escapeHtml(n)}</span>
          <span class="hint">${f.ok ? 'OK' : 'FAIL'}</span>
          <span class="feed-meta">${num(f.rows)} rows · ${num(f.duration_ms)} ms</span>
        </div>`).join('');
      feedsEl.innerHTML = feedRows ? `<h4>Feeds</h4>${feedRows}` : '';
    }
  }
  // Daily history
  const tbody = document.getElementById('stats-rows');
  if (statsRes && tbody) {
    tbody.innerHTML = '';
    for (const d of (statsRes.days || [])) {
      const tr = document.createElement('tr');
      tr.innerHTML = `
        <td>${escapeHtml(d.date)}</td>
        <td>${(d.total_polls ?? 0).toLocaleString()}</td>
        <td>${(d.unique_aircraft ?? 0).toLocaleString()}</td>
        <td>${(d.max_range_nm ?? 0).toFixed(0)}</td>
        <td>${d.emergencies ?? 0}</td>
        <td>${d.military_seen ?? 0}</td>
      `;
      tbody.appendChild(tr);
    }
  }
}

// ---------- Replay --------------------------------------------------------
async function toggleReplay() {
  if (state.replayActive) { exitReplay(); return; }
  // Enter replay mode: pull the timeline, show the bar.
  try {
    const data = await fetch(API.replayTimeline).then((r) => r.json());
    state.replayTimestamps = data.timestamps || [];
  } catch (e) { state.replayTimestamps = []; }
  if (!state.replayTimestamps.length) {
    toast('Replay buffer is empty — give it a minute or two to collect snapshots.');
    return;
  }
  state.replayActive = true;
  document.getElementById('replay-bar').hidden = false;
  const slider = document.getElementById('replay-slider');
  slider.min = '0';
  slider.max = String(state.replayTimestamps.length - 1);
  slider.value = String(state.replayTimestamps.length - 1);
  syncToggleButtons();
  await onReplayScrub();
}

async function onReplayScrub() {
  if (!state.replayActive) return;
  const idx = parseInt(document.getElementById('replay-slider').value, 10) || 0;
  const ts = state.replayTimestamps[idx];
  if (ts == null) return;
  try {
    const snap = await fetch(API.replayAt(ts)).then((r) => r.json());
    // Render snapshot without modifying state.replayLiveSnapshot.
    renderReplayFrame(snap);
    document.getElementById('replay-clock').textContent = new Date(ts * 1000).toLocaleString();
  } catch (e) {
    document.getElementById('replay-clock').textContent = 'Snapshot missing';
  }
}

function renderReplayFrame(data) {
  state.aircraft.clear();
  for (const ac of data.aircraft || []) state.aircraft.set(ac.hex, ac);
  state.trails.clear();  // replay snapshots strip trails to save space
  updateConnectionPill();
  updateAircraftCount();
  renderSidebar();
  refreshMapMarkers();
  refreshTrails();
  refreshRangeRings();
  refreshReceiverMarker();
  updateDetailLiveSection();
}

function exitReplay() {
  state.replayActive = false;
  document.getElementById('replay-bar').hidden = true;
  syncToggleButtons();
  updateConnectionPill();
  if (state.replayLiveSnapshot) applyAircraftUpdate(state.replayLiveSnapshot);
}

function bindUI() {
  buildThemeGalleries();
  document.getElementById('open-settings').addEventListener('click', openSettings);
  // --- shell: list toggle, map rail, popovers, detail close ---
  document.getElementById('toggle-sidebar').addEventListener('click', toggleSidebar);
  document.getElementById('scrim').addEventListener('click', closeSidebarDrawer);
  document.getElementById('zoom-in').addEventListener('click', () => map && map.zoomIn());
  document.getElementById('zoom-out').addEventListener('click', () => map && map.zoomOut());
  document.getElementById('detail-close').addEventListener('click', deselectAircraft);
  document.getElementById('open-help').addEventListener('click', showKeyboardHelp);
  document.getElementById('open-layers').addEventListener('click', (e) => togglePopover('layers-popover', e.currentTarget, 'right'));
  document.getElementById('open-themes').addEventListener('click', () => togglePopover('themes-popover', popoverAnchor('open-themes')));
  document.getElementById('open-more').addEventListener('click', (e) => togglePopover('more-menu', e.currentTarget));
  for (const item of document.querySelectorAll('#more-menu [data-proxy]')) {
    item.addEventListener('click', () => {
      closePopover();
      document.getElementById(item.dataset.proxy)?.click();
    });
  }
  document.getElementById('toggle-rings').addEventListener('click', toggleRangeRings);
  for (const b of document.querySelectorAll('#label-mode [data-label-mode]')) {
    b.addEventListener('click', () => setLabelMode(b.dataset.labelMode));
  }
  document.getElementById('pref-glass')?.addEventListener('change', (e) => setGlassPreference(e.target.checked));
  window.addEventListener('resize', closePopover);
  window.matchMedia('(max-width: 860px)').addEventListener('change', applySidebarLayout);
  applySidebarLayout();
  // --- list filters ---
  document.getElementById('toggle-filters').addEventListener('click', () => setFiltersOpen(document.getElementById('filter-panel').hidden));
  document.getElementById('reset-filters').addEventListener('click', resetFilters);
  document.getElementById('list-empty-reset').addEventListener('click', resetFilters);
  for (const chip of document.querySelectorAll('#category-chips .chip-btn')) {
    chip.addEventListener('click', () => {
      const sel = document.getElementById('filter-category');
      sel.value = chip.dataset.category;
      sel.dispatchEvent(new Event('change', { bubbles: true }));
    });
  }
  try { if (localStorage.getItem('piscope_filters') === '1') setFiltersOpen(true); } catch (e) { /* storage blocked */ }
  document.getElementById('fit-data').addEventListener('click', fitToData);
  document.getElementById('recenter').addEventListener('click', recenterOnReceiver);
  document.getElementById('toggle-aero').addEventListener('click', toggleAeroOverlay);
  document.getElementById('toggle-airports')?.addEventListener('click', toggleAirportOverlay);
  document.getElementById('save-openaip-key').addEventListener('click', saveOpenaipKey);
  document.getElementById('pick-on-map')?.addEventListener('click', enterPickMode);
  document.getElementById('toggle-audio').addEventListener('click', toggleAudio);
  document.getElementById('toggle-follow').addEventListener('click', toggleFollow);
  document.getElementById('toggle-weather').addEventListener('click', toggleWeatherOverlay);
  document.getElementById('toggle-heatmap').addEventListener('click', toggleHeatmap);
  document.getElementById('toggle-day-night').addEventListener('click', toggleDayNight);
  document.getElementById('open-events').addEventListener('click', openEvents);
  document.getElementById('open-stats').addEventListener('click', openStats);
  document.getElementById('open-views').addEventListener('click', openViews);
  document.getElementById('save-view').addEventListener('click', saveCurrentView);
  document.getElementById('add-webhook').addEventListener('click', addWebhook);
  document.getElementById('toggle-replay').addEventListener('click', toggleReplay);
  document.getElementById('replay-live').addEventListener('click', exitReplay);
  document.getElementById('replay-slider').addEventListener('input', onReplayScrub);
  for (const el of document.querySelectorAll('[data-close-views]')) el.addEventListener('click', closeViews);
  for (const el of document.querySelectorAll('[data-close-operator]')) el.addEventListener('click', closeOperatorProfile);
  for (const t of document.querySelectorAll('.tab[data-stats-tab]')) t.addEventListener('click', () => switchStatsTab(t.dataset.statsTab));
  for (const b of document.querySelectorAll('#analytics-range .range-btn')) b.addEventListener('click', () => setAnalyticsRange(b.dataset.range));
  document.getElementById('today-refresh')?.addEventListener('click', runDigestNow);
  document.getElementById('run-weekly-digest')?.addEventListener('click', runWeeklyDigestNow);
  document.getElementById('test-ollama-btn')?.addEventListener('click', testOllamaConnection);
  document.getElementById('test-cloud-api-btn')?.addEventListener('click', testCloudApiConnection);
  document.getElementById('test-claude-cli-btn')?.addEventListener('click', testClaudeCliConnection);
  document.getElementById('setting-ai-provider')?.addEventListener('change', updateAIProviderPanel);
  document.getElementById('setting-cloud-api-vendor')?.addEventListener('change', updateCloudApiVendorFields);
  document.getElementById('import-db').addEventListener('change', handleDbImport);
  document.addEventListener('keydown', handleKeyboard);
  // Bookmark right-click on aircraft markers
  refreshBookmarkCache();
  for (const el of document.querySelectorAll('[data-close-events]')) el.addEventListener('click', closeEvents);
  for (const el of document.querySelectorAll('[data-close-stats]')) el.addEventListener('click', closeStats);
  for (const el of document.querySelectorAll('.tab[data-events-tab]')) {
    el.addEventListener('click', () => switchEventsTab(el.dataset.eventsTab));
  }
  for (const el of document.querySelectorAll('[data-close]')) el.addEventListener('click', closeSettings);
  document.getElementById('save-settings').addEventListener('click', saveSettings);
  document.getElementById('save-fa-key').addEventListener('click', saveFaKey);
  document.getElementById('test-conn').addEventListener('click', testConnection);
  document.getElementById('enable-notifications').addEventListener('click', async () => {
    const r = await Notification.requestPermission();
    document.getElementById('notif-status').textContent = `Permission: ${r}`;
  });

  // Theme picker (topbar). Both this and the Settings → Appearance dropdown drive the
  // same `applyTheme()`; they stay in sync via syncThemeSelects() so saving settings
  // never overwrites an in-session topbar change with a stale modal value.
  document.getElementById('theme-select').addEventListener('change', (e) => applyTheme(e.target.value, { persist: true }));
  // The Settings → Appearance dropdown gets its handler wired here (populateSettingsModal
  // clones the options on first open). Use a delegated listener so it works regardless
  // of when the modal is populated.
  document.body.addEventListener('change', (e) => {
    if (e.target?.id === 'setting-theme') applyTheme(e.target.value, { persist: true });
  });

  // Settings-modal tabs. Scoped to `[data-tab]`: the Stats and Events modals have
  // their own tab handlers, and the old unscoped `.tab` selector made THIS handler
  // fire for their buttons too — `dataset.tab` is undefined there, so the section
  // lookup returned null and threw on every Stats/Events tab click (and stripped
  // `.active` from the other modals' tabs as collateral). Null-guard kept as
  // defence-in-depth.
  document.querySelectorAll('.tab[data-tab]').forEach((tab) => {
    tab.addEventListener('click', () => {
      document.querySelectorAll('.tab[data-tab]').forEach((t) => t.classList.remove('active'));
      document.querySelectorAll('.tab-section').forEach((s) => s.classList.remove('active'));
      tab.classList.add('active');
      document.querySelector(`.tab-section[data-section="${tab.dataset.tab}"]`)?.classList.add('active');
    });
  });

  // Filters
  const search = document.getElementById('filter-search');
  search.addEventListener('input', () => { state.filters.text = search.value; renderSidebar(); });
  // The category chips write through this (hidden) select, so one handler covers both.
  document.getElementById('filter-category').addEventListener('change', (e) => { state.filters.category = e.target.value; syncCategoryChips(); renderSidebar(); });
  document.getElementById('filter-sort').addEventListener('change', (e) => { state.filters.sort = e.target.value; renderSidebar(); });
  document.getElementById('show-ground').addEventListener('change', (e) => { state.filters.showGround = e.target.checked; updateFiltersBadge(); renderSidebar(); });
  const altMin = document.getElementById('alt-min');
  const altMax = document.getElementById('alt-max');
  const distMax = document.getElementById('dist-max');
  const altMinVal = document.getElementById('alt-min-val');
  const altMaxVal = document.getElementById('alt-max-val');
  const distMaxVal = document.getElementById('dist-max-val');
  const altFill = document.getElementById('alt-fill');
  function syncSliders() {
    let lo = parseInt(altMin.value, 10);
    let hi = parseInt(altMax.value, 10);
    if (lo > hi) [lo, hi] = [hi, lo];
    state.filters.altMin = lo;
    state.filters.altMax = hi;
    state.filters.distMax = parseInt(distMax.value, 10);
    altMinVal.textContent = lo.toLocaleString();
    altMaxVal.textContent = hi >= 60000 ? '60k' : hi.toLocaleString();
    distMaxVal.textContent = state.filters.distMax >= 500 ? '∞' : state.filters.distMax;
    if (altFill) {
      const min = parseInt(altMin.min, 10);
      const max = parseInt(altMin.max, 10);
      const span = max - min;
      altFill.style.left = `${((lo - min) / span) * 100}%`;
      altFill.style.right = `${100 - ((hi - min) / span) * 100}%`;
    }
    updateFiltersBadge();
    renderSidebar();
  }
  [altMin, altMax, distMax].forEach((el) => el.addEventListener('input', syncSliders));
  syncSliders();
}

// ---------- bootstrap ----------

// Version toast: first load after a bump shows a single "✨ Updated" toast. We compare
// the server's reported version against the one we last shown to this browser in localStorage.
async function checkVersionBump() {
  try {
    const data = await fetch('/piscope/api/version').then((r) => r.json());
    if (data.version) setText('app-version', `PiScope Radar v${data.version}`);
    const seen = localStorage.getItem('piscope_seen_version') || '';
    if (data.version && data.version !== seen) {
      // Skip the toast on the very first install (no previous version stored).
      if (seen) {
        toast(`PiScope Radar updated to v${data.version}`);
      }
      localStorage.setItem('piscope_seen_version', data.version);
    }
  } catch (e) { /* non-fatal */ }
}

// Drag-and-drop handler — listens at the document level so you can drop the backup zip
// anywhere on the page, not just on a tiny target. Shows a full-screen overlay during drag.
function installDropHandler() {
  let depth = 0;
  let overlay = null;
  const showOverlay = () => {
    if (overlay) return;
    overlay = document.createElement('div');
    overlay.className = 'dropzone-overlay';
    overlay.innerHTML = '<span>Drop a piscope backup .zip to restore</span>';
    document.body.appendChild(overlay);
  };
  const hideOverlay = () => { if (overlay) { overlay.remove(); overlay = null; } };
  document.addEventListener('dragenter', (e) => {
    if (![...(e.dataTransfer?.types || [])].includes('Files')) return;
    e.preventDefault();
    depth++;
    showOverlay();
  });
  document.addEventListener('dragleave', (e) => {
    if (![...(e.dataTransfer?.types || [])].includes('Files')) return;
    depth = Math.max(0, depth - 1);
    if (depth === 0) hideOverlay();
  });
  document.addEventListener('dragover', (e) => {
    if (![...(e.dataTransfer?.types || [])].includes('Files')) return;
    e.preventDefault();
  });
  document.addEventListener('drop', async (e) => {
    if (![...(e.dataTransfer?.types || [])].includes('Files')) return;
    e.preventDefault();
    depth = 0;
    hideOverlay();
    const f = [...(e.dataTransfer?.files || [])][0];
    if (!f) return;
    if (!f.name.toLowerCase().endsWith('.zip')) { toast('Drop a piscope backup .zip file.'); return; }
    toast(`Restoring ${f.name}…`);
    const fd = new FormData(); fd.append('file', f);
    try {
      const res = await fetch(API.importDb, { method: 'POST', headers: { 'X-PiScope-Import': '1' }, body: fd });
      const data = await res.json();
      if (!res.ok) { toast(`Restore failed: ${data.detail || res.statusText}`); return; }
      const reset = Array.isArray(data.settings_reset) ? data.settings_reset : [];
      toast(reset.length ? `Restored; reset invalid settings: ${reset.join(', ')}` : 'Restored! Reloading…');
      setTimeout(() => location.reload(), reset.length ? 4000 : 800);
    } catch (err) { toast(`Restore failed: ${err.message}`); }
  });
}

// ---------- Shareable state in URL hash ----------
// Mirror the user-visible view into `location.hash` so a copied URL reproduces
// the same map centre/zoom/theme/selection on someone else's machine. We use the hash
// (not the query string) because hash changes don't trigger a server round-trip, and
// we use `history.replaceState` so map panning doesn't pollute the back/forward stack.

function readUrlState() {
  try {
    const hash = location.hash.replace(/^#/, '');
    if (!hash) return null;
    const params = new URLSearchParams(hash);
    const out = {};
    const c = params.get('center');
    if (c) {
      const [lat, lon] = c.split(',').map(Number);
      // Same validation as setReceiverLocation — silently ignore obviously bad coords.
      if (Number.isFinite(lat) && Number.isFinite(lon) &&
          lat >= -90 && lat <= 90 && lon >= -180 && lon <= 180) {
        out.center = { lat, lon };
      }
    }
    const z = parseInt(params.get('zoom') || '', 10);
    if (Number.isFinite(z) && z >= 2 && z <= 18) out.zoom = z;
    const t = params.get('theme');
    if (t) out.theme = t;
    const sel = params.get('select');
    if (sel) out.select = sel.toLowerCase();
    return out;
  } catch (e) { return null; }
}

// Apply URL state on first load — runs after setupMap so `map` is ready. Theme is applied
// before the map move so the basemap doesn't flash to the default first. Selection is
// stashed in `state._pendingSelect` and consumed by applyAircraftUpdate once that hex appears
// (since on first load the aircraft list is still empty).
function applyUrlState() {
  const u = readUrlState();
  if (!u) return;
  if (u.theme) {
    const sel = document.getElementById('theme-select');
    if (sel && [...sel.options].some((o) => o.value === u.theme)) {
      sel.value = u.theme;
      // Apply locally WITHOUT persisting: a shared link like `#theme=synthwave`
      // (or a hostile LAN page doing window.open) must not rewrite the Pi's
      // stored theme for every other client. Dispatching 'change' would hit the
      // persist:true handler; call applyTheme directly with persist:false.
      applyTheme(u.theme, { persist: false });
    }
  }
  if (u.center && map) {
    map.setView([u.center.lat, u.center.lon], u.zoom ?? map.getZoom());
    // If the URL told us where to look, skip the auto fit-to-data that would otherwise
    // snap the viewport away from the shared view on first WS message.
    state.didInitialFit = true;
  } else if (u.zoom && map) {
    map.setZoom(u.zoom);
  }
  if (u.select) state._pendingSelect = u.select;
}

// Coalesce frequent writes (a pan-and-zoom can fire dozens of moveend events) into one
// replaceState call so we don't spam the history API or the URL bar.
let _urlStateWriteTimer = null;
function scheduleUrlStateWrite() {
  clearTimeout(_urlStateWriteTimer);
  _urlStateWriteTimer = setTimeout(writeUrlState, 350);
}

function writeUrlState() {
  if (!map) return;
  const center = map.getCenter();
  const zoom = map.getZoom();
  const params = new URLSearchParams();
  params.set('center', `${center.lat.toFixed(4)},${center.lng.toFixed(4)}`);
  params.set('zoom', String(zoom));
  if (state.settings?.theme) params.set('theme', state.settings.theme);
  if (state.selectedHex) params.set('select', state.selectedHex);
  const newHash = `#${params.toString()}`;
  // Avoid no-op writes — replaceState still fires hashchange, and we don't want loops.
  if (location.hash !== newHash) {
    history.replaceState(null, '', `${location.pathname}${location.search}${newHash}`);
  }
}

// ===== Embed mode (iter 9.1) =================================================
// Spec: docs/embed.md (TODO) + CLAUDE.md.
// Bootstrap (in index.html <head>) has already:
//   - Parsed location.search into window.__embed
//   - Set <html data-embed="1" data-embed-interactive="…" data-theme="…">
//   - Applied prefers-color-scheme tracking when themeMode=auto
//   - Stamped external theme tokens onto <html>'s inline style
//
// This block handles the things that require the app to have booted: map
// handler tweaks, view (center/zoom/bbox) override, filter set-up, marker-click
// interception for `interactive=view`, the expand-link, and the refresh-rate
// debounce on WS frames.

function applyEmbedPreInit(cfg) {
  // Pre-init: things to set up BEFORE the map / WS exists.
  // 1. Reflect attribution + expand-link state as data-attrs so CSS picks them up.
  document.documentElement.setAttribute('data-embed-attribution', cfg.attribution ? '1' : '0');
  document.documentElement.setAttribute('data-embed-expand', cfg.expandLink ? '1' : '0');
}

function applyEmbedPostInit(cfg) {
  // Post-init: things that need the map + DOM ready.
  if (!map) return;

  // --- Theme override (defends against applyUrlState fragment-theme writing
  // over our embed theme). The head-inline script already set data-theme on
  // <html> from the embed param. Sync the theme-select dropdown without
  // firing its change handler, so persistence into localStorage doesn't
  // happen (an embed shouldn't pollute the host browser's stored theme). ---
  if (cfg.theme) {
    document.documentElement.setAttribute('data-theme', cfg.theme);
    const sel = document.getElementById('theme-select');
    if (sel && [...sel.options].some((o) => o.value === cfg.theme)) sel.value = cfg.theme;
    if (typeof applyTileLayerForTheme === 'function') applyTileLayerForTheme();
  }

  // --- View override ---
  // bbox wins over center+zoom (spec). Both are absolute — they override
  // anything applyUrlState pulled from the # fragment. Once set, suppress
  // the "first WS frame auto-fits to data" behaviour so the dashboard's
  // configured view stays put.
  let viewSet = false;
  if (cfg.bbox) {
    const parts = cfg.bbox.split(',').map(parseFloat);
    if (parts.length === 4 && parts.every(Number.isFinite)) {
      map.fitBounds([[parts[0], parts[1]], [parts[2], parts[3]]], { animate: false });
      viewSet = true;
    }
  } else if (cfg.center) {
    const [lat, lon] = cfg.center.split(',').map(parseFloat);
    if (Number.isFinite(lat) && Number.isFinite(lon)) {
      const z = Number.isFinite(cfg.zoom) ? cfg.zoom : map.getZoom();
      map.setView([lat, lon], z, { animate: false });
      viewSet = true;
    }
  } else if (Number.isFinite(cfg.zoom)) {
    map.setZoom(cfg.zoom, { animate: false });
    viewSet = true;
  }
  if (viewSet) state.didInitialFit = true;

  // --- Interaction mode ---
  if (cfg.interactive === 'locked') {
    // Disable every Leaflet handler so the view is truly fixed. CSS-hiding
    // controls isn't enough — scroll-zoom would still work without this.
    ['dragging', 'touchZoom', 'doubleClickZoom', 'scrollWheelZoom',
     'boxZoom', 'keyboard', 'tap'].forEach((h) => {
      if (map[h] && typeof map[h].disable === 'function') map[h].disable();
    });
    if (map.zoomControl) map.removeControl(map.zoomControl);
  }
  // `view` mode keeps pan/zoom but intercepts aircraft clicks (handled in
  // embedHandleAircraftClick, called from the marker click hook below).

  // --- Expand link ---
  if (cfg.expandLink) {
    const link = document.getElementById('embed-expand-link');
    if (link) link.hidden = false;
    updateEmbedExpandLink();
  }

  // --- WS refresh debounce ---
  // `realtime` is the existing behaviour (no extra coalescing). `normal` and
  // `slow` apply a setTimeout-coalesced render so high-traffic moments don't
  // peg the embedded view's CPU. State lives on window so applyAircraftUpdate
  // can consult it without an import dance.
  const debounceMs = cfg.refresh === 'slow' ? 5000 : cfg.refresh === 'normal' ? 1000 : 0;
  window.__embedRefreshMs = debounceMs;
}

// Coalesce WS-driven renders by the embed's refresh setting. Wraps the
// existing applyAircraftUpdate; the wrapper short-circuits if a coalesce
// window is already open. The actual render still runs at the end of the
// window so the user never sees stuck data.
let _embedRenderTimer = null;
let _embedRenderPending = null;
function embedScheduleAircraftUpdate(update, originalApply) {
  const ms = window.__embedRefreshMs || 0;
  if (ms <= 0) { originalApply(update); return; }
  _embedRenderPending = update;
  if (_embedRenderTimer) return;
  _embedRenderTimer = setTimeout(() => {
    _embedRenderTimer = null;
    const u = _embedRenderPending;
    _embedRenderPending = null;
    if (u) originalApply(u);
  }, ms);
}

// View-mode aircraft click: open the full /piscope on this aircraft in a new
// tab. Relative URL — never hardcode hostname, so this works for any deployment.
function embedHandleAircraftClick(hex, ac) {
  const cfg = window.__embed;
  if (!cfg || cfg.interactive === 'full') return false;   // let default selectAircraft run
  if (cfg.interactive === 'locked') return true;          // swallow click, no nav
  // view mode → open full app in new tab, centered on the aircraft.
  const lat = ac && ac.lat;
  const lon = ac && ac.lon;
  const frag = [];
  if (Number.isFinite(lat) && Number.isFinite(lon)) frag.push(`center=${lat.toFixed(4)},${lon.toFixed(4)}`);
  frag.push('zoom=14');
  if (hex) frag.push(`select=${encodeURIComponent(hex)}`);
  const url = `${window.location.origin}/piscope#${frag.join('&')}`;
  window.open(url, '_blank', 'noopener,noreferrer');
  return true;
}

// Keep the expand-link's href in sync with the current map view + selection so
// "open in PiScope" lands the user on what they were just looking at.
function updateEmbedExpandLink() {
  const link = document.getElementById('embed-expand-link');
  if (!link || !map) return;
  const c = map.getCenter();
  const z = map.getZoom();
  const frag = [`center=${c.lat.toFixed(4)},${c.lng.toFixed(4)}`, `zoom=${z}`];
  if (state && state.selectedHex) frag.push(`select=${encodeURIComponent(state.selectedHex)}`);
  link.href = `${window.location.origin}/piscope#${frag.join('&')}`;
}

async function init() {
  // Embed mode bootstrap (iter 9.1). The head-inline script in index.html has
  // already parsed URL params into `window.__embed` and set `data-embed` on
  // <html> so chrome was suppressed before first paint. Here we apply the
  // post-DOM bits: data-attributes that drive remaining CSS, the expand link,
  // map handler tweaks (done later in setupMap), filters/center/zoom/bbox
  // (done after setupMap completes).
  if (window.__embed) {
    applyEmbedPreInit(window.__embed);
  }

  bindUI();
  await loadSettings();
  setupMap();
  applySettingsToUI();   // re-apply after radar is created
  // Re-hydrate from URL before the first WS frame — theme + map view + selection.
  applyUrlState();
  // Embed-mode post-init: param-driven center/zoom/bbox/handlers/refresh.
  // Must run AFTER applyUrlState so the embed params decisively win over the
  // shareable-fragment state for embed scenarios (per iter-9.1 spec).
  if (window.__embed) {
    applyEmbedPostInit(window.__embed);
  }
  // Persist map view + selection into the URL as the user pans/zooms/selects.
  // Suppressed in embed mode so iframes don't keep rewriting their own URL —
  // the hosting dashboard owns the URL contract there.
  if (!window.__embed) {
    map.on('moveend', scheduleUrlStateWrite);
    map.on('zoomend', scheduleUrlStateWrite);
  } else {
    // Still keep the expand-link's href in sync with the live view so the user
    // can pop out into the full app and land on what they were looking at.
    map.on('moveend', updateEmbedExpandLink);
    map.on('zoomend', updateEmbedExpandLink);
  }
  const firstFrame = new Promise((resolve) => { _onFirstAircraftFrame = resolve; });
  const client = new PiScopeClient();
  client.connect();
  // The WS sends a full snapshot as soon as it connects, so only fall back to the
  // REST snapshot if no frame has arrived shortly (e.g. a proxy that doesn't pass the
  // WS upgrade). Fetching both unconditionally downloaded the same ~200 KB twice on
  // every load — a real cost on mobile (2026-11-08 Lighthouse review).
  const restFallback = setTimeout(async () => {
    if (!_onFirstAircraftFrame) return;   // WS already delivered
    try {
      const res = await fetch('/piscope/api/aircraft');
      if (res.ok) applyAircraftUpdate(await res.json());
    } catch (e) {}
  }, 1500);
  await Promise.race([firstFrame, new Promise((r) => setTimeout(r, 6000))]);
  clearTimeout(restFallback);
  // PWA — register the service worker. We use the `/piscope/sw.js` route (not the static
  // file) because that response sets `Service-Worker-Allowed: /piscope`, which is required
  // for the SW to control the whole /piscope tree from a file that lives inside /piscope/static.
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('/piscope/sw.js', { scope: '/piscope' }).catch(() => {});
  }
  renderPwaStatus();
  // Polish add-ons
  installDropHandler();
  checkVersionBump();
  bindWizard();
  // Wait a beat so the toast doesn't collide with a fresh-load version-bump toast.
  setTimeout(maybeShowOnboarding, 400);
  // Stable automation hook: init() has finished wiring everything (E2E boot gate).
  window.__piscopeReady = true;
}

// Service workers only exist in a secure context (HTTPS, or http://localhost). On the
// usual http://<pi-ip>/piscope the browser hides navigator.serviceWorker entirely, so
// registration above is skipped and there is no offline shell — say so in Settings
// rather than letting the README's PWA promise fail silently.
function renderPwaStatus() {
  const el = document.getElementById('pwa-status');
  if (!el) return;
  if ('serviceWorker' in navigator) {
    el.textContent = 'Offline app shell is active in this browser. Use your browser\'s ' +
      '"Install" or "Add to Home Screen" to install PiScope as an app.';
    el.className = 'hint ok';
  } else {
    el.textContent = 'This page is served over plain HTTP, so the browser disables service ' +
      'workers: "Add to Home Screen" still makes a shortcut, but there is no offline app shell. ' +
      'For the full PWA, serve PiScope over HTTPS (with authentication in front of it) or open ' +
      'it as http://localhost on the Pi itself.';
    el.className = 'hint';
  }
}

document.addEventListener('DOMContentLoaded', init);
