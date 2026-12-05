'use strict';

/**
 * The menu-bar strip. Its own page, like Sort Songs, so it shares no globals
 * with the card's scripts. It listens to the same channels as the card
 * (`state`, `cover`, `queue`) plus `strip-shape` and `strip-hover`. The
 * window is a fixed transparent box; the page tells Rust which part of it is
 * drawn (`strip_hot`).
 */

(() => {
const { invoke } = window.__TAURI__.core;
// This window's events only: the global `event.listen` also hears every
// `emit_to` meant for the card (see `bridge.js`).
const listen = (event, handler) => window.__TAURI__.window.getCurrentWindow().listen(event, handler);

const root = document.getElementById('strip');
const bar = document.getElementById('bar');
const artist = document.getElementById('artist');

let shape = { bar: 24, notch: 0, pinned: false };
let state = null;
let cover = '';
let queue = { items: [], current: null };
/** Queue artwork by video id, as `queue_art` replied: the card's bounded
 *  cache (shared/artcache.js), since this webview owns its own heap too.
 *  Read with `peek`, so insertion order stays the eviction order. */
const thumbs = window.shared.artCache();

let lastInk = '';

let posBase = 0;
let posAt = performance.now();

/** `[data-bind]` elements by name. The bound markup is static, so each
 *  lookup is made once: `render` runs on every state push. */
const bound = new Map();
const binds = (name) => {
  let list = bound.get(name);
  if (!list) {
    list = [...document.querySelectorAll(`[data-bind="${name}"]`)];
    bound.set(name, list);
  }
  return list;
};
const setText = (name, text) =>
  binds(name).forEach((el) => {
    if (el.textContent !== text) el.textContent = text;
  });

// The card's clock reading (shared/format.js): an hour-long local file reads
// 1:01:40 there, so it must not read 61:40 here.
const fmt = window.shared.formatTime;

function position() {
  if (!state) return 0;
  const duration = state.song?.songDuration || 0;
  const p = posBase + (state.isPlaying ? (performance.now() - posAt) / 1000 : 0);
  return duration ? Math.min(p, duration) : p;
}

// ------------------------------------------------------------------ state

function applyShape(next) {
  shape = next;
  root.classList.toggle('notched', shape.notch > 0);
  lastFit = '';
  document.documentElement.style.setProperty('--bar', `${shape.bar}px`);
  document.documentElement.style.setProperty('--notch', `${shape.notch}px`);
  render();
  if (shape.pinned) setOpen(true);
}

function applyState(next) {
  // Also on the first state: a cover that arrived before it was tinted at
  // the default strength.
  const tintChanged = next.tint !== state?.tint;
  // While a volume change settles, our own value beats the echoes still in
  // flight, which may land out of order (see the widget's `holdingVolume`).
  if (volumeControl.holding()) next = { ...next, volume: state.volume, muted: state.muted };
  // Whole-second pushes trail the real playhead by up to a second. Keep the
  // running estimate when a push is merely behind it on the same track.
  const predicted = position();
  const same = state && state.song?.videoId === next.song?.videoId && state.isPlaying === next.isPlaying;
  const drift = predicted - next.position;
  state = next;
  if (!(same && next.isPlaying && drift >= 0 && drift < 1.2)) {
    posBase = next.position;
    posAt = performance.now();
  }
  render();
  if (tintChanged) applyPalette();
}

async function applyCover(next) {
  cover = next || '';
  render();
  applyPalette();
}

// The washes differ between light and dark glass; follow an appearance switch
// as the card does. Cheap: the cover's sampling is cached in palette.js.
matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => applyPalette());

/** The cover's colours, by the card's own algorithm (`palette.js`) and its
 *  Cover tint setting: the accent, and the washes behind the open sheet,
 *  painted on the strip's own element by the card's painter. */
const paintPalette = window.shared.palettePainter({ extract: window.palette.extract, style: root.style });

function applyPalette() {
  return paintPalette(cover, state?.tint ?? 1);
}

function render() {
  const song = state?.song;
  root.classList.toggle('playing', !!state?.isPlaying);
  root.classList.toggle('empty', !song);
  root.classList.toggle('lyrics', !!state?.stripLyrics);
  applyLyricHeight();
  // Show lyrics turned on with the sheet open: draw what is held.
  drawLyrics();
  // The folded bar's text colour (Text colour in the right-click menu):
  // `auto`, `cover`, or a picked `#rrggbb`.
  const ink = state?.stripInk || 'auto';
  if (lastInk !== ink) {
    lastInk = ink;
    const picked = ink.startsWith('#');
    root.dataset.ink = picked ? 'picked' : ink;
    if (picked) root.style.setProperty('--ink', ink);
    else root.style.removeProperty('--ink');
  }

  const idle = state?.status === 'offline' ? 'Music is not running' : 'Nothing playing';
  setText('title', song?.title || idle);
  setText('artist', song?.artist || '');
  renderByline(song);
  // The artist view is about the track it was opened on, and needs a
  // connection. A queue read relabelling the same track's credit (romanised
  // names becoming linked ones) is not a reason to leave it.
  if (view === 'artist' && (state?.status === 'offline' || song?.videoId !== artistsFor)) showView('main');
  // The cover opens YouTube Music; a local file has nothing to open there.
  const local = state?.source === 'local';
  if (cover3.dataset.local !== String(local)) {
    cover3.dataset.local = String(local);
    cover3.title = local ? '' : 'Open YouTube Music';
  }

  binds('cover').forEach((img) => {
    if (cover) {
      if (img.getAttribute('src') !== cover) img.src = cover;
    } else {
      img.removeAttribute('src');
    }
  });
  const glyph = state?.isPlaying ? '#i-pause' : '#i-play';
  binds('ppIcon').forEach((use) => {
    if (use.getAttribute('href') !== glyph) use.setAttribute('href', glyph);
  });
  shuffleBtn.classList.toggle('lit', !!state?.shuffle);
  // Only ALL and ONE light it; NONE and a mode not yet known both read off.
  const repeat = (state?.repeat || '').toUpperCase();
  repeatBtn.classList.toggle('lit', repeat === 'ALL' || repeat === 'ONE');
  const loop = repeat === 'ONE' ? '#i-repeat-one' : '#i-repeat';
  if (repeatGlyph.getAttribute('href') !== loop) repeatGlyph.setAttribute('href', loop);
  const liked = (state?.like || '').toUpperCase() === 'LIKE';
  likeBtns.forEach((btn) => btn.classList.toggle('on', liked));

  // The artist shows only when the whole name fits. Measuring forces layout,
  // so only when the words or the shape changed, not on every state push.
  const fitKey = `${song?.title}\u0000${song?.artist}\u0000${shape.notch}`;
  if (fitKey !== lastFit) {
    lastFit = fitKey;
    bar.classList.remove('solo');
    if (!artist.textContent || artist.scrollWidth > artist.clientWidth + 1) bar.classList.add('solo');
  }

  tick();
}

let lastFit = '';
const hairline = bar.querySelector('.line b');
const likeBtns = [...document.querySelectorAll('.btn.like')];
let hairlinePx = -1;
/** The hairline's width, kept by an observer: reading it in `tick` forced a
 *  layout four times a second. */
let lineWidth = 0;
new ResizeObserver((entries) => {
  lineWidth = entries[entries.length - 1].contentRect.width;
  hairlinePx = -1; // the cached pixel is against the old width
  tick();
}).observe(hairline.parentElement);

/** Steady play moves the hairline at most this often. Every write is a frame
 *  the app draws, and WebKit keeps its display link running for about 200 ms
 *  after each: a pixel a second kept it running half the time. Folded, Rust
 *  sends the position every other second (`slow_ticks`), which this lets
 *  through. */
const HAIRLINE_MS = 1500;
let hairlineAt = 0;
let hairlinePos = 0; // the position, in seconds, last written

/**
 * Progress, written only when it would show: the hairline when it moves a
 * whole pixel (a jump, a pause or a new width at once; steady play every
 * `HAIRLINE_MS`), the sheet's bar and clock only while the sheet is open.
 * Each write is a style change the window server has to composite.
 */
function tick() {
  const duration = state?.song?.songDuration || 0;
  const p = position();
  const frac = duration ? Math.min(1, p / duration) : 0;
  const px = Math.round(frac * lineWidth);
  const now = performance.now();
  // A seek or a new track lands off where steady play would have got to.
  const jumped = Math.abs(p - hairlinePos - (now - hairlineAt) / 1000) > 1.5;
  const due = jumped || hairlinePx < 0 || !state?.isPlaying || now - hairlineAt >= HAIRLINE_MS;
  if (px !== hairlinePx && due) {
    hairlinePx = px;
    hairlineAt = now;
    hairlinePos = p;
    hairline.style.setProperty('--p', frac.toFixed(4));
  }
  if (!open) return;
  rollLyrics(p);
  sheetBar.style.setProperty('--p', frac.toFixed(4));
  setText('elapsed', fmt(p));
  setText('remaining', duration ? `-${fmt(duration - p)}` : '');
}

// ------------------------------------------------------------- neighbours

// The column beside the head is the whole queue in a small scroller: at rest
// it shows the tracks either side of the playing one (Previous, Up next);
// the wheel over it scrolls, and the column opens down over the controls to
// show up to four rows (`expanded`), folding back when the pointer leaves.
// The scroller is always laid out four rows tall and clipped to two at rest
// (`clip-path`, which also clips hit testing), so nothing changes layout.

const aroundScroll = document.getElementById('around-scroll');
/** Rows by queue position; the playing track's row is hidden (the head
 *  shows it), so a track change only moves `hidden` and the labels. */
let neighbourRows = [];
let neighbourKey = '';
/** The playing slot the column was last scrolled to. */
let neighbourAt = undefined;

function neighbourRow(track) {
  const row = document.createElement('button');
  row.type = 'button';
  row.className = 'neighbour';
  row.dataset.index = track.index;
  row.dataset.videoId = track.videoId;
  row.title = track.artist ? `${track.title} — ${track.artist}` : track.title;
  if (track.rating === 'DISLIKE') row.classList.add('disliked');
  const img = document.createElement('img');
  img.className = 'thumb';
  img.alt = '';
  const src = thumbs.peek(track.videoId);
  if (src) img.src = src;
  const words = document.createElement('span');
  words.className = 'words';
  const name = document.createElement('span');
  name.className = 'name';
  name.textContent = track.title;
  const where = document.createElement('span');
  where.className = 'where';
  words.append(name, where);
  row.append(img, words);
  return row;
}

/** The queue around the playing track. Rebuilt only when the rows
 *  themselves change (the queue view's key); otherwise only the playing
 *  row's place and the Previous / Up next labels move. */
function renderNeighbours() {
  const items = queue.items || [];
  const key = items.map((t) => `${t.index}:${t.videoId}:${t.rating || ''}:${t.title}:${t.artist}`).join('|');
  if (key !== neighbourKey) {
    neighbourKey = key;
    neighbourRows = items.map(neighbourRow);
    aroundScroll.replaceChildren(...neighbourRows);
    hovering = null;
    neighbourAt = undefined;
  }
  const at = queue.current;
  neighbourRows.forEach((row, i) => {
    const hidden = i === at;
    if (row.hidden !== hidden) row.hidden = hidden;
    const label = i === at - 1 ? 'Previous' : i === at + 1 ? 'Up next' : items[i].artist || '';
    const where = row.lastChild.lastChild;
    if (where.textContent !== label) where.textContent = label;
    row.classList.toggle('near', i === at - 1 || i === at + 1);
  });
  // A new track (or new rows) puts Previous back at the top.
  if (neighbourAt !== at) {
    neighbourAt = at;
    restNeighbours();
  }
  askForThumbs();
}

/** Scroll so Previous is the top row, Up next under it. */
function restNeighbours() {
  const at = queue.current;
  const prev = at != null ? neighbourRows[at - 1] : null;
  aroundScroll.scrollTop = prev ? prev.offsetTop : 0;
}

/** Neighbours asked for and not yet answered, so a queue change during the
 *  reply does not ask for the same rows again (see `queueArtPending`). */
const neighbourArtPending = new Set();
/** Rows whose art missed a reply rest until `queue-art-ready` or a while. */
const neighbourArtResting = new Map();

/** Artwork is request/reply: ask only for the rows in the scroller's view
 *  (all four, as the wheel opens it) that have none yet. */
function askForThumbs() {
  if (!open) return;
  const top = aroundScroll.scrollTop - 40;
  const bottom = aroundScroll.scrollTop + aroundScroll.clientHeight + 40;
  const now = performance.now();
  const ids = [];
  for (const row of neighbourRows) {
    if (row.hidden) continue;
    if (row.offsetTop > bottom) break;
    if (row.offsetTop + row.offsetHeight < top) continue;
    const id = row.dataset.videoId;
    if (row.firstChild.hasAttribute('src') || thumbs.has(id)) continue;
    if (neighbourArtPending.has(id) || (neighbourArtResting.get(id) ?? 0) > now) continue;
    ids.push(id);
  }
  if (!ids.length) {
    fillThumbs();
    return;
  }
  ids.forEach((id) => neighbourArtPending.add(id));
  invoke('queue_art', { ids, size: 128 })
    .then((reply) => {
      for (const id of ids) {
        const src = reply?.art?.[id];
        if (src) thumbs.set(id, src);
        else neighbourArtResting.set(id, performance.now() + QUEUE_ART_REST_MS);
      }
      fillThumbs();
    })
    .catch(() => {})
    .finally(() => ids.forEach((id) => neighbourArtPending.delete(id)));
}

/** Put art the cache holds on rows still without it. */
function fillThumbs() {
  for (const row of neighbourRows) {
    const img = row.firstChild;
    if (img.hasAttribute('src')) continue;
    const src = thumbs.peek(row.dataset.videoId);
    if (src) img.src = src;
  }
}

// Scroll events belong to the rendering steps a never-active window's page
// may skip, so while the column is open the rows in view are also rechecked
// on a timer, as the list views do.
let neighbourArtTimer = 0;
let collapseTimer = 0;

function expandNeighbours() {
  clearTimeout(collapseTimer);
  if (around.classList.contains('expanded')) return;
  around.classList.add('expanded');
  neighbourArtTimer = setInterval(askForThumbs, LIST_ART_CHECK_MS);
}

/** Fold back to two rows, Previous and Up next in view again. */
function collapseNeighbours() {
  clearTimeout(collapseTimer);
  clearInterval(neighbourArtTimer);
  if (!around.classList.contains('expanded')) return;
  around.classList.remove('expanded');
  restNeighbours();
}

aroundScroll.addEventListener('scroll', () => {
  askForThumbs();
  // Rows moved under a still pointer: highlight the one now beneath it.
  pointAt(pointer.x, pointer.y);
}, { passive: true });

function applyQueue(next) {
  queue = next || { items: [], current: null };
  // Keep only what the current queue can still show.
  const ids = new Set((queue.items || []).map((track) => track.videoId));
  for (const id of thumbs.keys()) if (!ids.has(id)) thumbs.drop(id);
  renderNeighbours();
  renderQueueList(false);
}

// Over a fullscreen app the bar is slid away (`strip-away`); nothing it
// would draw is on screen, so the hairline waits until it is back.
let away = false;

// The sheet's clock reads every second, looked at four times a second so it
// turns over on time. Folded, the hairline needs nothing between the `state`
// pushes, which tick it every other second, so the timer runs only while open.
let clockTimer = 0;
function runClock() {
  clearInterval(clockTimer);
  clockTimer = open && !away ? setInterval(() => state?.isPlaying && tick(), 250) : 0;
}

// --------------------------------------------------------------- hot area

const sheet = document.getElementById('sheet');
const sheetBar = sheet.querySelector('.track b');
let lastHot = '';

/**
 * Tell Rust which part of the fixed window is drawn: folded, the bar; open,
 * the sheet and the bar's row. Only that part counts as hovering. Read from
 * layout boxes, not `getBoundingClientRect`, which would include the sheet's
 * transform mid-animation.
 */
function reportHot() {
  const box = (el) => {
    const width = el.offsetWidth;
    return { x: (innerWidth - width) / 2, y: el.offsetTop, width, height: el.offsetHeight };
  };
  const boxes = open ? [box(bar), box(sheet)] : [box(bar)];
  // Open, a little slack, so brushing the edge or the shadow does not fold it.
  const slack = open ? 8 : 0;
  const left = Math.min(...boxes.map((b) => b.x)) - slack;
  const right = Math.max(...boxes.map((b) => b.x + b.width)) + slack;
  // While the lyrics are being resized, room for the tallest roll, so the
  // pointer stays on the sheet however fast it is dragged.
  const reach = gripDrag ? LYRIC_MAX_H - lyricHeight : 0;
  const bottom = Math.max(...boxes.map((b) => b.y + b.height)) + slack + reach;
  const hot = { x: Math.floor(left), y: 0, width: Math.ceil(right - left), height: Math.ceil(bottom) };
  const key = JSON.stringify(hot);
  if (key === lastHot) return;
  lastHot = key;
  invoke('strip_hot', { hot });
}

new ResizeObserver(reportHot).observe(bar);
new ResizeObserver(reportHot).observe(sheet);

// ------------------------------------------------------------- hover open

let open = false;
let hoverTimer = 0;

function setOpen(want) {
  clearTimeout(hoverTimer);
  hoverTimer = setTimeout(() => {
    if (open === want) return;
    open = want;
    // The sheet's clock stands still while folded; bring it up to date first.
    if (open) drawLyrics();
    if (open) tick();
    runClock();
    root.classList.toggle('open', open);
    // Open takes clicks and wants the queue; folded lets clicks through.
    invoke('strip_open', { open });
    if (open) {
      restNeighbours();
      askForThumbs();
      warmArtists();
    } else {
      endGrip();
      collapseNeighbours();
      // Back to the main view once the sheet has folded out of sight.
      setTimeout(() => {
        if (!open) showView('main');
      }, 300);
    }
    reportHot();
  }, want ? 30 : 160);
}

// The page hears no hover of its own (the app is never active); Rust watches
// the pointer and says when it enters or leaves the drawn part.
listen('strip-hover', ({ payload }) => {
  // Resizing the lyrics can carry the pointer past the sheet's edge.
  if (!payload && gripDrag) return;
  if (payload || !shape.pinned) setOpen(payload);
});

// ---------------------------------------------------------------- pointer

// WebKit's own hover reaches a never-active app's page late (about half a
// second), so over the open sheet Rust says where the pointer is
// (`strip-pointer`, every 40 ms while it moves) and the page highlights what
// is under it, and brightens the queue button while it is over the tracks
// either side.

const HOVERABLE = '.neighbour, .more, .btn, .row, .back, .play-all, .artist-link, .track, .lyric-line, .lyric-grip';
const around = document.getElementById('around');
let hovering = null;

/** Where Rust last said the pointer was, so a scroll under a still pointer
 *  can move the highlight to the row now beneath it. */
let pointer = { x: -1, y: -1 };

function pointAt(x, y) {
  pointer = { x, y };
  const under = x < 0 ? null : document.elementFromPoint(x, y);
  const target = under?.closest(HOVERABLE) ?? null;
  if (target !== hovering) {
    hovering?.classList.remove('hover');
    hovering = target;
    hovering?.classList.add('hover');
  }
  // The lyric grip shows only with the pointer close to it.
  const g = lyricGrip.getBoundingClientRect();
  const near = x >= 0 && y >= g.top - GRIP_NEAR && y <= g.bottom + 8 && x >= g.left && x <= g.right;
  if (lyricGrip.classList.contains('near') !== near) lyricGrip.classList.toggle('near', near);
  const overAround = !!under?.closest('.around');
  if (around.classList.contains('hovering') !== overAround) around.classList.toggle('hovering', overAround);
  // The open column folds back a moment after the pointer leaves it.
  if (around.classList.contains('expanded')) {
    clearTimeout(collapseTimer);
    if (!under?.closest('.around-scroll')) collapseTimer = setTimeout(collapseNeighbours, 250);
  }
}

listen('strip-pointer', ({ payload }) => {
  // WebKit may not pass a never-active window every drag move; Rust's
  // pointer reports keep a resize going as well.
  if (gripDrag && payload.y >= 0) dragGrip(payload.y);
  pointAt(payload.x, payload.y);
});

// Over a fullscreen app the bar slides away with the menu bar, and back.
listen('strip-away', ({ payload }) => {
  away = !!payload;
  root.classList.toggle('away', away);
  // Catch the hairline up on what it skipped while away.
  if (!away) tick();
  runClock();
});

// --------------------------------------------------------------- controls

const command = (name, payload = null) => invoke('command', { name, payload });

root.addEventListener('click', (event) => {
  const lyric = event.target.closest('.lyric-line');
  if (lyric && lyricSynced) {
    const seconds = Math.max(0, Number(lyric.dataset.time) - (state?.lyricsOffset || 0));
    // A click ends a scroll: the clicked line comes to the middle now, not
    // when the scroll's hold runs out. `tick` moves the roll only when the
    // line changes, so place it here too (the clicked line may be the one
    // already sung).
    endManual();
    posBase = seconds;
    posAt = performance.now();
    tick();
    placeLyrics(false);
    command('seek', { seconds });
    return;
  }
  const seek = event.target.closest('[data-seek]');
  if (seek) {
    const duration = state?.song?.songDuration || 0;
    const rect = seek.getBoundingClientRect();
    const seconds = duration * Math.min(1, Math.max(0, (event.clientX - rect.left) / rect.width));
    if (duration) {
      posBase = seconds;
      posAt = performance.now();
      tick();
      command('seek', { seconds });
    }
    return;
  }
  const row = event.target.closest('.neighbour');
  if (row) {
    invoke('play_queue_index', { index: Number(row.dataset.index), videoId: row.dataset.videoId });
    return;
  }
  if (event.target.closest('.record.lg .cover')) {
    if (state?.source !== 'local') invoke('open_app');
    return;
  }
  if (event.target.closest('.artist-link')) {
    openArtists();
    return;
  }
  if (event.target.closest('.more')) {
    openQueue();
    return;
  }
  if (event.target.closest('[data-view="playlists"]')) {
    openPlaylists();
    return;
  }
  if (event.target.closest('.back')) {
    showView('main');
    return;
  }
  const pick = event.target.closest('.list-scroll .row, .list-scroll .play-all');
  if (pick) {
    playFromList(pick);
    return;
  }
  const btn = event.target.closest('[data-cmd]');
  const name = btn?.dataset.cmd;
  if (!name || !state) return;
  // Optimistic, as the card is; the next push corrects it.
  if (name === 'togglePlay') {
    posBase = position();
    posAt = performance.now();
    state = { ...state, isPlaying: !state.isPlaying };
  }
  if (name === 'shuffle') state = { ...state, shuffle: !state.shuffle };
  // A press means "the other mode"; from a mode not yet known, the read-back
  // is the first honest answer (see the `repeat` command).
  if (name === 'repeat' && state.repeat) {
    state = { ...state, repeat: state.repeat.toUpperCase() === 'ALL' ? 'ONE' : 'ALL' };
  }
  render();
  command(name);
});

// Right-click: the heart dislikes, as on the card; anywhere else on the open
// sheet brings up the strip's menu.
root.addEventListener('contextmenu', (event) => {
  event.preventDefault();
  if (!open) return;
  if (event.target.closest('.btn.like')) command('dislike');
  else invoke('strip_menu');
});

// ------------------------------------------------------------------ views

// The open sheet is the main view, or a list in its place: playlists, or the
// artists on the track. The list keeps one height, so the window's fixed box
// always holds it.

const shuffleBtn = document.getElementById('shuffle');
const repeatBtn = document.getElementById('repeat');
const repeatGlyph = document.getElementById('repeat-glyph');
const byline = document.getElementById('byline');
const cover3 = sheet.querySelector('.record.lg .cover');
const mainView = sheet.querySelector('.view.main');
const listView = sheet.querySelector('.view.list');
const listTitle = document.getElementById('list-title');
const listScroll = document.getElementById('list-scroll');
let view = 'main';
/** Bumped on every view change, so a reply for a view that was left is
 *  dropped rather than drawn. */
let viewSeq = 0;

function showView(name, title = '') {
  viewSeq += 1;
  clearInterval(listArtTimer);
  if (name === 'playlists') listArtTimer = setInterval(playlists.loadArt, LIST_ART_CHECK_MS);
  if (name === 'queue') listArtTimer = setInterval(loadQueueArt, LIST_ART_CHECK_MS);
  if (view === name && name === 'main') return;
  view = name;
  mainView.hidden = name !== 'main';
  listView.hidden = name === 'main';
  listTitle.textContent = title;
  if (name === 'main') listScroll.replaceChildren();
}

let bylineKey = '';

/** "Artist · Album". On YouTube Music the whole credit is one link to the
 *  artist view; local credits have no page, so theirs is plain text. */
function renderByline(song) {
  const linked = (song?.artists || []).length > 0;
  const key = JSON.stringify([song?.artist, song?.album, (song?.artists || []).map((a) => a.id || a.query)]);
  if (key === bylineKey) return;
  bylineKey = key;
  const parts = [];
  if (song?.artist) {
    const credit = document.createElement('span');
    credit.textContent = song.artist;
    if (linked) {
      credit.className = 'artist-link';
      credit.title = 'Top songs';
    }
    parts.push(credit);
  }
  if (song?.album) parts.push(document.createTextNode(`${song.artist ? ' · ' : ''}${song.album}`));
  byline.replaceChildren(...parts);
  // New links while the pointer is on the sheet: warm them, as the card does.
  if (open) warmArtists();
}

const note = (text) => {
  const node = document.createElement('div');
  node.className = 'note';
  node.textContent = text;
  return node;
};

const group = (text) => {
  const node = document.createElement('div');
  node.className = 'group';
  node.textContent = text;
  return node;
};

/** The playing row: a band, and a badge over its cover. */
function markCurrent(row) {
  row.classList.add('current');
  const badge = document.createElement('span');
  badge.className = 'now';
  badge.innerHTML = '<i></i><i></i><i></i>';
  row.append(badge);
}

function unmarkCurrent(row) {
  row.classList.remove('current');
  row.querySelector('.now')?.remove();
}

/** A list row: a cover (or a folder tile), the title over a subtitle. */
function listRow({ kind, id, title, sub, art, current, disabled }) {
  const row = document.createElement('button');
  row.type = 'button';
  row.className = 'row';
  row.dataset.kind = kind;
  row.dataset.id = id;
  let lead;
  if (kind === 'folder') {
    lead = document.createElement('span');
    lead.className = 'tile';
    lead.innerHTML = '<svg><use href="#i-folder"/></svg>';
  } else {
    lead = document.createElement('img');
    lead.className = 'tile';
    lead.alt = '';
    if (art) lead.src = art;
  }
  const words = document.createElement('span');
  words.className = 'words';
  const t = document.createElement('span');
  t.className = 't';
  t.textContent = title;
  const s = document.createElement('span');
  s.className = 's';
  s.textContent = sub || '';
  words.append(t, s);
  row.append(lead, words);
  row.disabled = !!disabled;
  if (current) markCurrent(row);
  return row;
}

// ---- playlists: YouTube Music playlists and saved folders, as on the card.

/** The card's list (shared/lists.js), drawn as the sheet's rows and groups.
 *  Covers come from Rust, for the rows in view; an empty reply rests a
 *  minute here, where the card asks again at its next look. */
const PLAYLIST_ART_RETRY_MS = 60 * 1000;
const playlists = window.shared.playlistList({
  scroll: listScroll,
  row: '.row',
  ui: { head: group, note, row: listRow },
  fetchArt: (urls) => invoke('playlist_art', { urls }),
  retryMs: PLAYLIST_ART_RETRY_MS,
});
// Scroll events belong to the rendering steps a never-active window's page
// may skip, so while a list is up the rows in view are also rechecked on a
// timer, as the card's picker does. It asks for nothing already in flight.
const LIST_ART_CHECK_MS = 300;
let listArtTimer = 0;

async function openPlaylists() {
  showView('playlists', 'Playlists');
  const seq = viewSeq;
  listScroll.replaceChildren(note('Loading playlists…'));
  const data = await invoke('list_playlists').catch(() => null);
  if (seq !== viewSeq) return;
  playlists.render(data);
}

listScroll.addEventListener('scroll', () => {
  if (view === 'playlists') playlists.loadArt();
  if (view === 'queue') loadQueueArt();
}, { passive: true });

// ---- queue: every track, opened by the button beside the tracks either side.

let queueListKey = '';
/** Rows whose art missed a reply rest until `queue-art-ready` or a while. */
const queueArtResting = new Map();
const queueArtPending = new Set();
const QUEUE_ART_REST_MS = 5000;
const QUEUE_ART_BATCH = 48;

function openQueue() {
  showView('queue', 'Queue');
  queueListKey = '';
  renderQueueList(true);
}

/** Rebuilt only when the rows themselves change: titles and artists (a
 *  rename, a relabelled slot) and `rating` (a local like or dislike) are in
 *  the key. A track change only moves the current mark (`markQueueCurrent`),
 *  so a 500-row queue is not rebuilt on every song. */
function renderQueueList(first) {
  if (view !== 'queue') return;
  const items = queue.items || [];
  const key = items.map((t) => `${t.index}:${t.videoId}:${t.rating || ''}:${t.title}:${t.artist}`).join('|');
  if (key === queueListKey && !first) {
    markQueueCurrent(false);
    return;
  }
  const centre = first || !queueListKey;
  queueListKey = key;
  if (!items.length) {
    const offline = state?.status === 'offline';
    listScroll.replaceChildren(note(offline ? 'Music is not running.' : 'The queue is empty.'));
    queueListKey = '';
    return;
  }
  const keep = listScroll.scrollTop;
  const rows = items.map((track) => {
    const row = listRow({
      kind: 'queue',
      id: track.videoId,
      title: track.title,
      sub: track.artist,
      art: thumbs.peek(track.videoId),
    });
    row.dataset.index = track.index;
    if (track.rating === 'DISLIKE') row.classList.add('disliked');
    if (!thumbs.has(track.videoId)) row.querySelector('img').dataset.video = track.videoId;
    return row;
  });
  listScroll.replaceChildren(...rows);
  hovering = null;
  if (!centre) listScroll.scrollTop = keep;
  markQueueCurrent(centre);
  loadQueueArt();
}

/** Move the band and badge to the playing row. A local folder longer than
 *  the queue's 500 rows can be playing past the last one: then no row is
 *  marked, and the list opens at its end, nearest to it. */
function markQueueCurrent(centre) {
  const rows = listScroll.children;
  const at = queue.current;
  const target = at != null && at < rows.length ? rows[at] : null;
  const marked = listScroll.querySelector('.row.current');
  if (marked && marked !== target) unmarkCurrent(marked);
  if (target && !target.classList.contains('current')) markCurrent(target);
  if (!centre) return;
  if (target) target.scrollIntoView({ block: 'center' });
  else if (at != null) listScroll.scrollTop = listScroll.scrollHeight;
}

/** Queue artwork is request/reply, for the rows in view only. */
function loadQueueArt() {
  if (view !== 'queue') return;
  const top = listScroll.scrollTop - 60;
  const bottom = listScroll.scrollTop + listScroll.clientHeight + 60;
  const now = performance.now();
  const ids = [];
  for (const img of listScroll.querySelectorAll('img[data-video]')) {
    const row = img.closest('.row');
    // Rows are in order: nothing after the first one below the view is in it.
    if (row.offsetTop > bottom) break;
    if (row.offsetTop + row.offsetHeight < top) continue;
    const id = img.dataset.video;
    if (queueArtPending.has(id) || (queueArtResting.get(id) ?? 0) > now) continue;
    ids.push(id);
    if (ids.length >= QUEUE_ART_BATCH) break;
  }
  if (!ids.length) return;
  ids.forEach((id) => queueArtPending.add(id));
  invoke('queue_art', { ids, size: 128 })
    .then((reply) => {
      for (const id of ids) {
        const src = reply?.art?.[id];
        if (src) thumbs.set(id, src);
        else queueArtResting.set(id, performance.now() + QUEUE_ART_REST_MS);
      }
      for (const img of listScroll.querySelectorAll('img[data-video]')) {
        const src = thumbs.peek(img.dataset.video);
        if (src) {
          img.src = src;
          delete img.dataset.video;
        }
      }
    })
    .catch(() => {})
    .finally(() => ids.forEach((id) => queueArtPending.delete(id)));
}

// ---- artists: the Top songs of each artist on the track, as on the card.

/** The pages — kept replies, one section per artist filled in as each lands
 *  — are the card's (shared/lists.js); this side names the sheet's markup. */
const artistPages = window.shared.artistPages({
  fetch: (id, query) => invoke('artist_page', { id, query }),
  ui: {
    section: { head: 'section-head', name: 'section-name', playAll: 'play-all' },
    note,
    row: (song) =>
      listRow({
        kind: 'song',
        id: song.videoId,
        title: song.title,
        sub: song.subtitle,
        art: song.thumbnail,
        current: song.videoId === state?.song?.videoId,
      }),
  },
});

const songArtists = () => (state?.song?.artists || []).slice(0, artistPages.limit);

/** The sheet opening is the pointer resting on the strip: the cue the card
 *  takes to warm its artists, so a click draws them in the same frame. */
function warmArtists() {
  if (state?.status === 'connected') songArtists().forEach(artistPages.page);
}

/** The track the artist view was opened for. */
let artistsFor = null;

function openArtists() {
  const artists = songArtists();
  if (!artists.length) return;
  showView('artist', artists.map((artist) => artist.name).join(', '));
  artistsFor = state?.song?.videoId ?? null;
  const seq = viewSeq;
  artistPages.show(artists, {
    live: () => seq === viewSeq,
    draw: (sections) => listScroll.replaceChildren(...sections),
  });
}

/** One play at a time: a second click while one is starting would race it. */
let listPlaying = false;

async function playFromList(target) {
  if (target.disabled || listPlaying) return;
  const seq = viewSeq;
  listPlaying = true;
  target.classList.add('busy');
  const all = target.classList.contains('play-all');
  const kind = target.dataset.kind;
  let reply;
  try {
    if (all) reply = await invoke('play_playlist', { kind: 'youtube', id: target.dataset.id });
    else if (kind === 'song') reply = await invoke('play_result', { videoId: target.dataset.id });
    else if (kind === 'queue') {
      reply = await invoke('play_queue_index', { index: Number(target.dataset.index), videoId: target.dataset.id });
    }
    else reply = await invoke('play_playlist', { kind, id: target.dataset.id });
  } catch (err) {
    reply = { ok: false, error: String(err) };
  } finally {
    listPlaying = false;
  }
  if (seq !== viewSeq) return;
  target.classList.remove('busy');
  if (reply?.ok) {
    // The queue stays up to pick from; its current row follows the queue.
    if (kind !== 'queue') showView('main');
    else {
      // Move the mark now, as the card does; the next queue read confirms it.
      const marked = listScroll.querySelector('.row.current');
      if (marked !== target) {
        if (marked) unmarkCurrent(marked);
        markCurrent(target);
      }
    }
    return;
  }
  const sub = all ? null : target.querySelector('.s');
  if (sub) sub.textContent = reply?.error || 'Could not play that.';
}

// ----------------------------------------------------------------- wheel

// Over the open sheet (folded, the window lets everything through), the wheel
// does what it does on the widget: up and down change the volume, by the
// widget's rules. A sideways two-finger swipe skips, like swiping a
// notification away.

let peekTimer = 0;

/** The throttle (one send per 70 ms, the final value always sent), the echo
 *  hold and the wheel's carry are the card's (shared/volume.js); this side
 *  only writes the level into its state. Raising it unmutes, as there. */
const volumeControl = window.shared.volumeControl({
  apply: (volume) => {
    state = { ...state, volume, muted: state.muted && volume <= 0 };
  },
  volume: () => state.volume,
  send: (volume) => command('volume', { volume }),
});

/** Turn the progress row into the volume for a moment. */
const levelFill = document.getElementById('level-fill');
const levelText = document.getElementById('level');
const speaker = document.getElementById('speaker');

function peekVolume() {
  const level = state.muted ? 0 : state.volume;
  // On the fill alone: a property on the sheet would restyle everything in it,
  // and a trackpad sends this sixty times a second.
  levelFill.style.setProperty('--vol', (level / 100).toFixed(3));
  const text = String(Math.round(level));
  if (levelText.textContent !== text) levelText.textContent = text;
  const glyph = level > 0 ? '#i-volume' : '#i-muted';
  if (speaker.getAttribute('href') !== glyph) speaker.setAttribute('href', glyph);
  if (!sheet.classList.contains('showing-volume')) sheet.classList.add('showing-volume');
  clearTimeout(peekTimer);
  peekTimer = setTimeout(() => sheet.classList.remove('showing-volume'), 1100);
}

let swipe = 0;
let swipeAt = 0;
let wheelAt = 0;
root.addEventListener(
  'wheel',
  (event) => {
    if (!open || !state) return;
    // A list view scrolls on its own; neither volume nor skipping belongs there.
    if (view !== 'main') return;
    const sideways = Math.abs(event.deltaX) > Math.abs(event.deltaY);
    // Up and down over the queue column scroll it, opening it to four rows;
    // everywhere else on the sheet they change the volume.
    if (!sideways && event.target.closest('.around-scroll')) {
      expandNeighbours();
      return;
    }
    // Over the lyrics they scroll the lyrics, which pick up the song again
    // a few seconds after the last scroll.
    if (!sideways && event.target.closest('.lyric-roll')) {
      event.preventDefault();
      scrollLyrics(event.deltaY);
      return;
    }
    event.preventDefault();
    const now = performance.now();
    if (sideways) {
      // A pause between wheel events starts a new gesture.
      if (now - wheelAt > 150) swipe = 0;
      wheelAt = now;
      if (now - swipeAt < 700) return;
      swipe += event.deltaX;
      if (Math.abs(swipe) > 80) {
        command(swipe > 0 ? 'next' : 'previous');
        swipe = 0;
        swipeAt = now;
      }
      return;
    }
    if (state.status === 'offline') return;
    // The step, its carry between a trackpad's small deltas and the throttle
    // are the shared control's, as on the widget; a fresh gesture starts
    // from the level as heard.
    volumeControl.wheel(event.deltaY, state.muted ? 0 : state.volume);
    peekVolume();
  },
  { passive: false },
);

// ------------------------------------------------------------ lyric roll

// Show lyrics (`stripLyrics`, on `state`). Rust keeps the words current while
// the strip is up; folded, a `lyrics` event is only held, and drawn when the
// sheet next opens, and the roll moves only from the open sheet's clock, so a
// folded strip runs no lyrics code.

const lyricRoll = document.getElementById('lyric-roll');
const lyricList = document.getElementById('lyric-lines');
const lyricNote = document.getElementById('lyric-note');
const lyricGrip = document.getElementById('lyric-grip');
const LYRIC_ROW = 22;
// How far above the grip the pointer brings it into view, px.
const GRIP_NEAR = 24;
// The roll's height runs from one line to nine (`strip::LYRICS_HEIGHT`).
const LYRIC_MIN_H = LYRIC_ROW;
const LYRIC_MAX_H = LYRIC_ROW * 9;
// After a scroll, the roll picks the song up again this much later, as on
// the card (`LYRIC_MANUAL_MS` in lyrics.js).
const LYRIC_MANUAL_MS = 5000;
let lyricLines = [];
let lyricSynced = false;
let lyricActive = -2;
let lyricView = null; // the latest `lyrics` view
let lyricDrawn = null; // the one in the roll
let lyricHeight = 66; // as drawn; `state.stripLyricsHeight` is the saved one
let lyricY = 0; // the list's offset, px
let lyricManualTimer = 0;
let lyricManual = false;
let gripDrag = null; // { y, height } where the drag started

const LYRIC_NOTES = { idle: '', loading: 'Loading lyrics…', none: 'No lyrics for this song' };

function applyLyrics(view) {
  lyricView = view;
  drawLyrics();
}

/** The saved height, from `state`, unless a drag is under way. */
function applyLyricHeight() {
  const saved = state?.stripLyricsHeight;
  if (gripDrag || !saved || saved === lyricHeight) return;
  setLyricHeight(saved);
}

function setLyricHeight(height) {
  lyricHeight = Math.round(Math.min(LYRIC_MAX_H, Math.max(LYRIC_MIN_H, height)));
  lyricRoll.style.setProperty('--lyric-h', `${lyricHeight}px`);
  if (open && !lyricManual) placeLyrics(true);
}

/** Put the held view into the roll, if the sheet is open and shows it. */
function drawLyrics() {
  if (!open || !state?.stripLyrics || lyricDrawn === lyricView) return;
  const view = (lyricDrawn = lyricView);
  const lyrics = view?.lyrics;
  lyricLines = lyrics?.lines || [];
  lyricSynced = !!lyrics?.synced;
  lyricActive = -2;
  endManual();
  lyricList.replaceChildren(
    ...lyricLines.map((line) => {
      const row = document.createElement('button');
      row.type = 'button';
      row.className = 'lyric-line';
      row.dataset.time = line.time;
      row.textContent = line.text;
      return row;
    }),
  );
  lyricRoll.classList.toggle('unsynced', !!lyrics && !lyricSynced);
  lyricNote.textContent = lyrics ? '' : LYRIC_NOTES[view?.state] ?? '';
  if (lyricSynced) rollLyrics(position());
  else placeLyrics(true);
}

/** Index of the last line whose time has passed; -1 before the first. */
function lyricIndexAt(at) {
  let lo = 0;
  let hi = lyricLines.length - 1;
  let found = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (lyricLines[mid].time <= at) {
      found = mid;
      lo = mid + 1;
    } else hi = mid - 1;
  }
  return found;
}

