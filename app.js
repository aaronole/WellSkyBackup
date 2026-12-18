'use strict';
/* =====================================================================
   CORE: CSV parsing, stable IDs, change validation, change replay.
   Pure functions - no DOM, no network. (Also loadable in Node for tests.)
   ===================================================================== */
const Core = (() => {
  const REQUIRED = ['SCHEDULE_START_LOCAL', 'SCHEDULE_END_LOCAL', 'CAREGIVER_NAME', 'PATIENT_NAME', 'SHIFT_STATUS'];
  const STAMP_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/;
  const ACTIONS = ['assign', 'unassign', 'reschedule', 'cancel', 'restore'];
  const ALLOWED_KEYS = new Set(['v', 'changeId', 'ts', 'by', 'baseline', 'action', 'shiftId', 'caregiverId', 'start', 'end']);

  function parseCSV(text) {
    const rows = []; let row = []; let field = ''; let q = false;
    for (let i = 0; i < text.length; i++) {
      const c = text[i];
      if (q) {
        if (c === '"') { if (text[i + 1] === '"') { field += '"'; i++; } else q = false; }
        else field += c;
      } else if (c === '"') q = true;
      else if (c === ',') { row.push(field); field = ''; }
      else if (c === '\n' || c === '\r') {
        if (c === '\r' && text[i + 1] === '\n') i++;
        row.push(field); rows.push(row); row = []; field = '';
      } else field += c;
    }
    if (field !== '' || row.length) { row.push(field); rows.push(row); }
    return rows;
  }

  // "2026-12-18 05:30:00.000" -> "2026-12-18T05:30" (wall-clock local time, no timezone math)
  function parseStamp(s) {
    const m = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})/.exec(String(s || '').trim());
    return m ? `${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}` : null;
  }
  function toDate(stamp) {
    const [d, t] = stamp.split('T'); const [y, mo, da] = d.split('-').map(Number); const [h, mi] = t.split(':').map(Number);
    return new Date(y, mo - 1, da, h, mi);
  }
  function pad(n) { return String(n).padStart(2, '0'); }
  function dateKey(d) { return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; }
  function weekStartSunday(d) { const x = new Date(d.getFullYear(), d.getMonth(), d.getDate()); x.setDate(x.getDate() - x.getDay()); return x; }

  function statusGroup(status, caregiverId) {
    const s = String(status || '').toLowerCase();
    if (s.startsWith('cancel')) return 'cancelled';
    if (caregiverId == null) return s.includes('unknown') ? 'unknown' : 'open';
    if (s.includes('unknown')) return 'unknown';
    return 'scheduled';
  }

  const norm = s => String(s || '').trim().replace(/\s+/g, ' ');
  const byName = (a, b) => a.localeCompare(b, 'en', { sensitivity: 'base' }) || (a < b ? -1 : a > b ? 1 : 0);

  /* IDs are deterministic for a given CSV file:
     - Shift IDs: 1..N in the file's row order
     - Client / Caregiver IDs: 1..N in alphabetical order of the name
     The SHA-256 fingerprint in config.json guarantees everyone uses the same file. */
  function buildBaseline(text) {
    const rows = parseCSV(text.replace(/^\uFEFF/, ''));
    if (!rows.length) throw new Error('The file is empty.');
    const header = rows[0].map(h => h.trim());
    const missing = REQUIRED.filter(r => !header.includes(r));
    if (missing.length) throw new Error('Missing required column(s): ' + missing.join(', '));
    const col = name => header.indexOf(name);
    const get = (r, name) => { const i = col(name); return i < 0 ? '' : norm(r[i]); };

    const raw = [];
    for (let i = 1; i < rows.length; i++) {
      const r = rows[i];
      if (r.length === 1 && r[0].trim() === '') continue;
      const start = parseStamp(get(r, 'SCHEDULE_START_LOCAL'));
      const end = parseStamp(get(r, 'SCHEDULE_END_LOCAL'));
      if (!start || !end) throw new Error(`Row ${i + 1}: could not read the start/end time.`);
      raw.push({ r, start, end, client: get(r, 'PATIENT_NAME'), caregiver: get(r, 'CAREGIVER_NAME'), status: get(r, 'SHIFT_STATUS') || 'Unknown' });
    }

    const clientNames = [...new Set(raw.map(x => x.client).filter(Boolean))].sort(byName);
    const cgNames = [...new Set(raw.map(x => x.caregiver).filter(Boolean))].sort(byName);
    const clientId = new Map(clientNames.map((n, i) => [n, i + 1]));
    const cgId = new Map(cgNames.map((n, i) => [n, i + 1]));

    const clients = new Map(clientNames.map((n, i) => [i + 1, { id: i + 1, name: n, address: '', address2: '', city: '', state: '', zip: '', home: '', mobile: '', work: '', email: '' }]));
    const caregivers = new Map(cgNames.map((n, i) => [i + 1, { id: i + 1, name: n }]));
    const fields = { address: 'ADDRESS', address2: 'ADDRESS_LINE_2', city: 'CITY', state: 'STATE', zip: 'ZIP', home: 'HOME_PHONE', mobile: 'MOBILE_PHONE', work: 'WORK_PHONE', email: 'EMAIL' };

    const shifts = new Map();
    raw.forEach((x, i) => {
      const id = i + 1;
      const cId = x.client ? clientId.get(x.client) : null;
      const gId = x.caregiver ? cgId.get(x.caregiver) : null;
      if (cId) { const c = clients.get(cId); for (const [k, h] of Object.entries(fields)) { const v = get(x.r, h); if (v) c[k] = v; } }
      shifts.set(id, { id, clientId: cId, caregiverId: gId, start: x.start, end: x.end, status: x.status });
    });
    return { shifts, clients, caregivers };
  }

  // Privacy guard: a change may only contain whitelisted keys with ID/time-shaped values. No free text, no names.
  function validateChange(c, baseline) {
    if (!c || typeof c !== 'object' || Array.isArray(c)) return 'not an object';
    for (const k of Object.keys(c)) if (!ALLOWED_KEYS.has(k)) return 'unexpected field: ' + k;
    if (c.v !== 1) return 'bad version';
    if (!/^[a-f0-9]{16}$/.test(c.changeId || '')) return 'bad changeId';
    if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{3})?Z$/.test(c.ts || '')) return 'bad timestamp';
    if (c.by !== undefined && !/^[A-Za-z0-9-]{1,39}$/.test(c.by)) return 'bad author';
    if (!/^[a-f0-9]{12}$/.test(c.baseline || '')) return 'bad baseline';
    if (!ACTIONS.includes(c.action)) return 'bad action';
    if (!Number.isInteger(c.shiftId) || c.shiftId < 1) return 'bad shiftId';
    if (baseline && !baseline.shifts.has(c.shiftId)) return 'unknown shift';
    if (c.action === 'assign') {
      if (!Number.isInteger(c.caregiverId) || c.caregiverId < 1) return 'bad caregiverId';
      if (baseline && !baseline.caregivers.has(c.caregiverId)) return 'unknown caregiver';
    } else if (c.caregiverId !== undefined) return 'caregiverId not allowed';
    if (c.action === 'reschedule') {
      if (!STAMP_RE.test(c.start || '') || !STAMP_RE.test(c.end || '')) return 'bad start/end';
      if (c.end <= c.start) return 'end before start';
    } else if (c.start !== undefined || c.end !== undefined) return 'start/end not allowed';
    return null;
  }

  // Replay changes in time order on top of the baseline. Returns current shifts + per-shift history.
  function applyChanges(baseline, changes, baselineTag) {
    const shifts = new Map();
    for (const [id, s] of baseline.shifts) shifts.set(id, { ...s, edited: false });
    const history = new Map(); const applied = []; const rejected = [];
    const seen = new Set();
    const ordered = [...changes].sort((a, b) => (a.ts < b.ts ? -1 : a.ts > b.ts ? 1 : a.changeId < b.changeId ? -1 : 1));
    for (const c of ordered) {
      if (seen.has(c.changeId)) continue; seen.add(c.changeId);
      const err = validateChange(c, baseline) || (baselineTag && c.baseline !== baselineTag ? 'different baseline' : null);
      if (err) { rejected.push({ change: c, reason: err }); continue; }
      const s = shifts.get(c.shiftId);
      const cancelled = statusGroup(s.status, s.caregiverId) === 'cancelled';
      let reason = null;
      switch (c.action) {
        case 'assign': if (cancelled) reason = 'shift is cancelled'; else { s.caregiverId = c.caregiverId; s.status = 'Scheduled'; } break;
        case 'unassign': if (cancelled) reason = 'shift is cancelled'; else { s.caregiverId = null; s.status = 'Open Shift'; } break;
        case 'reschedule': s.start = c.start; s.end = c.end; break;
        case 'cancel': if (cancelled) reason = 'already cancelled'; else if (s.caregiverId != null) reason = 'only unstaffed shifts can be cancelled'; else s.status = 'Cancelled by office'; break;
        case 'restore': if (!cancelled) reason = 'shift is not cancelled'; else s.status = s.caregiverId != null ? 'Scheduled' : 'Open Shift'; break;
      }
      if (reason) { rejected.push({ change: c, reason }); continue; }
      s.edited = true;
      if (!history.has(c.shiftId)) history.set(c.shiftId, []);
      history.get(c.shiftId).push(c); applied.push(c);
    }
    return { shifts, history, applied, rejected };
  }

  // Caregiver double-booking: returns Set of shift IDs that overlap another active shift for the same caregiver.
  function findConflicts(shifts) {
    const byCg = new Map(); const out = new Set();
    for (const s of shifts.values()) {
      if (s.caregiverId == null || statusGroup(s.status, s.caregiverId) === 'cancelled') continue;
      if (!byCg.has(s.caregiverId)) byCg.set(s.caregiverId, []);
      byCg.get(s.caregiverId).push(s);
    }
    for (const list of byCg.values()) {
      list.sort((a, b) => (a.start < b.start ? -1 : 1));
      let maxEnd = null, maxId = null;
      for (const s of list) {
        if (maxEnd && s.start < maxEnd) { out.add(s.id); out.add(maxId); }
        if (!maxEnd || s.end > maxEnd) { maxEnd = s.end; maxId = s.id; }
      }
    }
    return out;
  }

  return { parseCSV, parseStamp, toDate, dateKey, weekStartSunday, statusGroup, buildBaseline, validateChange, applyChanges, findConflicts, pad };
})();
if (typeof module !== 'undefined') module.exports = Core;

