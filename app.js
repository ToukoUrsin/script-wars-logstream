// LogStream 50K — virtualized log terminal (vanilla JS). Hard contract: document.querySelectorAll('.log-row').length <= 60.
import { createLogGenerator } from './generator.js';

const ROW_H = 22;            // px, fixed row height (must match --row in style.css)
const MAX_ROWS = 60;         // hard cap on .log-row elements, ever
const OVERSCAN = 6;          // extra rows above and below the visible window
const MAX_LOGS = 300000;     // memory ceiling for very long sessions
const TRIM_BY = 25000;       // logs dropped from the oldest end when the ceiling is reached
const LEVELS = ['INFO', 'WARN', 'ERROR', 'DEBUG'];

const $ = (id) => document.getElementById(id);
const viewport = $('viewport'), spacer = $('spacer'), rowsEl = $('rows');

// ---------- data ----------
let logs = [];                       // every kept log, oldest first: { id, ts, level, service, message, lc }
let filtered = [];                   // positions in logs[] that pass the level filter (ascending)
const counts = { INFO: 0, WARN: 0, ERROR: 0, DEBUG: 0 };
const levelOn = { INFO: true, WARN: true, ERROR: true, DEBUG: true };
let trimmed = 0;

let query = '', useRegex = false, matcher = null, highlighter = null, queryVersion = 0;
let matches = [];                    // indexes into filtered[] whose log matches the search
let current = -1;                    // index into matches[] of the selected match
let wrapped = '';                    // set when Next/Previous wrapped around the list

let pinned = true;                   // sticky auto-scroll to the newest log
let unseen = 0;                      // new filtered logs that arrived while not pinned
let incoming = [];                   // logs received since the last frame
let rateWindow = [];                 // arrival times for the logs/s stat
const errBuckets = new Array(60).fill(0);   // errors per 2 s, last 2 minutes
let bucketStart = 0;

// ---------- the pool: at most 60 row elements, created once, reused forever ----------
const pool = [];
function ensurePool(n) {
  n = Math.min(n, MAX_ROWS);
  while (pool.length < n) {
    const row = document.createElement('div');
    row.className = 'log-row';
    const t = document.createElement('span'); t.className = 't';
    const l = document.createElement('span'); l.className = 'l';
    const s = document.createElement('span'); s.className = 's';
    const m = document.createElement('span'); m.className = 'm';
    row.append(t, l, s, m);
    row._parts = { t, l, s, m };
    row._key = '';
    rowsEl.appendChild(row);
    pool.push(row);
  }
}

function pad(n, w) { const s = String(n); return s.length >= w ? s : '0'.repeat(w - s.length) + s; }
function fmtTime(ts) { const d = new Date(ts); return pad(d.getHours(), 2) + ':' + pad(d.getMinutes(), 2) + ':' + pad(d.getSeconds(), 2) + '.' + pad(d.getMilliseconds(), 3); }

// Write text into an element with search hits wrapped in <mark>, using text nodes only (no innerHTML, so no XSS).
function setHighlighted(el, text) {
  el.textContent = '';
  if (!highlighter) { el.textContent = text; return; }
  let last = 0;
  for (const [a, b] of highlighter(text)) {
    if (a > last) el.appendChild(document.createTextNode(text.slice(last, a)));
    const mk = document.createElement('mark');
    mk.textContent = text.slice(a, b);
    el.appendChild(mk);
    last = b;
  }
  if (last < text.length) el.appendChild(document.createTextNode(text.slice(last)));
}

// ---------- virtual window ----------
function getVisibleRange(scrollTop, viewportHeight, rowHeight, totalCount, overscan) {
  const start = Math.max(0, Math.floor(scrollTop / rowHeight) - overscan);
  const visibleCount = Math.min(Math.ceil(viewportHeight / rowHeight) + 1 + overscan * 2, MAX_ROWS);
  const end = Math.min(totalCount, start + visibleCount);
  return { start, end, offsetY: start * rowHeight, visibleCount };
}