/** How far the list can move: synced, the first and the last line can each
 *  reach the middle; unsynced, from the top to the end of the words. */
function lyricRange() {
  const n = lyricLines.length;
  if (lyricSynced) {
    const centre = (lyricHeight - LYRIC_ROW) / 2;
    return [centre - (n - 1) * LYRIC_ROW, centre];
  }
  return [Math.min(0, lyricHeight - n * LYRIC_ROW), 0];
}

function setLyricY(y) {
  const [lo, hi] = lyricRange();
  lyricY = Math.round(Math.min(hi, Math.max(lo, y)));
  lyricList.style.setProperty('--y', `${lyricY}px`);
}

/** Where the song is: the sung line in the middle (before the first cue,
 *  the opening line just below it), or the top of unsynced words. */
function placeLyrics(instant) {
  if (instant) lyricRoll.classList.add('manual');
  if (lyricSynced) {
    const centre = (lyricHeight - LYRIC_ROW) / 2;
    lyricList.style.setProperty('--y', `${(lyricY = centre - Math.max(lyricActive, -1) * LYRIC_ROW)}px`);
  } else setLyricY(0);
  if (instant) {
    void lyricList.offsetWidth;
    lyricRoll.classList.remove('manual');
  }
}

function rollLyrics(p) {
  if (!state?.stripLyrics || !lyricSynced || !lyricLines.length) return;
  const index = lyricIndexAt(p + (state?.lyricsOffset || 0));
  if (index === lyricActive) return;
  lyricList.children[lyricActive]?.classList.remove('active');
  lyricList.children[index]?.classList.add('active');
  lyricActive = index;
  // Left where the user scrolled it until that times out.
  if (!lyricManual) placeLyrics(false);
}