/* =====================================================================
   GITHUB SYNC: one small JSON file per change in /changes (append-only,
   so two schedulers editing at once never create merge conflicts).
   ===================================================================== */
const GH = (() => {
  let cfg = { owner: '', repo: '', branch: 'main', baselineHash: '', pollSeconds: 60 };
  let token = '';
  let login = '';
  const API = 'https://api.github.com';

  async function loadConfig() {
    try { const r = await fetch('config.json', { cache: 'no-store' }); if (r.ok) cfg = { ...cfg, ...(await r.json()) }; } catch (_) {}
    if ((!cfg.owner || !cfg.repo) && typeof location !== 'undefined') {
      const m = /^([^.]+)\.github\.io$/i.exec(location.hostname);
      const seg = location.pathname.split('/').filter(Boolean)[0];
      if (m) { cfg.owner = cfg.owner || m[1]; cfg.repo = cfg.repo || seg || `${m[1]}.github.io`; }
    }
    try { token = sessionStorage.getItem('sbToken') || ''; login = sessionStorage.getItem('sbLogin') || ''; } catch (_) {}
    return cfg;
  }
  async function api(path, opts = {}) {
    const headers = { Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28', ...(opts.headers || {}) };
    if (token) headers.Authorization = `Bearer ${token}`;
    const r = await fetch(API + path, { ...opts, headers, cache: 'no-store' });
    if (!r.ok) { const e = new Error(`GitHub ${r.status}: ${(await r.text()).slice(0, 200)}`); e.status = r.status; throw e; }
    return r.status === 204 ? null : r.json();
  }
  const repoPath = () => `/repos/${encodeURIComponent(cfg.owner)}/${encodeURIComponent(cfg.repo)}`;
  const b64 = s => btoa(unescape(encodeURIComponent(s)));
  const unb64 = s => decodeURIComponent(escape(atob(s.replace(/\s/g, ''))));

  async function connect(t) {
    token = t.trim();
    const me = await api('/user');
    const repo = await api(repoPath());
    if (!repo.permissions || !repo.permissions.push) throw new Error('This token cannot write to the repository.');
    login = me.login;
    try { sessionStorage.setItem('sbToken', token); sessionStorage.setItem('sbLogin', login); } catch (_) {}
    return login;
  }
  function disconnect() { token = ''; login = ''; try { sessionStorage.removeItem('sbToken'); sessionStorage.removeItem('sbLogin'); } catch (_) {} }

  // Changes are immutable, so they can be cached by blob SHA (they contain IDs only, no PHI).
  async function listChanges() {
    if (!cfg.owner || !cfg.repo) return [];
    let tree;
    try { tree = await api(`${repoPath()}/git/trees/${encodeURIComponent(cfg.branch)}?recursive=1`); }
    catch (e) { if (e.status === 404 || e.status === 409) return []; throw e; }
    const files = (tree.tree || []).filter(f => f.type === 'blob' && /^changes\/[^/]+\.json$/.test(f.path));
    const out = [];
    const queue = [...files];
    async function worker() {
      while (queue.length) {
        const f = queue.shift(); const key = 'sbChg:' + f.sha; let txt = null;
        try { txt = localStorage.getItem(key); } catch (_) {}
        if (!txt) {
          const blob = await api(`${repoPath()}/git/blobs/${f.sha}`);
          txt = unb64(blob.content);
          try { localStorage.setItem(key, txt); } catch (_) {}
        }
        try { out.push(JSON.parse(txt)); } catch (_) {}
      }
    }
    await Promise.all(Array.from({ length: 6 }, worker));
    return out;
  }
  async function commitChange(change) {
    const name = `changes/${change.ts.replace(/[:.]/g, '-')}-${change.changeId}.json`;
    const msg = `Shift ${change.shiftId}: ${change.action}`;
    await api(`${repoPath()}/contents/${name}`, { method: 'PUT', body: JSON.stringify({ message: msg, content: b64(JSON.stringify(change, null, 2) + '\n'), branch: cfg.branch }) });
  }
  async function setBaseline(hash) {
    const cur = await api(`${repoPath()}/contents/config.json?ref=${encodeURIComponent(cfg.branch)}`);
    const data = { ...JSON.parse(unb64(cur.content)), baselineHash: hash };
    await api(`${repoPath()}/contents/config.json`, { method: 'PUT', body: JSON.stringify({ message: 'Set team baseline schedule fingerprint', content: b64(JSON.stringify(data, null, 2) + '\n'), sha: cur.sha, branch: cfg.branch }) });
    cfg.baselineHash = hash;
  }
  return { loadConfig, connect, disconnect, listChanges, commitChange, setBaseline, get cfg() { return cfg; }, get connected() { return !!token; }, get login() { return login; } };
})();

/* =====================================================================
   UI
   ===================================================================== */
if (typeof document !== 'undefined') (() => {
  const $ = id => document.getElementById(id);
  const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

  const st = { baseline: null, hash: '', tag: '', changes: [], view: null, conflicts: new Set(), tab: 'clients',
    sel: { clients: null, caregivers: null }, week: Core.weekStartSunday(new Date()), editing: null, busy: false };

  const fmtTime = stamp => { const d = Core.toDate(stamp); let h = d.getHours(); const m = Core.pad(d.getMinutes()); const ap = h < 12 ? 'a' : 'p'; h = h % 12 || 12; return `${h}:${m}${ap}`; };
  const fmtDate = stamp => { const d = Core.toDate(stamp); return `${DAYS[d.getDay()]} ${MONTHS[d.getMonth()]} ${d.getDate()}`; };
  const fmtRange = s => `${fmtDate(s.start)} ${fmtTime(s.start)}–${s.end.slice(0, 10) === s.start.slice(0, 10) ? '' : fmtDate(s.end) + ' '}${fmtTime(s.end)}`;
  const cgName = id => (id == null ? 'Unassigned' : st.baseline.caregivers.get(id)?.name || `Caregiver #${id}`);
  const clName = id => st.baseline.clients.get(id)?.name || `Client #${id}`;
  const status = msg => { $('statusBar').textContent = msg; };
  const group = s => Core.statusGroup(s.status, s.caregiverId);

  function banner(html) { const b = $('banner'); if (!html) { b.hidden = true; b.innerHTML = ''; return; } b.hidden = false; b.innerHTML = html; }
  const canEdit = () => GH.connected && st.baseline && GH.cfg.baselineHash && st.hash === GH.cfg.baselineHash;

  function recompute() {
    st.view = Core.applyChanges(st.baseline, st.changes, st.tag);
    st.conflicts = Core.findConflicts(st.view.shifts);
  }

  function updateChrome() {
    $('connectBtn').textContent = GH.connected ? `GitHub: ${GH.login}` : 'Connect GitHub';
    $('syncBtn').disabled = !st.baseline;
    if (!st.baseline) return banner('');
    if (!GH.cfg.owner || !GH.cfg.repo) return banner('Team sync is not configured. Set <b>owner</b> and <b>repo</b> in config.json. Viewing only.');
    if (!GH.cfg.baselineHash) {
      return banner(`No team baseline is set yet. If this is the agreed starting CSV, set it as the baseline so everyone gets the same Shift, Client, and Caregiver IDs.
        <button id="setBaseBtn" class="btn" type="button" ${GH.connected ? '' : 'disabled'}>Set as team baseline</button>${GH.connected ? '' : ' (connect GitHub first)'}`);
    }
    if (st.hash !== GH.cfg.baselineHash) return banner('This CSV does not match the team baseline file, so IDs would not line up. Team edits are hidden and editing is disabled. Upload the same CSV everyone started with.');
    if (st.view && st.view.rejected.length) return banner(`${st.view.rejected.length} shared change(s) could not be applied (see Change Log).`);
    banner(GH.connected ? '' : 'Viewing team schedule. Connect GitHub to make edits.');
  }

  /* ---------- CSV upload ---------- */
  $('csvInput').addEventListener('change', async e => {
    const f = e.target.files[0]; e.target.value = '';
    if (!f) return;
    try {
      const buf = await f.arrayBuffer();
      const text = new TextDecoder('utf-8').decode(buf);
      const baseline = Core.buildBaseline(text);
      const digest = await crypto.subtle.digest('SHA-256', buf);
      st.hash = [...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, '0')).join('');
      st.tag = st.hash.slice(0, 12);
      st.baseline = baseline; st.changes = []; st.sel = { clients: null, caregivers: null };
      recompute();
      $('empty').hidden = true; $('app').hidden = false;
      status(`Loaded ${baseline.shifts.size} shifts, ${baseline.clients.size} clients, ${baseline.caregivers.size} caregivers (file kept in this tab only).`);
      await sync();
    } catch (err) { status(''); banner(esc('Could not read that CSV: ' + err.message)); }
  });

  /* ---------- Sync ---------- */
  async function sync(quiet) {
    if (!st.baseline) return;
    updateChrome();
    if (!GH.cfg.owner || !GH.cfg.repo || st.hash !== GH.cfg.baselineHash) { recompute(); renderAll(); return; }
    try {
      if (!quiet) status('Syncing team changes…');
      st.changes = await GH.listChanges();
      recompute();
      status(`Synced ${new Date().toLocaleTimeString()} · ${st.view.applied.length} team edit(s) applied.`);
    } catch (err) { status('Sync failed: ' + err.message); }
    updateChrome(); renderAll();
  }
  $('syncBtn').addEventListener('click', () => sync());
  setInterval(() => { if (st.baseline && !st.busy && document.visibilityState === 'visible') sync(true); }, Math.max(20, GH.cfg.pollSeconds || 60) * 1000);

  $('banner').addEventListener('click', async e => {
    if (e.target.id !== 'setBaseBtn') return;
    if (!confirm('Set this CSV as the team baseline? Everyone must then upload this exact file.')) return;
    try { await GH.setBaseline(st.hash); status('Team baseline set.'); await sync(); } catch (err) { status('Could not set baseline: ' + err.message); }
  });

  /* ---------- Connect ---------- */
  $('connectBtn').addEventListener('click', () => { $('connectMsg').textContent = ''; $('tokenInput').value = ''; $('connectDlg').showModal(); });
  $('closeConnect').addEventListener('click', () => $('connectDlg').close());
  $('disconnectBtn').addEventListener('click', () => { GH.disconnect(); $('connectDlg').close(); updateChrome(); renderAll(); });
  $('connectForm').addEventListener('submit', async e => {
    e.preventDefault(); $('connectMsg').textContent = 'Checking…';
    try { const who = await GH.connect($('tokenInput').value); $('tokenInput').value = ''; $('connectDlg').close(); status(`Connected as ${who}.`); await sync(); }
    catch (err) { GH.disconnect(); $('connectMsg').textContent = err.message; }
  });

  /* ---------- Tabs ---------- */
  document.querySelectorAll('.tab').forEach(t => t.addEventListener('click', () => {
    st.tab = t.dataset.tab;
    document.querySelectorAll('.tab').forEach(x => x.classList.toggle('active', x === t));
    $('search').value = '';
    renderAll();
  }));

  function renderAll() {
    if (!st.baseline || !st.view) return;
    const people = st.tab === 'clients' || st.tab === 'caregivers';
    $('peopleView').hidden = !people; $('openView').hidden = st.tab !== 'open'; $('logView').hidden = st.tab !== 'log';
    if (people) { renderList(); renderProfile(); renderWeek(); }
    if (st.tab === 'open') renderOpen();
    if (st.tab === 'log') renderLog();
  }

  /* ---------- People list ---------- */
  function personText(p) { return [p.name, '#' + p.id, p.city, p.zip, p.home, p.mobile, p.work, p.address].filter(Boolean).join(' ').toLowerCase(); }
  function renderList() {
    const isClient = st.tab === 'clients';
    const src = isClient ? st.baseline.clients : st.baseline.caregivers;
    const q = $('search').value.trim().toLowerCase();
    const items = [...src.values()].filter(p => !q || personText(p).includes(q));
    if (st.sel[st.tab] == null && items.length) st.sel[st.tab] = items[0].id;
    $('peopleList').innerHTML = items.map(p => `<li tabindex="0" data-id="${p.id}" class="${p.id === st.sel[st.tab] ? 'sel' : ''}"><span>${esc(p.name)}</span><span class="id">${isClient ? 'C' : 'CG'}${p.id}</span></li>`).join('') || '<li class="muted">No matches</li>';
  }
  $('search').addEventListener('input', renderList);
  const pick = li => { if (!li || !li.dataset.id) return; st.sel[st.tab] = Number(li.dataset.id); renderList(); renderProfile(); renderWeek(); };
  $('peopleList').addEventListener('click', e => pick(e.target.closest('li')));
  $('peopleList').addEventListener('keydown', e => { if (e.key === 'Enter') pick(e.target.closest('li')); });

  function shiftsFor() {
    const id = st.sel[st.tab]; if (id == null) return [];
    const key = st.tab === 'clients' ? 'clientId' : 'caregiverId';
    return [...st.view.shifts.values()].filter(s => s[key] === id);
  }

  function renderProfile() {
    const id = st.sel[st.tab]; if (id == null) { $('profile').innerHTML = ''; return; }
    const list = shiftsFor().filter(s => group(s) !== 'cancelled');
    const conf = list.filter(s => st.conflicts.has(s.id)).length;
    if (st.tab === 'clients') {
      const c = st.baseline.clients.get(id);
      const addr = [c.address, c.address2, [c.city, c.state].filter(Boolean).join(', '), c.zip].filter(Boolean).join(' ');
      const cgs = [...new Set(list.map(s => s.caregiverId).filter(x => x != null))].map(cgName).join(', ');
      $('profile').innerHTML = `<div class="profile"><h2>${esc(c.name)} <span class="muted">· Client C${c.id}</span></h2><div class="grid">
        <div><b>Address:</b> ${esc(addr || '—')}</div><div><b>Home:</b> ${esc(c.home || '—')}</div><div><b>Mobile:</b> ${esc(c.mobile || '—')}</div>
        <div><b>Work:</b> ${esc(c.work || '—')}</div><div><b>Email:</b> ${esc(c.email || '—')}</div>
        <div><b>Active shifts:</b> ${list.length} (${list.filter(s => s.caregiverId == null).length} open)</div>
        <div style="grid-column:1/-1"><b>Caregivers:</b> ${esc(cgs || '—')}</div></div></div>`;
    } else {
      const g = st.baseline.caregivers.get(id);
      const clients = [...new Set(list.map(s => s.clientId))].map(clName).join(', ');
      $('profile').innerHTML = `<div class="profile"><h2>${esc(g.name)} <span class="muted">· Caregiver CG${g.id}</span></h2><div class="grid">
        <div><b>Active shifts:</b> ${list.length}</div>${conf ? `<div class="conf">⚠ ${conf} overlapping shift(s)</div>` : ''}
        <div style="grid-column:1/-1"><b>Clients:</b> ${esc(clients || '—')}</div></div></div>`;
    }
  }

  /* ---------- Sunday–Saturday week ---------- */
  function renderWeek() {
    const ws = st.week; const days = [];
    for (let i = 0; i < 7; i++) { const d = new Date(ws); d.setDate(ws.getDate() + i); days.push(d); }
    const we = days[6];
    $('weekLabel').textContent = `${MONTHS[ws.getMonth()]} ${ws.getDate()} – ${MONTHS[we.getMonth()]} ${we.getDate()}, ${we.getFullYear()} (Sun–Sat)`;
    const showCancel = $('showCancelled').checked;
    const list = shiftsFor().filter(s => showCancel || group(s) !== 'cancelled');
    const todayKey = Core.dateKey(new Date());
    $('week').innerHTML = days.map(d => {
      const key = Core.dateKey(d); const next = new Date(d); next.setDate(d.getDate() + 1); const nextKey = Core.dateKey(next);
      const dayShifts = list.filter(s => s.start < nextKey + 'T00:00' && s.end > key + 'T00:00').sort((a, b) => (a.start < b.start ? -1 : 1));
      const cards = dayShifts.map(s => {
        const cont = s.start < key + 'T00:00';
        const who = st.tab === 'clients' ? cgName(s.caregiverId) : clName(s.clientId);
        const g = group(s);
        return `<button type="button" class="shift s-${g}" data-shift="${s.id}">
          <div class="t">${cont ? '(cont.) ' : ''}${fmtTime(s.start)}–${fmtTime(s.end)}${s.edited ? ' <span class="edited" title="Edited by team">●</span>' : ''}${st.conflicts.has(s.id) ? ' <span class="conf" title="Caregiver double-booked">⚠</span>' : ''}</div>
          <div>${esc(who)}</div><div class="muted">#${s.id} · ${esc(s.status)}</div></button>`;
      }).join('');
      return `<div class="day${key === todayKey ? ' today' : ''}"><h3>${DAYS[d.getDay()]} ${MONTHS[d.getMonth()]} ${d.getDate()}</h3>${cards || '<div class="muted">—</div>'}</div>`;
    }).join('');
  }
  const shiftWeek = n => { st.week = new Date(st.week); st.week.setDate(st.week.getDate() + 7 * n); renderWeek(); };
  $('prevWeek').addEventListener('click', () => shiftWeek(-1));
  $('nextWeek').addEventListener('click', () => shiftWeek(1));
  $('thisWeek').addEventListener('click', () => { st.week = Core.weekStartSunday(new Date()); renderWeek(); });
  $('showCancelled').addEventListener('change', renderWeek);
  $('week').addEventListener('click', e => { const b = e.target.closest('[data-shift]'); if (b) openEdit(Number(b.dataset.shift)); });

  /* ---------- Open shifts ---------- */
  function renderOpen() {
    const q = $('openSearch').value.trim().toLowerCase();
    const nowStamp = (() => { const d = new Date(); return `${Core.dateKey(d)}T${Core.pad(d.getHours())}:${Core.pad(d.getMinutes())}`; })();
    const rows = [...st.view.shifts.values()]
      .filter(s => s.caregiverId == null && group(s) !== 'cancelled')
      .filter(s => $('openPast').checked || s.end > nowStamp)
      .map(s => ({ s, c: st.baseline.clients.get(s.clientId) || {} }))
      .filter(({ s, c }) => !q || `${c.name} ${c.city} ${c.zip} ${fmtDate(s.start)} #${s.id}`.toLowerCase().includes(q))
      .sort((a, b) => (a.s.start < b.s.start ? -1 : 1));
    $('openCount').textContent = `${rows.length} open shift(s)`;
    $('openTable').innerHTML = `<thead><tr><th>Shift</th><th>When</th><th>Client</th><th>City</th><th>Phone</th><th>Status</th></tr></thead><tbody>` +
      rows.map(({ s, c }) => `<tr class="click" tabindex="0" data-shift="${s.id}"><td>#${s.id}${s.edited ? ' <span class="edited">●</span>' : ''}</td><td>${esc(fmtRange(s))}</td><td>${esc(c.name)}</td><td>${esc(c.city || '')}</td><td>${esc(c.mobile || c.home || '')}</td><td>${esc(s.status)}</td></tr>`).join('') + '</tbody>';
  }
  $('openSearch').addEventListener('input', renderOpen);
  $('openPast').addEventListener('change', renderOpen);
  $('openTable').addEventListener('click', e => { const r = e.target.closest('[data-shift]'); if (r) openEdit(Number(r.dataset.shift)); });
  $('openTable').addEventListener('keydown', e => { const r = e.target.closest('[data-shift]'); if (r && e.key === 'Enter') openEdit(Number(r.dataset.shift)); });

  /* ---------- Change log ---------- */
  function describe(c) {
    switch (c.action) {
      case 'assign': return `Assigned ${cgName(c.caregiverId)}`;
      case 'unassign': return 'Removed caregiver (now open)';
      case 'reschedule': return `Moved to ${fmtRange(c)}`;
      case 'cancel': return 'Cancelled unstaffed shift';
      case 'restore': return 'Restored cancelled shift';
    }
    return c.action;
  }
  function renderLog() {
    const rej = new Map(st.view.rejected.map(r => [r.change.changeId, r.reason]));
    const all = [...st.view.applied, ...st.view.rejected.map(r => r.change)].sort((a, b) => (a.ts < b.ts ? 1 : -1));
    $('logTable').innerHTML = `<thead><tr><th>When</th><th>By</th><th>Shift</th><th>Client</th><th>Change</th><th>Result</th></tr></thead><tbody>` +
      (all.map(c => { const s = st.baseline.shifts.get(c.shiftId);
        return `<tr class="click" data-shift="${esc(c.shiftId)}"><td>${esc(new Date(c.ts).toLocaleString())}</td><td>${esc(c.by || '')}</td><td>#${esc(c.shiftId)}</td><td>${esc(s ? clName(s.clientId) : '?')}</td><td>${esc(describe(c))}</td><td>${rej.has(c.changeId) ? `<span class="conf">Not applied: ${esc(rej.get(c.changeId))}</span>` : 'Applied'}</td></tr>`; }).join('')
        || '<tr><td colspan="6" class="muted">No team edits yet.</td></tr>') + '</tbody>';
  }
  $('logTable').addEventListener('click', e => { const r = e.target.closest('[data-shift]'); const id = r && Number(r.dataset.shift); if (id && st.baseline.shifts.has(id)) openEdit(id); });

  /* ---------- Edit dialog ---------- */
  function wouldConflict(shiftId, cgId, start, end) {
    if (cgId == null) return [];
    return [...st.view.shifts.values()].filter(o => o.id !== shiftId && o.caregiverId === cgId && group(o) !== 'cancelled' && o.start < end && o.end > start);
  }
  function checkWarn() {
    const s = st.view.shifts.get(st.editing); if (!s) return;
    const cg = $('editCaregiver').value ? Number($('editCaregiver').value) : null;
    const start = $('editStart').value, end = $('editEnd').value;
    const msgs = [];
    if (start && end && end <= start) msgs.push('End must be after start.');
    const hits = start && end ? wouldConflict(s.id, cg, start, end) : [];
    if (hits.length) msgs.push(`⚠ ${cgName(cg)} is already booked: ` + hits.map(o => `#${o.id} ${clName(o.clientId)} ${fmtRange(o)}`).join('; '));
    if (!canEdit()) msgs.push(GH.connected ? 'Editing is disabled because this CSV is not the team baseline.' : 'Connect GitHub to save edits.');
    $('editWarn').textContent = msgs.join(' ');
  }
  function openEdit(id) {
    const s = st.view.shifts.get(id); if (!s) return;
    st.editing = id;
    const c = st.baseline.clients.get(s.clientId) || {};
    const g = group(s);
    $('editTitle').textContent = `Shift #${s.id} · ${c.name || ''}`;
    $('editInfo').textContent = `${fmtRange(s)} · ${s.status} · ${[c.address, c.city].filter(Boolean).join(', ')}`;
    const cgs = [...st.baseline.caregivers.values()].sort((a, b) => a.name.localeCompare(b.name));
    $('editCaregiver').innerHTML = '<option value="">— Unassigned (open shift) —</option>' + cgs.map(x => `<option value="${x.id}" ${x.id === s.caregiverId ? 'selected' : ''}>${esc(x.name)} (CG${x.id})</option>`).join('');
    $('editStart').value = s.start; $('editEnd').value = s.end;
    const ed = canEdit(); const cancelled = g === 'cancelled';
    ['editCaregiver', 'editStart', 'editEnd'].forEach(k => { $(k).disabled = !ed || cancelled; });
    $('saveEdit').disabled = !ed || cancelled;
    $('cancelShiftBtn').hidden = cancelled; $('cancelShiftBtn').disabled = !ed || s.caregiverId != null;
    $('cancelShiftBtn').title = s.caregiverId != null ? 'Only unstaffed shifts can be cancelled. Unassign the caregiver first.' : '';
    $('restoreShiftBtn').hidden = !cancelled; $('restoreShiftBtn').disabled = !ed;
    const hist = st.view.history.get(id) || [];
    $('editHistory').innerHTML = `<li>Original: ${esc(fmtRange(st.baseline.shifts.get(id)))} · ${esc(cgName(st.baseline.shifts.get(id).caregiverId))} · ${esc(st.baseline.shifts.get(id).status)}</li>` +
      hist.map(h => `<li>${esc(new Date(h.ts).toLocaleString())}${h.by ? ' · ' + esc(h.by) : ''}: ${esc(describe(h))}</li>`).join('');
    checkWarn();
    $('editDlg').showModal();
  }
  ['editCaregiver', 'editStart', 'editEnd'].forEach(k => $(k).addEventListener('input', checkWarn));
  $('closeEdit').addEventListener('click', () => $('editDlg').close());

  function newChange(action, extra) {
    const rnd = crypto.getRandomValues(new Uint8Array(8));
    const c = { v: 1, changeId: [...rnd].map(b => b.toString(16).padStart(2, '0')).join(''), ts: new Date().toISOString(), baseline: st.tag, action, shiftId: st.editing, ...extra };
    if (GH.login) c.by = GH.login;
    const err = Core.validateChange(c, st.baseline);
    if (err) throw new Error('Change blocked by privacy/format check: ' + err);
    return c;
  }
  async function push(changes) {
    if (!changes.length) { $('editDlg').close(); return; }
    st.busy = true; $('saveEdit').disabled = true;
    try {
      for (const c of changes) { await GH.commitChange(c); st.changes.push(c); }
      recompute(); renderAll(); $('editDlg').close();
      status(`Saved ${changes.length} change(s) to shift #${changes[0].shiftId}.`);
      setTimeout(() => sync(true), 1500);
    } catch (err) { $('editWarn').textContent = 'Save failed: ' + err.message; $('saveEdit').disabled = false; }
    finally { st.busy = false; }
  }
  $('editForm').addEventListener('submit', async e => {
    e.preventDefault();
    if (!canEdit()) return;
    const s = st.view.shifts.get(st.editing);
    const cg = $('editCaregiver').value ? Number($('editCaregiver').value) : null;
    const start = $('editStart').value, end = $('editEnd').value;
    if (!start || !end || end <= start) { $('editWarn').textContent = 'End must be after start.'; return; }
    const hits = wouldConflict(s.id, cg, start, end);
    if (hits.length && !confirm(`${cgName(cg)} is already booked during this time. Save anyway?`)) return;
    try {
      const out = [];
      if (start !== s.start || end !== s.end) out.push(newChange('reschedule', { start, end }));
      if (cg !== s.caregiverId) out.push(cg == null ? newChange('unassign') : newChange('assign', { caregiverId: cg }));
      await push(out);
    } catch (err) { $('editWarn').textContent = err.message; }
  });
  $('cancelShiftBtn').addEventListener('click', async () => {
    if (!confirm(`Cancel unstaffed shift #${st.editing}?`)) return;
    try { await push([newChange('cancel')]); } catch (err) { $('editWarn').textContent = err.message; }
  });
  $('restoreShiftBtn').addEventListener('click', async () => {
    try { await push([newChange('restore')]); } catch (err) { $('editWarn').textContent = err.message; }
  });

  GH.loadConfig().then(updateChrome);
})();