let viewH = 0;
function render() {
  dirty = false;
  const total = filtered.length;
  spacer.style.height = total * ROW_H + 'px';
  viewH = viewport.clientHeight;
  const { start, end, offsetY, visibleCount } = getVisibleRange(viewport.scrollTop, viewH, ROW_H, total, OVERSCAN);
  ensurePool(visibleCount);
  rowsEl.style.transform = 'translateY(' + offsetY + 'px)';
  const curPos = current >= 0 ? matches[current] : -1;
  for (let k = 0; k < pool.length; k++) {
    const row = pool[k];
    const fpos = start + k;
    if (fpos >= end) { if (!row.hidden) { row.hidden = true; row._key = ''; } continue; }
    if (row.hidden) row.hidden = false;
    const log = logs[filtered[fpos]];
    const key = log.id + ':' + queryVersion;
    if (row._key !== key) {
      row._key = key;
      const p = row._parts;
      p.t.textContent = fmtTime(log.ts);
      p.l.textContent = log.level;
      row.dataset.level = log.level;
      setHighlighted(p.s, log.service);
      setHighlighted(p.m, log.message);
      row.title = log.message;
    }
    row.classList.toggle('current', fpos === curPos);
  }
  $('empty').hidden = total > 0 || !logs.length;
}

let dirty = true;                       // set when data, filters, search or scroll changed
let renderQueued = false;
function scheduleRender() {
  if (renderQueued) return;
  renderQueued = true;
  requestAnimationFrame(() => { renderQueued = false; render(); });
}

// ---------- scrolling: telling the user's scroll from our own ----------
let expectedTop = -1;                       // the scrollTop we set ourselves, -1 when none is pending
let lastUserTop = 0;                        // scrollTop after the last scroll (ours or the user's), to tell up from down
const maxScroll = () => Math.max(0, filtered.length * ROW_H - viewport.clientHeight);
function setScroll(top) {
  viewport.scrollTop = top;
  expectedTop = viewport.scrollTop;          // read back: the browser may round or clamp
  lastUserTop = expectedTop;                 // so the next user scroll is compared with where WE left the view
}
function unpin() {
  if (!pinned) return;
  pinned = false;
  unseen = 0;
  updateJump();
}
function pin() {
  pinned = true;
  unseen = 0;
  updateJump();
}
viewport.addEventListener('scroll', () => {
  const st = viewport.scrollTop;
  if (expectedTop >= 0 && Math.abs(st - expectedTop) <= 1) { expectedTop = -1; render(); return; }   // our own auto-scroll
  expectedTop = -1;
  const fromBottom = maxScroll() - st;
  const goingDown = st > lastUserTop;
  lastUserTop = st;
  // Back near the bottom while scrolling down: stick again. New rows keep moving the bottom (about 550 px/s)
  // while a smooth scroll or the End key is still animating, so "near" is a quarter of the viewport, not 1 px.
  if (!pinned && goingDown && !wheelUpAt(performance.now()) && fromBottom <= Math.max(ROW_H * 3, viewport.clientHeight / 4)) pin();
  else if (pinned && fromBottom > ROW_H) unpin();           // the user scrolled away from the bottom
  render();
}, { passive: true });
// Upward intent pauses auto-scroll immediately, before the scroll even happens.
let lastWheelUp = -1e9;
const wheelUpAt = (t) => t - lastWheelUp < 400;   // an upward wheel in the last 0.4 s: never re-pin during that gesture
viewport.addEventListener('wheel', (e) => { if (e.deltaY < 0) { lastWheelUp = performance.now(); unpin(); } }, { passive: true });
viewport.addEventListener('keydown', (e) => {
  if (['ArrowUp', 'PageUp', 'Home'].includes(e.key)) unpin();
  else if (e.key === 'End') { e.preventDefault(); pin(); setScroll(maxScroll()); render(); }   // End = back to the live tail
});
viewport.addEventListener('pointerdown', (e) => { if (e.offsetX > viewport.clientWidth) unpin(); });   // grabbing the scrollbar
let touchY = 0;
viewport.addEventListener('touchstart', (e) => { touchY = e.touches[0].clientY; }, { passive: true });
viewport.addEventListener('touchmove', (e) => { if (e.touches[0].clientY > touchY + 4) unpin(); }, { passive: true });