/** The wheel over the roll: the words follow the fingers, and the song takes
 *  over again `LYRIC_MANUAL_MS` after the last scroll. */
function scrollLyrics(deltaY) {
  if (!lyricLines.length) return;
  lyricManual = true;
  lyricRoll.classList.add('manual');
  setLyricY(lyricY - deltaY);
  clearTimeout(lyricManualTimer);
  lyricManualTimer = setTimeout(() => {
    endManual();
    if (open) placeLyrics(false);
  }, LYRIC_MANUAL_MS);
}

function endManual() {
  clearTimeout(lyricManualTimer);
  lyricManual = false;
  lyricRoll.classList.remove('manual');
}

// ------------------------------------------------------------ lyric grip

lyricGrip.addEventListener('pointerdown', (event) => {
  if (event.button !== 0) return;
  event.preventDefault();
  lyricGrip.setPointerCapture(event.pointerId);
  gripDrag = { y: event.clientY, height: lyricHeight };
  lyricGrip.classList.add('dragging');
  lastHot = '';
  reportHot();
});
lyricGrip.addEventListener('pointermove', (event) => {
  if (!gripDrag) return;
  if (!(event.buttons & 1)) return endGrip();
  dragGrip(event.clientY);
});
lyricGrip.addEventListener('pointerup', () => endGrip());
lyricGrip.addEventListener('pointercancel', () => endGrip());

