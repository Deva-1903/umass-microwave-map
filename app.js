(() => {
  'use strict';

  const CFG = window.MW_CONFIG || {};
  const BUILDINGS = window.MW_BUILDINGS || [];
  const SEEDS = window.MW_SEEDS || [];

  const CAMPUS_CENTER = { lat: 42.3899, lng: -72.5272 };
  // New pins must land inside this box. supabase/schema.sql enforces the same one.
  const CAMPUS = { minLat: 42.375, maxLat: 42.405, minLng: -72.545, maxLng: -72.505 };
  const STALE_DAYS = 180;       // a confirmation older than this asks for a re-check
  const WALK_M_PER_MIN = 80;    // about 3 mph
  const DETOUR = 1.3;           // paths are never a straight line
  const DUPLICATE_RADIUS_M = 45;

  const STATUSES = ['unverified', 'confirmed', 'broken', 'not_found', 'removed'];

  // The five things a visitor can report about a microwave.
  const REPORTS = [
    { kind: 'confirmed', label: 'Confirmed', desc: 'I found and used this microwave.' },
    { kind: 'broken', label: 'Broken', desc: "The microwave isn't working." },
    { kind: 'not_found', label: 'Not found', desc: "I couldn't locate it." },
    { kind: 'restricted', label: 'Restricted', desc: 'Only certain students or staff can access it.' },
    { kind: 'removed', label: 'Removed', desc: 'The microwave is no longer there.' },
  ];
  const THANKS = {
    confirmed: 'Thanks. Marked as confirmed.',
    broken: 'Thanks. Marked as broken.',
    not_found: "Thanks. Noted that you couldn't find it.",
    removed: 'Thanks. Marked as removed.',
    restricted: 'Thanks. Marked as restricted.',
    not_restricted: 'Your restricted report was withdrawn.',
  };

  const PIN_SVG =
    '<svg viewBox="0 0 34 44" width="34" height="44" aria-hidden="true">' +
    '<path class="pin-body" stroke-width="2" d="M17 43c7-9.5 14-16.6 14-25A14 14 0 1 0 3 18c0 8.4 7 15.5 14 25z"/>' +
    '<rect class="pin-face" x="9" y="11.5" width="16" height="11" rx="2"/>' +
    '<rect class="pin-ink" x="11" y="13.5" width="8.5" height="7" rx="1"/>' +
    '<circle class="pin-ink" cx="22" cy="15.2" r="1"/><circle class="pin-ink" cx="22" cy="18.8" r="1"/>' +
    '<g class="pin-lock"><circle cx="27" cy="7" r="6.5" fill="#3f378a" stroke="#fff" stroke-width="1.5"/>' +
    '<rect x="24.2" y="6.3" width="5.6" height="4.2" rx="1" fill="#fff"/>' +
    '<path d="M25.3 6.3V5a1.7 1.7 0 0 1 3.4 0v1.3" fill="none" stroke="#fff" stroke-width="1.2"/></g>' +
    '</svg>';

  // ---------------------------------------------------------------- helpers

  const $ = (sel, root = document) => root.querySelector(sel);

  // Builds DOM nodes. User-written text only ever goes in through `text`, so it is never parsed as HTML.
  function el(tag, attrs, ...kids) {
    const node = document.createElement(tag);
    for (const [key, value] of Object.entries(attrs || {})) {
      if (value == null || value === false) continue;
      if (key === 'class') node.className = value;
      else if (key === 'text') node.textContent = value;
      else if (key === 'dataset') Object.assign(node.dataset, value);
      else if (key.startsWith('on')) node.addEventListener(key.slice(2), value);
      else node.setAttribute(key, value === true ? '' : value);
    }
    for (const kid of kids.flat()) if (kid != null && kid !== false) node.append(kid);
    return node;
  }

  const memory = {};
  const ls = {
    get(key, fallback) {
      try {
        const raw = localStorage.getItem(key);
        return raw == null ? fallback : JSON.parse(raw);
      } catch {
        return key in memory ? memory[key] : fallback;
      }
    },
    set(key, value) {
      memory[key] = value;
      try { localStorage.setItem(key, JSON.stringify(value)); } catch { /* private mode: keep in memory */ }
    },
  };

  function uuid() {
    if (crypto.randomUUID) return crypto.randomUUID();
    return Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, '0')).join('');
  }

  // A random id for this browser. It lets the database count one report per
  // person per microwave without anyone signing in.
  function deviceId() {
    let id = ls.get('mw.device', null);
    if (typeof id !== 'string' || !/^[A-Za-z0-9-]{16,64}$/.test(id)) {
      id = uuid();
      ls.set('mw.device', id);
    }
    return id;
  }

  function haversine(a, b) {
    const rad = Math.PI / 180;
    const dLat = (b.lat - a.lat) * rad;
    const dLng = (b.lng - a.lng) * rad;
    const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(dLng / 2) ** 2;
    return 2 * 6371000 * Math.asin(Math.sqrt(h));
  }

  const inCampus = (p) => p.lat >= CAMPUS.minLat && p.lat <= CAMPUS.maxLat && p.lng >= CAMPUS.minLng && p.lng <= CAMPUS.maxLng;

  function fmtDistance(m) {
    const ft = m * 3.28084;
    if (ft < 1000) return `${Math.max(10, Math.round(ft / 10) * 10)} ft`;
    return `${(m / 1609.344).toFixed(1)} mi`;
  }

  function distanceParts(m) {
    const minutes = Math.max(1, Math.round((m * DETOUR) / WALK_M_PER_MIN));
    return minutes <= 45
      ? { big: `${minutes} min`, small: `walk · ${fmtDistance(m)}` }
      : { big: fmtDistance(m), small: 'away' };
  }

  const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
  const people = (n) => (n === 1 ? '1 person' : `${n} people`);

  const rtf = new Intl.RelativeTimeFormat('en', { numeric: 'auto' });
  function secondsSince(iso) {
    const t = iso ? new Date(iso).getTime() : NaN;
    return Number.isFinite(t) ? Math.max(0, (Date.now() - t) / 1000) : NaN;
  }
  function timeAgo(iso) {
    const s = secondsSince(iso);
    if (Number.isNaN(s)) return 'at some point';
    const units = [['year', 31557600], ['month', 2629800], ['week', 604800], ['day', 86400], ['hour', 3600], ['minute', 60]];
    for (const [unit, size] of units) if (s >= size) return rtf.format(-Math.floor(s / size), unit);
    return 'just now';
  }

  function normalize(row) {
    return {
      id: String(row.id),
      building: String(row.building || ''),
      floor: String(row.floor || ''),
      spot: String(row.spot || ''),
      qty: row.qty === 'few' ? 'few' : 'one',
      notes: String(row.notes || ''),
      lat: Number(row.lat),
      lng: Number(row.lng),
      status: STATUSES.includes(row.status) ? row.status : 'unverified',
      status_at: row.status_at || null,
      status_count: Number(row.status_count) || 0,
      last_verified_at: row.last_verified_at || null,
      restricted_count: Number(row.restricted_count) || 0,
      created_at: row.created_at || null,
    };
  }

  // How a microwave's verification state reads to a visitor.
  function view(s) {
    const lastOk = s.last_verified_at ? `Last verified working ${timeAgo(s.last_verified_at)}.` : 'Nobody has confirmed it working yet.';
    switch (s.status) {
      case 'confirmed': {
        const when = timeAgo(s.last_verified_at || s.status_at);
        if (secondsSince(s.last_verified_at || s.status_at) > STALE_DAYS * 86400) {
          return {
            key: 'stale', tone: 'neutral', usable: true, label: 'Needs re-check', short: `Verified ${when}`,
            line: `Last verified ${when}, which is a while back. If you use it, tap Confirmed.`,
          };
        }
        return {
          key: 'confirmed', tone: 'ok', usable: true, label: 'Confirmed', short: `Verified ${when}`,
          line: `Last verified ${when}. Confirmed by ${people(Math.max(1, s.status_count))}.`,
        };
      }
      case 'broken':
        return {
          key: 'broken', tone: 'warn', usable: false, label: 'Broken', short: `Reported ${timeAgo(s.status_at)}`,
          line: `Reported broken ${timeAgo(s.status_at)} by ${people(Math.max(1, s.status_count))}. ${lastOk}`,
        };
      case 'not_found':
        return {
          key: 'not_found', tone: 'warn', usable: false, label: 'Not found', short: `Reported ${timeAgo(s.status_at)}`,
          line: `${people(Math.max(1, s.status_count))} couldn't find it, most recently ${timeAgo(s.status_at)}. ${lastOk}`,
        };
      case 'removed':
        return {
          key: 'removed', tone: 'bad', usable: false, label: 'Removed', short: `Reported ${timeAgo(s.status_at)}`,
          line: `Reported removed ${timeAgo(s.status_at)} by ${people(Math.max(1, s.status_count))}. ${lastOk}`,
        };
      default:
        return {
          key: 'unverified', tone: 'neutral', usable: true, label: 'Unverified', short: `Added ${timeAgo(s.created_at)}`,
          line: `Not verified yet (added ${timeAgo(s.created_at)}). If you find and use it, tap Confirmed.`,
        };
    }
  }

  // ---------------------------------------------------------------- data stores

  function friendlyError(message) {
    return Object.assign(new Error(message), { friendly: true });
  }

  // Shared store: Supabase's REST API. Reads come straight from the table;
  // every write goes through a database function that validates it.
  function remoteStore(url, key) {
    const base = `${url.replace(/\/+$/, '')}/rest/v1`;
    const headers = { apikey: key, Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' };
    const device = deviceId();

    async function call(path, body) {
      const res = await fetch(base + path, body ? { method: 'POST', headers, body: JSON.stringify(body) } : { headers });
      const data = await res.json().catch(() => null);
      if (res.ok) return data;
      // P0001 is a message the database wrote for people to read.
      if (data && data.code === 'P0001' && data.message) throw friendlyError(data.message);
      throw new Error(`Request failed (${res.status})`);
    }

    return {
      shared: true,
      list: () => call('/microwaves?select=*&order=created_at.asc'),
      add: (f) => call('/rpc/add_microwave', {
        p_device: device, p_building: f.building, p_floor: f.floor, p_spot: f.spot, p_qty: f.qty,
        p_restricted: f.restricted, p_notes: f.notes, p_lat: f.lat, p_lng: f.lng,
      }),
      report: (id, kind) => call('/rpc/report_microwave', { p_id: id, p_device: device, p_kind: kind }),
    };
  }

  // Demo store: same behaviour for a single browser, kept in localStorage.
  function localStore() {
    const KEY = 'mw.demo';
    const fresh = () => ({
      mine: [],
      spots: SEEDS.map((seed) => ({
        ...seed, id: uuid(), status: 'unverified', status_at: null, status_count: 0,
        last_verified_at: null, restricted_count: 0, created_at: new Date().toISOString(),
      })),
    });
    const read = () => {
      let db = ls.get(KEY, null);
      if (!db || !Array.isArray(db.spots)) { db = fresh(); ls.set(KEY, db); }
      return db;
    };

    return {
      shared: false,
      async list() { return read().spots; },
      async add(f) {
        const db = read();
        const spot = {
          id: uuid(), building: f.building, floor: f.floor, spot: f.spot, qty: f.qty, notes: f.notes,
          lat: f.lat, lng: f.lng, status: 'unverified', status_at: null, status_count: 0,
          last_verified_at: null, restricted_count: f.restricted ? 1 : 0, created_at: new Date().toISOString(),
        };
        db.spots.push(spot);
        db.mine.push(spot.id);
        ls.set(KEY, db);
        return spot;
      },
      async report(id, kind) {
        const db = read();
        const spot = db.spots.find((s) => s.id === id);
        if (!spot) throw friendlyError('That microwave is no longer on the map.');
        if (kind === 'confirmed' && db.mine.includes(id)) throw friendlyError('You added this one, so someone else has to confirm it.');
        const now = new Date().toISOString();
        if (kind === 'restricted') spot.restricted_count = 1;
        else if (kind === 'not_restricted') spot.restricted_count = 0;
        else {
          spot.status = kind;
          spot.status_at = now;
          spot.status_count = 1;
          if (kind === 'confirmed') spot.last_verified_at = now;
        }
        ls.set(KEY, db);
        return spot;
      },
    };
  }

  const store = CFG.supabaseUrl && CFG.supabaseKey ? remoteStore(CFG.supabaseUrl, CFG.supabaseKey) : localStore();

  // ---------------------------------------------------------------- state

  const state = {
    spots: [],
    loading: true,
    loadError: false,
    origin: null,          // where distances are measured from: { kind: 'gps' | 'building', lat, lng, label?, accuracy? }
    originError: '',
    gps: null,             // latest GPS fix, kept even while a typed building is the origin
    locating: false,
    pendingNearest: false, // a fix arrived before the list did
    placeFollow: false,    // jump to the next GPS fix while placing a pin
    selectedId: null,
    hideRestricted: false,
    busy: false,
    myReports: ls.get('mw.reports', {}),   // { [id]: { state?: kind, restricted?: true } }
    mine: new Set(ls.get('mw.mine', [])),  // ids this browser added
  };

  const body = document.body;
  const listEl = $('#list');
  const panel = $('#panel');
  const originInput = $('#originInput');
  const locateBtn = $('#locateBtn');
  const dialog = $('#addDialog');
  const form = $('#addForm');

  if (!window.L) {
    $('#map').append(el('p', { class: 'empty', text: "The map didn't load. Check your connection and reload the page." }));
    return;
  }

  // ---------------------------------------------------------------- map

  const map = L.map('map', {
    zoomControl: false,
    minZoom: 14,
    maxZoom: 19,
    maxBounds: [[42.355, -72.575], [42.425, -72.475]],
    maxBoundsViscosity: 0.7,
  }).setView([CAMPUS_CENTER.lat, CAMPUS_CENTER.lng], 16);
  map.attributionControl.setPrefix(false);
  L.control.zoom({ position: 'topright' }).addTo(map);
  L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
    maxZoom: 19,
    attribution: '&copy; <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener">OpenStreetMap</a> contributors',
  }).addTo(map);
  new ResizeObserver(() => map.invalidateSize({ animate: false })).observe($('#map'));

  const markers = new Map();

  function pinIcon(s, v, selected) {
    const look = v.key === 'removed' ? 'pin--gone' : v.usable ? (v.key === 'confirmed' ? '' : 'pin--unverified') : 'pin--warn';
    const classes = ['pin', look, s.restricted_count > 0 ? 'pin--restricted' : '', selected ? 'pin--selected' : ''].join(' ');
    return L.divIcon({ className: 'pin-wrap', html: `<span class="${classes}">${PIN_SVG}</span>`, iconSize: [34, 44], iconAnchor: [17, 43] });
  }

  function syncMarkers(items) {
    const seen = new Set();
    for (const { s, v } of items) {
      seen.add(s.id);
      let marker = markers.get(s.id);
      if (!marker) {
        marker = L.marker([s.lat, s.lng], { title: `${s.building}: ${s.spot}`, riseOnHover: true }).addTo(map);
        marker.on('click', () => select(s.id, { fromMap: true }));
        markers.set(s.id, marker);
      }
      const selected = s.id === state.selectedId;
      marker.setIcon(pinIcon(s, v, selected));
      marker.setZIndexOffset(selected ? 1000 : v.usable ? 100 : 0);
    }
    for (const [id, marker] of markers) {
      if (!seen.has(id)) { marker.remove(); markers.delete(id); }
    }
  }

  let meMarker = null;
  let meRing = null;
  function drawMe() {
    const g = state.gps;
    if (!g) return;
    const at = [g.lat, g.lng];
    const radius = Math.min(g.accuracy || 0, 150);
    if (!meMarker) {
      meRing = L.circle(at, { radius, color: '#2563eb', weight: 1, fillOpacity: 0.1, interactive: false }).addTo(map);
      meMarker = L.marker(at, {
        icon: L.divIcon({ className: 'pin-wrap', html: '<span class="me-dot"></span>', iconSize: [18, 18], iconAnchor: [9, 9] }),
        interactive: false, keyboard: false, zIndexOffset: 2000,
      }).addTo(map);
    } else {
      meMarker.setLatLng(at);
      meRing.setLatLng(at).setRadius(radius);
    }
  }

  // ---------------------------------------------------------------- rendering

  function visible() {
    const o = state.origin;
    return state.spots
      .filter((s) => !(state.hideRestricted && s.restricted_count > 0))
      .map((s) => ({ s, v: view(s), d: o ? haversine(o, s) : null }))
      .sort((a, b) =>
        (a.v.key === 'removed') - (b.v.key === 'removed') ||
        (o ? a.d - b.d : a.s.building.localeCompare(b.s.building) || a.s.spot.localeCompare(b.s.spot)));
  }

  function render() {
    if (state.selectedId && !state.spots.some((s) => s.id === state.selectedId)) state.selectedId = null;
    const items = visible();
    syncMarkers(items);
    renderBanner();
    renderOrigin();
    renderSummary(items);
    renderList(items);
  }

  function renderBanner() {
    const banner = $('#banner');
    banner.replaceChildren();
    if (!store.shared) {
      banner.append(el('span', { text: 'Demo mode: what you add or report is saved in this browser only, not shared yet.' }));
    } else if (state.loadError) {
      banner.append(
        el('span', { text: state.spots.length ? "Can't reach the shared list right now. Showing the copy saved on this device." : "Can't reach the shared list right now." }),
        el('button', { class: 'btn', type: 'button', text: 'Retry', onclick: () => load() }));
    }
    banner.hidden = !banner.childNodes.length;
  }

  function renderOrigin() {
    const status = $('#originStatus');
    status.replaceChildren();
    status.dataset.tone = '';
    locateBtn.textContent = state.locating ? 'Finding you…' : 'Near me';
    const o = state.origin;
    if (state.originError) {
      status.dataset.tone = 'error';
      status.textContent = state.originError;
    } else if (o && o.kind === 'building') {
      status.append(`Distances are from ${o.label}. `, el('button', { type: 'button', text: 'Clear', onclick: clearOrigin }));
    } else if (o) {
      status.textContent = o.accuracy > 100
        ? "Distances are from your location, but the fix is rough. Typing your building may work better."
        : `Distances are from your location (accurate to about ${fmtDistance(o.accuracy)}).`;
    } else if (state.locating) {
      status.textContent = 'Waiting for your location…';
    } else {
      status.textContent = 'Share your location or type a building to sort by distance.';
    }
  }

  function renderSummary(items) {
    let text = '';
    if (!state.loading) {
      const o = state.origin;
      const order = !o ? 'A to Z' : o.kind === 'gps' ? 'nearest to you first' : `nearest to ${o.label} first`;
      text = items.length ? `${plural(items.length, 'microwave')} · ${order}` : '';
    }
    $('#summary').textContent = text;
  }

  function renderList(items) {
    if (state.loading) {
      listEl.replaceChildren(el('li', { class: 'empty', text: 'Loading microwaves…' }));
    } else if (!state.spots.length) {
      listEl.replaceChildren(el('li', { class: 'empty' },
        el('strong', { text: 'No microwaves on the map yet' }),
        el('span', { text: 'Know where one is? Put it on the map for everyone.' }),
        el('button', { class: 'btn btn--primary', type: 'button', text: 'Add the first one', onclick: startPlacing })));
    } else if (!items.length) {
      listEl.replaceChildren(el('li', { class: 'empty' },
        el('strong', { text: 'Every microwave on the map is marked restricted' }),
        el('button', { class: 'btn', type: 'button', text: 'Show restricted ones', onclick: () => { $('#hideRestricted').checked = false; state.hideRestricted = false; render(); } })));
    } else {
      listEl.replaceChildren(...items.map(spotItem));
    }
  }

  function spotItem({ s, v, d }) {
    const selected = s.id === state.selectedId;
    const dist = d == null ? null : distanceParts(d);
    const head = el('button', {
      class: 'spot-head', type: 'button', 'aria-expanded': String(selected),
      onclick: () => select(selected ? null : s.id),
    },
      el('span', { class: 'spot-main' },
        el('span', { class: 'spot-building', text: s.building }),
        el('span', { class: 'spot-where', text: [s.floor, s.spot].filter(Boolean).join(' · ') }),
        el('span', { class: 'chips' },
          el('span', { class: `chip chip--${v.tone}`, text: v.label }),
          s.restricted_count > 0 && el('span', { class: 'chip chip--lock', text: 'Restricted' }),
          s.qty === 'few' && el('span', { class: 'chip', text: 'A few' }),
          el('span', { class: 'spot-when', text: v.short }))),
      dist && el('span', { class: 'spot-dist' }, el('b', { text: dist.big }), el('small', { text: dist.small })));

    const item = el('li', { class: 'spot', dataset: { id: s.id, selected: String(selected), status: v.key } }, head);
    if (selected) item.append(spotBody(s, v));
    return item;
  }

  function spotBody(s, v) {
    const my = state.myReports[s.id] || {};
    const addedByMe = state.mine.has(s.id);
    const fact = (name, value) => [el('dt', { text: name }), el('dd', { text: value })];

    return el('div', { class: 'spot-body' },
      el('p', { class: `verify verify--${v.tone}`, text: v.line }),
      el('dl', { class: 'facts' },
        fact('How many', s.qty === 'few' ? 'A few microwaves' : 'One microwave'),
        fact('Access', s.restricted_count > 0
          ? `Restricted to certain students or staff (${plural(s.restricted_count, 'report')})`
          : 'No restrictions reported'),
        s.notes && fact('Notes', s.notes)),
      el('div', { class: 'report', role: 'group', 'aria-label': 'Report what you found' },
        el('p', { class: 'report-title', text: 'Been there? Say what you found:' }),
        REPORTS.map((r) => {
          const pressed = r.kind === 'restricted' ? Boolean(my.restricted) : my.state === r.kind;
          const blocked = r.kind === 'confirmed' && addedByMe;
          return el('button', {
            class: `report-btn report-btn--${r.kind}`, type: 'button',
            dataset: { kind: r.kind }, 'aria-pressed': String(pressed),
            disabled: blocked || state.busy,
            onclick: () => report(s.id, r.kind, pressed),
          },
            el('b', { text: r.label }),
            el('span', { text: blocked ? 'You added this one, so someone else has to confirm it.' : r.desc }));
        })),
      el('a', {
        class: 'btn directions', target: '_blank', rel: 'noopener', text: 'Walking directions',
        href: `https://www.google.com/maps/dir/?api=1&destination=${s.lat},${s.lng}&travelmode=walking`,
      }));
  }

  function scrollToSelected() {
    if (!state.selectedId) return;
    const item = listEl.querySelector(`[data-id="${CSS.escape(state.selectedId)}"]`);
    const scroller = $('#panelBody');
    // Both offsets are measured from the panel, so the difference is the item's place in the scroll area.
    if (item) scroller.scrollTo({ top: item.offsetTop - scroller.offsetTop - 4, behavior: 'smooth' });
  }

  let toastTimer = 0;
  function toast(message, tone = '') {
    const box = $('#toast');
    box.textContent = message;
    box.dataset.tone = tone;
    box.dataset.show = 'true';
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { box.dataset.show = 'false'; }, 4200);
  }

  function errorText(err) {
    if (err && err.friendly) return err.message;
    if (err instanceof TypeError) return "Couldn't reach the server. Check your connection and try again.";
    return 'Something went wrong. Please try again.';
  }

  // ---------------------------------------------------------------- selecting

  function select(id, { fromMap = false } = {}) {
    state.selectedId = id;
    render();
    if (!id) return;
    const s = state.spots.find((x) => x.id === id);
    if (s && !fromMap) map.setView([s.lat, s.lng], Math.max(map.getZoom(), 17));
    scrollToSelected();
  }

  // ---------------------------------------------------------------- loading

  async function load({ quiet = false } = {}) {
    try {
      const rows = (await store.list()).map(normalize).filter((s) => Number.isFinite(s.lat) && Number.isFinite(s.lng));
      const unchanged = !state.loading && !state.loadError && JSON.stringify(rows) === JSON.stringify(state.spots);
      state.spots = rows;
      state.loadError = false;
      if (store.shared) ls.set('mw.cache', rows);
      if (quiet && unchanged) return;
    } catch {
      if (state.loading && store.shared) state.spots = ls.get('mw.cache', []).map(normalize);
      state.loadError = true;
    }
    const firstLoad = state.loading;
    state.loading = false;
    if (state.pendingNearest && state.spots.length) {
      state.pendingNearest = false;
      showNearest();
    } else {
      render();
      // Open on a view that shows every pin, unless the person has already picked a starting point.
      if (firstLoad && !state.origin && state.spots.length) {
        map.fitBounds(L.latLngBounds(state.spots.map((s) => [s.lat, s.lng])).pad(0.2), { maxZoom: 17, animate: false });
      }
    }
  }

  // ---------------------------------------------------------------- reporting

  async function report(id, kind, pressed) {
    if (state.busy) return;
    if (pressed && kind !== 'restricted') return;   // already this person's report
    const send = kind === 'restricted' && pressed ? 'not_restricted' : kind;

    state.busy = true;
    render();
    try {
      const updated = normalize(await store.report(id, send));
      state.spots = state.spots.map((s) => (s.id === id ? updated : s));
      const my = state.myReports[id] || {};
      if (send === 'restricted') my.restricted = true;
      else if (send === 'not_restricted') delete my.restricted;
      else my.state = send;
      state.myReports[id] = my;
      ls.set('mw.reports', state.myReports);
      toast(THANKS[send]);
    } catch (err) {
      toast(errorText(err), 'error');
    }
    state.busy = false;
    render();
    const again = listEl.querySelector(`[data-id="${CSS.escape(id)}"] [data-kind="${kind}"]`);
    if (again && document.activeElement === body) again.focus();
  }

  // ---------------------------------------------------------------- location

  let watchId = null;

  function locate({ pan = false } = {}) {
    state.originError = '';
    if (!('geolocation' in navigator) || !window.isSecureContext) {
      state.originError = "This browser can't share its location here. Type the building you're in instead.";
      render();
      return;
    }
    if (state.origin && state.origin.kind === 'building') {
      state.origin = null;
      originInput.value = '';
    }
    if (state.gps) {
      state.origin = { kind: 'gps', ...state.gps };
      if (pan) { map.setView([state.gps.lat, state.gps.lng], Math.max(map.getZoom(), 17)); render(); }
      else showNearest();
      return;
    }
    state.locating = true;
    if (watchId == null) {
      watchId = navigator.geolocation.watchPosition(onFix, onFixError, { enableHighAccuracy: true, maximumAge: 15000, timeout: 20000 });
    }
    render();
  }

  function onFix(pos) {
    const fix = { lat: pos.coords.latitude, lng: pos.coords.longitude, accuracy: pos.coords.accuracy || 0 };
    const first = !state.gps;
    const moved = first || haversine(state.gps, fix) > 8 || Math.abs(state.gps.accuracy - fix.accuracy) > 25;
    state.gps = fix;
    state.locating = false;
    drawMe();

    if (state.placeFollow && body.dataset.mode === 'place') {
      state.placeFollow = false;
      map.setView([fix.lat, fix.lng], 18);
    }
    const usingGps = !state.origin || state.origin.kind === 'gps';
    if (usingGps) state.origin = { kind: 'gps', ...fix };
    if (first && usingGps && body.dataset.mode === 'browse') showNearest();
    else if (moved) render();
  }

  function onFixError(err) {
    state.locating = false;
    state.placeFollow = false;
    if (state.gps) return;   // keep using the last good fix
    navigator.geolocation.clearWatch(watchId);
    watchId = null;
    state.originError = err.code === 1
      ? "Location is blocked for this site. Allow it in your browser settings, or type the building you're in."
      : "Couldn't get your location. Try again, or type the building you're in.";
    render();
  }

  // Select the closest microwave that isn't reported broken, missing or removed, and frame it on the map.
  function showNearest() {
    const items = visible();
    if (!items.length) {
      state.pendingNearest = state.loading;
      render();
      return;
    }
    const best = items.find((i) => i.v.usable) || items[0];
    const from = state.origin;
    state.selectedId = best.s.id;
    render();
    if (from && inCampus(from)) {
      map.fitBounds(L.latLngBounds([[from.lat, from.lng], [best.s.lat, best.s.lng]]).pad(0.4), { maxZoom: 18 });
    } else {
      map.setView([best.s.lat, best.s.lng], 17);
      if (from && from.kind === 'gps') toast('You look off campus, so walking times are from where you are now.');
    }
    scrollToSelected();
  }

  function findBuilding(text, { loose = false } = {}) {
    const q = text.trim().toLowerCase();
    if (!q) return null;
    const aka = (b) => (b.aka || '').toLowerCase().split(/,\s*/);
    const exact = BUILDINGS.find((b) => b.name.toLowerCase() === q) || BUILDINGS.find((b) => aka(b).includes(q));
    if (exact || !loose) return exact || null;
    const partial = BUILDINGS.filter((b) => b.name.toLowerCase().includes(q));
    return partial.length === 1 ? partial[0] : null;
  }

  function nearestBuilding(point, maxMeters) {
    let best = null;
    let bestD = maxMeters;
    for (const b of BUILDINGS) {
      const d = haversine(point, b);
      if (d <= bestD) { best = b; bestD = d; }
    }
    return best;
  }

  function applyOriginInput({ final }) {
    const text = originInput.value;
    if (!text.trim()) {
      if (final && state.origin && state.origin.kind === 'building') clearOrigin();
      return;
    }
    const b = findBuilding(text, { loose: final });
    if (!b) {
      if (final) { state.originError = 'Pick a building from the suggestions.'; render(); }
      return;
    }
    if (final) originInput.value = b.name;
    state.originError = '';
    state.origin = { kind: 'building', lat: b.lat, lng: b.lng, label: b.name };
    showNearest();
  }

  function clearOrigin() {
    originInput.value = '';
    state.originError = '';
    state.origin = state.gps ? { kind: 'gps', ...state.gps } : null;
    render();
  }

  // ---------------------------------------------------------------- adding a microwave

  let pin = null;

  function startPlacing() {
    const startAt = state.gps && inCampus(state.gps) ? state.gps : null;
    state.selectedId = null;
    body.dataset.mode = 'place';
    render();
    requestAnimationFrame(() => {
      map.invalidateSize({ animate: false });
      if (startAt) map.setView([startAt.lat, startAt.lng], 18);
      else if (map.getZoom() < 17) map.setZoom(17);
    });
  }

  function stopPlacing() {
    body.dataset.mode = 'browse';
    state.placeFollow = false;
    form.reset();
    delete form.elements.building.dataset.auto;
    requestAnimationFrame(() => map.invalidateSize({ animate: false }));
  }

  function openForm() {
    const c = map.getCenter();
    pin = { lat: c.lat, lng: c.lng };
    if (!inCampus(pin)) {
      toast('That spot is off campus. Move the pin onto campus.', 'error');
      return;
    }
    // Suggest the building under the pin, unless the person already typed their own.
    const field = form.elements.building;
    if (!field.value.trim() || field.value === field.dataset.auto) {
      const near = nearestBuilding(pin, 90);
      field.value = near ? near.name : '';
      field.dataset.auto = field.value;
    }
    renderDuplicates();
    showAddError('');
    dialog.showModal();
    (field.value ? form.elements.spot : field).focus();
  }

  function renderDuplicates() {
    const box = $('#dupes');
    const near = state.spots.filter((s) => haversine(pin, s) <= DUPLICATE_RADIUS_M);
    box.replaceChildren();
    box.hidden = !near.length;
    if (!near.length) return;
    box.append(
      el('strong', { text: 'Already on the map near this pin:' }),
      el('ul', null, near.map((s) => el('li', { text: `${s.building}: ${[s.floor, s.spot].filter(Boolean).join(', ')}` }))),
      el('span', { text: 'If yours is one of these, cancel and report on that one instead. If it is a different microwave, carry on.' }));
  }

  function showAddError(message) {
    const box = $('#addError');
    box.textContent = message;
    box.hidden = !message;
  }

  async function submitAdd(event) {
    event.preventDefault();
    const f = Object.fromEntries(new FormData(form));
    const data = {
      building: f.building.trim(), floor: f.floor.trim(), spot: f.spot.trim(), notes: f.notes.trim(),
      qty: f.qty === 'few' ? 'few' : 'one', restricted: f.access === 'restricted', lat: pin.lat, lng: pin.lng,
    };
    if (data.building.length < 2) { showAddError('Add the building name.'); form.elements.building.focus(); return; }
    if (data.spot.length < 3) { showAddError('Say where in the building it is, so people can find it.'); form.elements.spot.focus(); return; }

    const submit = $('#addSubmit');
    submit.disabled = true;
    submit.textContent = 'Adding…';
    showAddError('');
    try {
      const spot = normalize(await store.add(data));
      state.spots = [...state.spots, spot];
      state.mine.add(spot.id);
      ls.set('mw.mine', [...state.mine]);
      if (data.restricted) {
        state.myReports[spot.id] = { restricted: true };
        ls.set('mw.reports', state.myReports);
      }
      dialog.close();
      stopPlacing();
      select(spot.id);
      toast('Added. It shows as Unverified until someone else confirms it.');
    } catch (err) {
      showAddError(errorText(err));
    } finally {
      submit.disabled = false;
      submit.textContent = 'Add microwave';
    }
  }

  // ---------------------------------------------------------------- wiring

  $('#buildingList').append(...BUILDINGS.map((b) => el('option', { value: b.name, label: b.aka })));

  $('#addBtn').addEventListener('click', startPlacing);
  $('#placeCancel').addEventListener('click', stopPlacing);
  $('#placeOk').addEventListener('click', openForm);
  $('#placeHere').addEventListener('click', () => {
    if (state.gps) { map.setView([state.gps.lat, state.gps.lng], 18); return; }
    if (!('geolocation' in navigator) || !window.isSecureContext) { toast("This browser can't share its location here.", 'error'); return; }
    state.placeFollow = true;
    if (watchId == null) {
      watchId = navigator.geolocation.watchPosition(onFix, (err) => {
        const wasFollowing = state.placeFollow;
        onFixError(err);
        if (wasFollowing) toast("Couldn't get your location. Drag the map to the spot instead.", 'error');
      }, { enableHighAccuracy: true, maximumAge: 15000, timeout: 20000 });
    }
  });

  form.addEventListener('submit', submitAdd);
  $('#addBack').addEventListener('click', () => dialog.close());                       // back to moving the pin
  $('#addClose').addEventListener('click', () => { dialog.close(); stopPlacing(); });
  dialog.addEventListener('cancel', stopPlacing);                                       // Esc

  locateBtn.addEventListener('click', () => locate());
  $('#recenterBtn').addEventListener('click', () => locate({ pan: true }));
  originInput.addEventListener('input', () => applyOriginInput({ final: false }));
  originInput.addEventListener('change', () => applyOriginInput({ final: true }));
  $('#hideRestricted').addEventListener('change', (e) => { state.hideRestricted = e.target.checked; render(); });

  $('#handle').addEventListener('click', () => {
    const open = panel.dataset.open !== 'true';
    panel.dataset.open = String(open);
    $('#handle').setAttribute('aria-expanded', String(open));
    $('#handleLabel').textContent = open ? 'Show more of the map' : 'Show more of the list';
  });

  const refresh = () => { if (!document.hidden && !dialog.open && !state.busy) load({ quiet: true }); };
  setInterval(refresh, 60000);
  document.addEventListener('visibilitychange', refresh);

  render();
  load();

  // People who already allowed location get the nearest microwave straight away.
  if (navigator.permissions && navigator.permissions.query) {
    navigator.permissions.query({ name: 'geolocation' })
      .then((p) => { if (p.state === 'granted') locate(); })
      .catch(() => {});
  }
})();