$('jumpBtn').addEventListener('click', () => { pin(); setScroll(maxScroll()); render(); viewport.focus({ preventScroll: true }); });
function updateJump() {
  $('jumpBtn').hidden = pinned || !filtered.length;
  $('newCount').textContent = unseen ? '(' + unseen.toLocaleString() + ' new)' : '';
}

// ---------- filtering ----------
let lastAnchorPos = -1;           // the log at the top of the screen before the list went empty
function rebuild(keepAnchor) {
  // remember which log is at the top of the screen so the view does not jump
  const anchorFpos = Math.floor(viewport.scrollTop / ROW_H);
  const anchorPos = filtered.length ? filtered[Math.min(anchorFpos, filtered.length - 1)] : lastAnchorPos;
  if (filtered.length) lastAnchorPos = anchorPos;
  filtered = [];
  for (let i = 0; i < logs.length; i++) if (levelOn[logs[i].level]) filtered.push(i);
  rebuildMatches();
  spacer.style.height = filtered.length * ROW_H + 'px';
  if (pinned || !keepAnchor || anchorPos < 0) setScroll(maxScroll());
  else setScroll(lowerBound(filtered, anchorPos) * ROW_H);
  render();
}
function lowerBound(arr, v) {
  let lo = 0, hi = arr.length;
  while (lo < hi) { const mid = (lo + hi) >> 1; if (arr[mid] < v) lo = mid + 1; else hi = mid; }
  return lo;
}
document.querySelectorAll('.lvl').forEach((btn) => btn.addEventListener('click', () => {
  const lv = btn.dataset.level;
  levelOn[lv] = !levelOn[lv];
  btn.setAttribute('aria-pressed', String(levelOn[lv]));
  rebuild(true);
  updateJump();
  updateStats(true);
}));