function dragGrip(y) {
  setLyricHeight(gripDrag.height + y - gripDrag.y);
}

/** The drag is over: keep the height, and give back the hot area's room. */
function endGrip() {
  if (!gripDrag) return;
  gripDrag = null;
  lyricGrip.classList.remove('dragging');
  if (lyricHeight !== state?.stripLyricsHeight) invoke('strip_lyrics_height', { height: lyricHeight });
  lastHot = '';
  reportHot();
}

// ------------------------------------------------------------------- boot

// Listen first, and only then ask for the cold load: an event that landed
// between the reply and a listener's registration would be lost. Any live
// event heard before the reply is newer than it.
const heard = { state: false, cover: false, queue: false };
Promise.all([
  listen('state:strip', ({ payload }) => {
    heard.state = true;
    applyState(payload);
  }),
  listen('cover', ({ payload }) => {
    heard.cover = true;
    applyCover(payload);
  }),
  listen('queue', ({ payload }) => {
    heard.queue = true;
    applyQueue(payload);
  }),
  // Lookups that missed a `queue_art` reply have landed; ask again.
  listen('queue-art-ready', () => {
    queueArtResting.clear();
    neighbourArtPending.clear();
    neighbourArtResting.clear();
    askForThumbs();
    loadQueueArt();
  }),
  listen('strip-shape', ({ payload }) => applyShape(payload)),
  listen('lyrics', ({ payload }) => {
    heard.lyrics = true;
    applyLyrics(payload);
  }),
])
  .then(() => Promise.all([invoke('strip_shape'), invoke('widget_state')]))
  .then(([next, boot]) => {
    if (!heard.state) applyState(boot.state);
    if (!heard.cover) applyCover(boot.cover);
    if (!heard.queue) applyQueue(boot.queue);
    if (!heard.lyrics) applyLyrics(boot.lyrics);
    applyShape(next);
  });
})();