// ---------- search ----------
function buildMatcher(q, regex) {
  $('rxError').hidden = true;
  if (!q) return { test: null, hl: null };
  if (regex) {
    let re;
    try { re = new RegExp(q, 'i'); } catch (err) {
      $('rxError').textContent = 'Invalid regular expression: ' + err.message.replace(/^Invalid regular expression: /, '');
      $('rxError').hidden = false;
      return { test: null, hl: null, invalid: true };
    }
    const g = new RegExp(re.source, 'gi');
    return {
      test: (log) => re.test(log.message) || re.test(log.service),
      hl: (text) => {
        const out = [];
        g.lastIndex = 0;
        let m;
        while ((m = g.exec(text)) && out.length < 50) {
          if (m[0].length === 0) { g.lastIndex++; continue; }
          out.push([m.index, m.index + m[0].length]);
        }
        return out;
      },
    };
  }
  const needle = q.toLowerCase();
  return {
    test: (log) => log.lcs.includes(needle) || log.lcm.includes(needle),   // service and message lower-cased once at ingest
    hl: (text) => {
      const out = [];
      const hay = text.toLowerCase();
      let i = hay.indexOf(needle);
      while (i !== -1 && out.length < 50) { out.push([i, i + needle.length]); i = hay.indexOf(needle, i + needle.length); }
      return out;
    },
  };
}
function rebuildMatches() {
  matches = [];
  current = -1;
  wrapped = '';
  if (matcher) for (let f = 0; f < filtered.length; f++) if (matcher(logs[filtered[f]])) matches.push(f);
  updateMatchCount();
}
// A regex is tried first in a throw-away Web Worker on every kept log. If it does not finish in 1.5 s
// (catastrophic backtracking, e.g. (\w+\s?)+$x), the worker is killed and the pattern is refused,
// so one bad pattern can never freeze the page.
const WORKER_SRC = 'onmessage = (e) => { const re = new RegExp(e.data.src, "i"); let n = 0; for (const t of e.data.texts) if (re.test(t)) n++; postMessage(n); };';
let workerUrl = null;
let regexCheck = null;
function checkRegexSafe(src) {
  if (regexCheck) { regexCheck.worker.terminate(); regexCheck.resolve(null); regexCheck = null; }
  return new Promise((resolve) => {
    if (!workerUrl) workerUrl = URL.createObjectURL(new Blob([WORKER_SRC], { type: 'text/javascript' }));
    const worker = new Worker(workerUrl);
    const texts = new Array(logs.length);
    for (let i = 0; i < logs.length; i++) texts[i] = logs[i].service + '\n' + logs[i].message;
    const timer = setTimeout(() => { worker.terminate(); regexCheck = null; resolve(false); }, 1500);
    worker.onmessage = () => { clearTimeout(timer); worker.terminate(); regexCheck = null; resolve(true); };
    worker.onerror = () => { clearTimeout(timer); worker.terminate(); regexCheck = null; resolve(false); };
    regexCheck = { worker, resolve };
    worker.postMessage({ src, texts });
  });
}
let searchSeq = 0;
let searchPending = null;
function applySearch() {
  const p = applySearchNow();
  searchPending = p;
  p.finally(() => { if (searchPending === p) searchPending = null; });
  return p;
}
async function applySearchNow() {
  const seq = ++searchSeq;
  if (useRegex && query) {
    let ok = true, valid = true;
    try { new RegExp(query, 'i'); } catch { valid = false; }      // syntax errors are reported by buildMatcher below
    if (valid) ok = await checkRegexSafe(query);
    if (seq !== searchSeq) return;                                 // a newer search replaced this one
    if (ok === false) {
      matcher = null; highlighter = null; queryVersion++;
      rebuildMatches();
      $('rxError').textContent = 'This pattern is too slow (it backtracks without end), so it was not applied. Try a simpler one.';
      $('rxError').hidden = false;
      render();
      return;
    }
    if (ok === null) return;
  }
  const built = buildMatcher(query, useRegex);
  matcher = built.test;
  highlighter = built.hl;
  queryVersion++;
  rebuildMatches();
  render();
}
let searchTimer = 0;
$('q').addEventListener('input', () => {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(() => { query = $('q').value.trim(); applySearch(); }, 120);
  searchPending = searchPending || Promise.resolve();
});
$('rxBtn').addEventListener('click', () => {
  useRegex = !useRegex;
  $('rxBtn').setAttribute('aria-pressed', String(useRegex));
  applySearch();
});
$('searchForm').addEventListener('submit', (e) => e.preventDefault());
$('q').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') {
    e.preventDefault();
    clearTimeout(searchTimer);
    const dir = e.shiftKey ? -1 : 1;
    if ($('q').value.trim() !== query || searchPending) { query = $('q').value.trim(); applySearch().then(() => step(dir)); }   // wait for the new matches first
    else step(dir);
  }
  if (e.key === 'Escape') { $('q').value = ''; query = ''; applySearch(); }
});
$('nextBtn').addEventListener('click', () => step(1));
$('prevBtn').addEventListener('click', () => step(-1));

function step(dir) {
  if (!matches.length) { updateMatchCount(); return; }
  if (current === -1) {
    if (pinned) {
      // following the live tail: start at the newest match, then Previous walks back in time
      current = matches.length - 1;
    } else {
      // scrolled somewhere: the first match at/below (or above) the top of the screen
      const topF = Math.floor(viewport.scrollTop / ROW_H);
      const i = lowerBound(matches, topF);
      current = dir > 0 ? (i < matches.length ? i : 0) : (i - 1 >= 0 ? i - 1 : matches.length - 1);
    }
  } else {
    const next = current + dir;
    wrapped = next < 0 ? 'from the newest' : next >= matches.length ? 'from the oldest' : '';
    current = (next + matches.length) % matches.length;
  }
  goToMatch(current);
}
// Exact scrollTop: the match's position in filtered[] (not in logs[]) times the row height, centred.
function goToMatch(k) {
  const fpos = matches[k];
  unpin();
  const top = Math.max(0, Math.min(maxScroll(), fpos * ROW_H - (viewport.clientHeight - ROW_H) / 2));
  setScroll(top);
  updateMatchCount();
  render();
}
function updateMatchCount() {
  const el = $('matchCount');
  if (!query || !matcher) { el.textContent = ''; el.dataset.state = ''; }
  else if (!matches.length) { el.textContent = 'No matches'; el.dataset.state = 'none'; }
  else { el.textContent = (current >= 0 ? (current + 1).toLocaleString() + ' / ' : '') + matches.length.toLocaleString() + ' match' + (matches.length === 1 ? '' : 'es') + (wrapped && current >= 0 ? ' · wrapped ' + wrapped : ''); el.dataset.state = 'on'; }
  $('prevBtn').disabled = $('nextBtn').disabled = !matches.length;
}

// ---------- ingest ----------
function ingest(batch) {
  for (const log of batch) {
    log.lcs = log.service.toLowerCase();
    log.lcm = log.message.toLowerCase();
    logs.push(log);
    counts[log.level]++;
    if (levelOn[log.level]) {
      filtered.push(logs.length - 1);
      if (matcher && matcher(log)) matches.push(filtered.length - 1);
      if (!pinned) unseen++;
    }
  }
  if (logs.length > MAX_LOGS) trim();
}
function trim() {
  const drop = TRIM_BY;
  for (let i = 0; i < drop; i++) counts[logs[i].level]--;
  logs.splice(0, drop);
  trimmed += drop;
  const before = filtered.length;
  filtered = filtered.filter((p) => p >= drop).map((p) => p - drop);
  const removedRows = before - filtered.length;
  const keepCurrent = current >= 0 ? matches[current] - removedRows : -1;
  matches = [];
  if (matcher) for (let f = 0; f < filtered.length; f++) if (matcher(logs[filtered[f]])) matches.push(f);
  current = keepCurrent >= 0 ? lowerBound(matches, keepCurrent) : -1;
  if (current >= matches.length) current = -1;
  if (!pinned) setScroll(Math.max(0, viewport.scrollTop - removedRows * ROW_H));
  pool.forEach((r) => { r._key = ''; });
  updateMatchCount();
}

// ---------- frame loop: flush the stream once per frame ----------
let lastStats = 0;
function frame(now) {
  if (incoming.length) {
    const batch = incoming;
    incoming = [];
    ingest(batch);
    spacer.style.height = filtered.length * ROW_H + 'px';
    dirty = true;
    if (!pinned) updateJump();
    if (matcher) updateMatchCount();
  }
  if (pinned) {
    const target = maxScroll();
    const cur = viewport.scrollTop;
    if (target - cur > 1) { setScroll(target - cur > viewport.clientHeight ? target : cur + Math.max(3, (target - cur) * 0.5)); dirty = true; }   // glide to the bottom
  }
  if (dirty) render();
  if (now - lastStats > 250) { updateStats(); lastStats = now; }
  requestAnimationFrame(frame);
}

function onLogs(batch) {
  incoming.push(...batch);
  const t = performance.now();
  for (let i = 0; i < batch.length; i++) rateWindow.push(t);
  const nowB = Math.floor(Date.now() / 2000);
  if (!bucketStart) bucketStart = nowB;
  while (bucketStart < nowB) { errBuckets.shift(); errBuckets.push(0); bucketStart++; }
  for (const l of batch) if (l.level === 'ERROR') errBuckets[errBuckets.length - 1]++;
}

// ---------- stats & sparkline ----------
const fmt = (n) => n.toLocaleString();
function updateStats() {
  const t = performance.now();
  while (rateWindow.length && t - rateWindow[0] > 1000) rateWindow.shift();
  $('sTotal').textContent = fmt(logs.length) + (trimmed ? ' (+' + fmt(trimmed) + ' dropped)' : '');
  $('sFiltered').textContent = fmt(filtered.length);
  const nodes = document.querySelectorAll('.log-row').length;              // the contract: every .log-row element in the page
  const shown = document.querySelectorAll('.log-row:not([hidden])').length;
  $('sNodes').textContent = String(nodes);                   // = document.querySelectorAll('.log-row').length
  $('sCap').textContent = '≤ 60 · ' + shown + ' visible';
  $('sCap').title = 'Active DOM nodes: every .log-row element in the page (pool rows, including hidden spares). Cap: 60.';
  $('sCap').dataset.ok = String(nodes <= MAX_ROWS);
  $('sRate').textContent = (gen.running ? rateWindow.length : 0) + '/s';
  LEVELS.forEach((lv) => { document.querySelector('[data-count="' + lv + '"]').textContent = fmt(counts[lv]); });
  drawSpark();
}
const spark = $('spark');
const sctx = spark.getContext('2d');
function drawSpark() {
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  const w = spark.clientWidth || 240, h = spark.clientHeight || 40;
  if (spark.width !== Math.round(w * dpr)) { spark.width = Math.round(w * dpr); spark.height = Math.round(h * dpr); }
  sctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  sctx.clearRect(0, 0, w, h);
  const max = Math.max(4, ...errBuckets);
  const stepX = w / (errBuckets.length - 1);
  sctx.beginPath();
  errBuckets.forEach((v, i) => { const x = i * stepX, y = h - 3 - (v / max) * (h - 8); if (i) sctx.lineTo(x, y); else sctx.moveTo(x, y); });
  sctx.strokeStyle = '#ff5a5f';
  sctx.lineWidth = 1.6;
  sctx.stroke();
  sctx.lineTo(w, h); sctx.lineTo(0, h); sctx.closePath();
  sctx.fillStyle = 'rgba(255, 90, 95, .12)';
  sctx.fill();
}

// ---------- pause / resume ----------
const gen = createLogGenerator({ seed: 2026, initialCount: 50000, perSecond: 25 });
$('pauseBtn').addEventListener('click', () => {
  if (gen.running) {
    gen.stop();
    rateWindow = [];
    if (incoming.length) { const batch = incoming; incoming = []; ingest(batch); spacer.style.height = filtered.length * ROW_H + 'px'; dirty = true; }   // show what already arrived, then stop
  } else gen.start(onLogs);
  const live = gen.running;
  $('pauseBtn').setAttribute('aria-pressed', String(!live));
  $('pauseBtn').classList.toggle('paused', !live);
  $('pauseLabel').textContent = live ? 'Live · Pause' : 'Paused · Resume';
  updateStats();
});

// ---------- boot ----------
window.addEventListener('resize', () => { if (pinned) setScroll(maxScroll()); render(); });
window.addEventListener('pagehide', () => gen.stop());
window.addEventListener('pageshow', (e) => { if (e.persisted) location.reload(); });   // back/forward cache: restart cleanly
requestAnimationFrame(() => {
  setTimeout(() => {
    const initial = gen.bootstrap();
    ingest(initial);
    $('loading').hidden = true;
    render();
    setScroll(maxScroll());
    updateStats();
    gen.start(onLogs);
    requestAnimationFrame(frame);
  }, 0);
});
window.LogStream = { get logs() { return logs; }, get filtered() { return filtered; }, get matches() { return matches; }, get current() { return current; }, get pinned() { return pinned; }, ROW_H };
