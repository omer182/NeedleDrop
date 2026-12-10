import http from 'node:http';
import os from 'node:os';
import { readFileSync } from 'node:fs';
import { WebSocketServer } from 'ws';
import QRCode from 'qrcode';

// game rules: defaults, and the range the host may set them to in the lobby
const RULES = {
  win: { def: +process.env.WIN || 10, min: 3, max: 20 }, // cards won to win; the starting card doesn't count (tests use WIN=1)
  tokens: { def: 3, min: 0, max: 10 }, // steals per player per game; 0 = no stealing
  steal: { def: 15, min: 5, max: 60 }, // seconds the others get to steal after a placement
  place: { def: 30, min: 10, max: 60 }, // seconds the active player gets to lock in a spot (30 = one song preview)
  target: { def: +process.env.TARGET || 100, min: 50, max: 200 }, // Bullseye: points to win
  guess: { def: 20, min: 10, max: 40 }, // Bullseye: seconds everyone gets to pick a year
};
// game modes: 'timeline' = take turns dropping songs into your own timeline (steals and all);
// 'years' = Bullseye: everyone hears the song and picks its year at the same time, closer = more points
const MODES = ['timeline', 'years'];
// Bullseye points by how many years off the guess is: spot on 20, then every year closer is worth more, 15+ off nothing
const yearPoints = off => off == null ? 0 : [20, 16, 14, 12, 11, 10, 9, 8, 7, 6, 5, 4, 3, 2, 1][off] ?? 0;
// Bullseye double down: bet that you'll nail the exact year. Spot on: +10 on top; anything else: -5. A couple per game
const DOUBLE_DOWNS = 2, DD_WIN = 10, DD_LOSE = 5, BULL_BONUS = 5; // spot on: +5 more without a double down, +10 with one; a missed double down scores -5
const FINAL_REVEAL = 5500; // ms the last round's ruler shows before the winner screen
const YEAR_REVEAL = +process.env.YEAR_REVEAL || 7000; // ms the Bullseye reveal (pins on the ruler, then the summary) stays up
// which songs to deal: everything shuffled together, international hits (rock included), Israeli hits, or just rock
const MUSIC = ['mix', 'intl', 'he', 'rock'];
const MAX_PLAYERS = { timeline: 4, years: 8 }; // Timeline: everyone's timeline fits one TV screen. Bullseye only needs a row each
const STREAK = 3; // right answers in a row on your own turns that earn an extra steal
const defaults = () => ({ ...Object.fromEntries(Object.entries(RULES).map(([k, r]) => [k, r.def])), music: 'mix', mode: 'timeline' });
const isYears = room => room.settings.mode === 'years';
const PORT = process.env.PORT || 3000;
const load = (file, he) => JSON.parse(readFileSync(new URL(file, import.meta.url)))
  .map(([artist, title, year, id, country]) => ({ artist, title, year, he, id, country }));
const POOLS = { intl: load('./songs.json', false), he: load('./songs-he.json', true), rock: load('./songs-rock.json', false) };
const REVEAL = +process.env.REVEAL || 4000; // ms the turn summary stays up before the next song
const SUSPENSE = +process.env.SUSPENSE || 2200; // the drumroll clip's closing hit lands right on the answer // ms of drumroll before the answer when this card could win the game
const COUNTDOWN = +(process.env.COUNTDOWN ?? 4000); // ms of 3-2-1-go before the first song of a game
// a rock hit may also be in the international list: deal it once
const songKey = s => `${s.artist}|${s.title}`.toLowerCase().replace(/\s*\(.*?\)/g, '').replace(/[^\p{L}\p{N}|]+/gu, '');
const union = (...lists) => [...new Map(lists.flat().map(s => [songKey(s), s])).values()];
POOLS.intl = union(POOLS.intl, POOLS.rock);
POOLS.mix = union(POOLS.intl, POOLS.he);
// the years the Bullseye ruler covers: the deck's range, widened to whole 5 years
const spanOf = pool => [Math.floor(Math.min(...pool.map(s => s.year)) / 5) * 5, Math.ceil(Math.max(...pool.map(s => s.year)) / 5) * 5];
const SPAN = spanOf(POOLS.mix);
// shown in the corner of the menu and lobby: package version + the commit the image was built from
const VERSION = `v${JSON.parse(readFileSync(new URL('./package.json', import.meta.url))).version}${process.env.GIT_SHA ? ` · ${process.env.GIT_SHA.slice(0, 7)}` : ''}`;
const rooms = new Map();
const DRUMROLL = readFileSync(new URL('./drumroll.mp3', import.meta.url));
const sleep = ms => new Promise(r => setTimeout(r, ms));

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  if (url.pathname === '/qr') { // QR for the TV lobby: /qr?u=<invite link>
    const u = url.searchParams.get('u') ?? '';
    if (!/^https?:\/\//.test(u) || u.length > 300) { res.writeHead(400); return res.end(); }
    res.writeHead(200, { 'content-type': 'image/svg+xml' });
    return res.end(await QRCode.toString(u, { type: 'svg', margin: 2 }));
  }
  if (url.pathname === '/drumroll.mp3') { // match point drumroll (BigSoundBank, royalty free)
    res.writeHead(200, { 'content-type': 'audio/mpeg', 'cache-control': 'public, max-age=86400' });
    return res.end(DRUMROLL);
  }
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
  res.end(readFileSync(new URL('./index.html', import.meta.url), 'utf8').replace('__VERSION__', VERSION));
});
const wss = new WebSocketServer({ server, maxPayload: 4096 }); // game messages are tiny

const shuffle = a => {
  for (let i = a.length - 1; i > 0; i--) {
    const j = (Math.random() * (i + 1)) | 0;
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
};

// 30s preview + cover art from the iTunes Search API (free, no key). Cached on the song object, which every room shares.
// Returns the song, null if iTunes has no preview for it, or undefined if iTunes couldn't be reached (try again later).
// Israeli songs are pinned to a hand-checked iTunes track id (the Israeli store, where names come back in English and
// a plain search often finds a later compilation), so they're fetched by id instead of searched.
async function withPreview(song) {
  if (song.preview === undefined) {
    const country = song.country ?? (song.he ? 'IL' : 'US');
    const q = song.id ? new URLSearchParams({ id: song.id, country })
      : new URLSearchParams({ term: `${song.artist} ${song.title}`, entity: 'song', limit: '10', country });
    const res = await fetch(`https://itunes.apple.com/${song.id ? 'lookup' : 'search'}?${q}`, { signal: AbortSignal.timeout(8000) }).catch(() => null);
    if (!res?.ok) return undefined; // rate-limited / offline: don't cache
    const { results = [] } = await res.json().catch(() => ({}));
    const artist = song.artist.toLowerCase();
    const hit = results.find(r => r.previewUrl && (song.id || r.artistName.toLowerCase().includes(artist)));
    song.preview = hit?.previewUrl ?? null;
    song.art = hit?.artworkUrl100?.replace('100x100', '600x600');
  }
  return song.preview ? song : null;
}

// take the next playable song off the deck, skipping songs whose year is in `avoid` (the active player's timeline,
// so a drop is never a tie). If every song left clashes, any song will do. iTunes hiccups are retried, not dealt away.
async function draw(room, avoid = new Set()) {
  let fails = 0;
  while (room.deck.length) {
    const deck = room.deck;
    let i = deck.findLastIndex(s => !avoid.has(s.year) && s.preview !== null);
    if (i < 0) i = deck.findLastIndex(s => s.preview !== null);
    if (i < 0) return null;
    const candidate = deck[i];
    const song = await withPreview(candidate);
    if (song === undefined) {
      if (++fails > 6) return null;
      await sleep(1000 * fails);
      continue;
    }
    if (deck.includes(candidate)) deck.splice(deck.indexOf(candidate), 1);
    if (song) return song;
  }
  return null;
}

const REACTS = ['fire', 'heart', 'rock', 'skull', 'angry'];

// clamp whatever the host asked for into the allowed rules
function applySettings(room, m) {
  for (const [k, r] of Object.entries(RULES)) if (Number.isFinite(m[k])) room.settings[k] = Math.max(r.min, Math.min(r.max, Math.round(m[k])));
  if (MUSIC.includes(m.music)) room.settings.music = m.music;
  if (MODES.includes(m.mode) && room.players.length <= MAX_PLAYERS[m.mode]) room.settings.mode = m.mode; // can't squeeze 8 players into Timeline
}

function newRoom() {
  let code;
  do code = Array.from({ length: 4 }, () => 'ABCDEFGHJKLMNPQRSTUVWXYZ'[(Math.random() * 24) | 0]).join('');
  while (rooms.has(code));
  const room = { code, players: [], phase: 'lobby', turn: 0, settings: defaults() };
  rooms.set(code, room);
  return room;
}

function broadcast(room) {
  const { code, phase, turn, current, result, guess } = room;
  const players = room.players.map(p => ({
    name: p.name, avatar: p.avatar, cards: p.cards, score: score(p), tokens: p.tokens, streak: p.streak ?? 0, online: p.ws.readyState === 1, acted: !!room.acted?.has(p), ready: !!room.votes?.has(p), dd: p.dd ?? 0, doubled: !!room.yguess?.get(p)?.dd,
  }));
  const hidden = phase === 'guess' || phase === 'steal'; // hide the answer until resolved
  const cur = current && (hidden ? { preview: current.preview } : current);
  const steals = room.steals?.map(s => ({ name: s.player.name, index: s.index }));
  const stealLeft = phase === 'steal' ? room.stealEnds - Date.now() : 0;
  const placeLeft = phase === 'guess' ? room.placeEnds - Date.now() : 0; // Bullseye: time left to pick a year
  const revealLeft = phase === 'reveal' ? room.revealEnds - Date.now() : 0;
  const startLeft = phase === 'loading' ? Math.max(0, (room.startEnds ?? 0) - Date.now()) : 0;
  const suspenseLeft = phase === 'reveal' || phase === 'over' ? Math.max(0, (room.suspenseEnds ?? 0) - Date.now()) : 0;
  const matchPoint = suspenseLeft ? room.matchPoint : null;
  const win = isYears(room) ? room.settings.target : room.settings.win;
  const msg = { code, phase, turn, win, mode: room.settings.mode, span: room.span ?? SPAN, settings: room.settings, players, current: cur, result, guess, steals, stealLeft, placeLeft, revealLeft, startLeft, suspenseLeft, matchPoint, tv: !!room.screens };
  room.players.forEach((p, you) => p.ws.readyState === 1 && p.ws.send(JSON.stringify({ ...msg, you })));
  for (const s of room.screens ?? []) if (s.readyState === 1) s.send(JSON.stringify({ ...msg, you: -1 })); // TV = watcher, not a player
}

// someone leaves (or is removed for being offline too long): fix up the turn and carry on without them
function removePlayer(r, leaver, kicked) {
  const i = r.players.indexOf(leaver), wasTurn = i === r.turn;
  if (i < 0) return;
  r.players.splice(i, 1);
  r.votes?.delete(leaver); r.acted?.delete(leaver);
  if (kicked) {
    (r.kicked ??= new Set()).add(leaver.id); // if their phone comes back, it's told why it's out
    const msg = JSON.stringify({ gone: { name: leaver.name, avatar: leaver.avatar } });
    for (const ws of [...r.players.map(p => p.ws), ...(r.screens ?? [])]) if (ws.readyState === 1) ws.send(msg);
  }
  // the host walked out: the room closes for everyone. In TV mode the TV owns the room, and a host who just
  // dropped off doesn't end everyone's game either: in both cases the next phone becomes host instead.
  if (!r.players.length && !r.screens) return closeRoom(r, { by: leaver.name, avatar: leaver.avatar });
  if (!r.screens && !kicked && i === 0) return closeRoom(r, { by: leaver.name, avatar: leaver.avatar });
  if (!r.players.length) { clearTimeout(r.timer); r.phase = 'lobby'; r.votes = new Set(); return broadcast(r); } // TV waits for new players
  if (r.phase === 'lobby') return broadcast(r);
  if (isYears(r)) { // nobody has a turn: just carry on without them
    if (r.players.length < 2 && r.phase !== 'over') { clearTimeout(r.timer); r.phase = 'lobby'; r.votes = new Set(); return broadcast(r); }
    if (r.phase === 'guess' && allGuessed(r)) return resolveYears(r);
    return broadcast(r);
  }
  const n = r.players.length;
  // keep the turn pointing at the same player; in reveal, 'next' will step forward from here
  if (i < r.turn || (wasTurn && r.phase === 'reveal')) r.turn = (r.turn - 1 + n) % n;
  r.turn %= n;
  if (n < 2) { clearTimeout(r.timer); r.phase = 'lobby'; r.votes = new Set(); return broadcast(r); } // alone: back to the lobby to invite more
  if (wasTurn && (r.phase === 'guess' || r.phase === 'steal')) { clearTimeout(r.timer); return nextSong(r); } // their song is dropped
  if (r.phase === 'steal' && allActed(r)) return resolve(r);
  broadcast(r);
}

function closeRoom(r, closed) {
  clearTimeout(r.timer);
  r.run = (r.run ?? 0) + 1; // stop any song lookup still running for it
  rooms.delete(r.code);
  const msg = JSON.stringify({ closed });
  for (const ws of [...r.players.map(p => p.ws), ...(r.screens ?? [])]) if (ws.readyState === 1) ws.send(msg);
  r.players = [];
  r.screens?.clear();
}

const online = p => p.ws.readyState === 1;
// points = cards won; the dealt starting card doesn't count
// Bullseye: points from year guesses instead
const score = p => p.points ?? Math.max(0, p.cards.length - (p.base ?? 0));
// icons already in a room: each player's icon is theirs alone
const takenIcons = (r, except) => r.players.filter(q => q !== except).map(q => q.avatar).filter(Boolean);
// everyone who could still steal has stolen or passed
const allActed = room => room.players.every((p, i) => i === room.turn || room.acted.has(p) || !p.tokens || !online(p));

function resolve(room) {
  if (room.phase !== 'steal') return;
  clearTimeout(room.timer);
  const active = room.players[room.turn], song = room.current, y = song.year;
  // match point: the guesser or a stealer is one card from winning. Every screen holds the answer for a drumroll first
  // (win or not, so the pause itself gives nothing away)
  const onMatch = [...new Set([room.guess != null && active, ...room.steals.map(s => s.player)])].filter(p => p && score(p) === room.settings.win - 1);
  room.suspenseEnds = onMatch.length ? Date.now() + SUSPENSE : 0;
  room.matchPoint = onMatch.map(p => p.name);
  const fits = (cards, i) => (i === 0 || cards[i - 1].year <= y) && (i === cards.length || y <= cards[i].year);
  const ok = room.guess != null && fits(active.cards, room.guess); // null = ran out of time
  // for the turn summary: every steal attempt and whether its spot was right
  const stealers = room.steals.map(s => ({ name: s.player.name, ok: fits(active.cards, s.index) }));
  // first stealer (in order of stealing) with a correct spot takes the card into their own timeline
  const thief = !ok && room.steals.find(s => fits(active.cards, s.index))?.player;
  if (ok) active.cards.splice(room.guess, 0, song);
  if (thief) {
    const i = thief.cards.findIndex(c => c.year > y);
    thief.cards.splice(i < 0 ? thief.cards.length : i, 0, song);
    thief.tokens++; // a steal that lands gives the steal back: only missed steals cost you
  }
  // STREAK right in a row on your own turns earns a steal (when stealing is on)
  active.streak = ok ? (active.streak ?? 0) + 1 : 0;
  const bonus = ok && active.streak >= STREAK && room.settings.tokens > 0;
  if (bonus) { active.tokens++; active.streak = 0; }
  room.result = { ok, index: room.guess, thief: thief?.name ?? null, player: active.name, stealers, timeout: room.guess == null, bonus };
  const won = room.players.some(p => score(p) >= room.settings.win);
  // a winning card skips the round summary: right after the drumroll, the winner screen (the song keeps playing)
  room.phase = won ? 'over' : 'reveal';
  if (!won) {
    const run = room.run;
    const hold = REVEAL + (room.suspenseEnds ? SUSPENSE : 0);
    room.revealEnds = Date.now() + hold;
    room.timer = setTimeout(() => room.phase === 'reveal' && room.run === run && advance(room), hold);
    // look up the next player's song while the summary shows, so it starts the moment the summary ends
    const next = room.players[(room.turn + 1) % room.players.length];
    const pre = room.prefetch = { player: next, song: draw(room, new Set(next.cards.map(c => c.year))) };
    // screens download the next clip while the summary shows, so it starts the moment its turn does
    pre.song.then(song => {
      if (!song?.preview || room.prefetch !== pre) return;
      const msg = JSON.stringify({ preload: song.preview });
      for (const ws of [...room.players.map(p => p.ws), ...(room.screens ?? [])]) if (ws.readyState === 1) ws.send(msg);
    });
  }
  broadcast(room);
}

// Bullseye: everyone has picked a year (or time's up). Score each guess by how far off it is.
const allGuessed = room => room.players.every(p => room.acted.has(p) || !online(p));
function resolveYears(room) {
  if (room.phase !== 'guess') return;
  clearTimeout(room.timer);
  const y = room.current.year, target = room.settings.target;
  // who could cross the line with this song (before scoring it)
  const onMatch = room.players.filter(p => room.yguess.has(p) && score(p) + yearPoints(0) + (room.yguess.get(p).dd ? DD_WIN : BULL_BONUS) >= target);
  const guesses = room.players.map(p => {
    const g = room.yguess.get(p), off = g ? Math.abs(g.year - y) : null;
    const pts = off == null ? 0 : off === 0 ? yearPoints(0) + (g.dd ? DD_WIN : BULL_BONUS) : g.dd ? -DD_LOSE : yearPoints(off);
    p.points = Math.max(0, (p.points ?? 0) + pts); // a lost double down can't take you below zero
    p.streak = off != null && off <= 2 ? (p.streak ?? 0) + 1 : 0;
    return { name: p.name, year: g?.year ?? null, off, pts, ms: g?.ms ?? null, dd: !!g?.dd };
  });
  const won = room.players.some(p => score(p) >= target);
  // the drumroll only plays for the round that actually ends the game: being near the line every round got old fast
  room.suspenseEnds = won ? Date.now() + SUSPENSE : 0;
  room.matchPoint = won ? onMatch.map(p => p.name) : [];
  room.result = { mode: 'years', year: y, guesses, final: won };
  // the last round still gets its ruler, pins and points; then the winner screen
  room.phase = 'reveal';
  if (won) {
    const run = room.run, hold = FINAL_REVEAL + SUSPENSE;
    room.revealEnds = Date.now() + hold;
    room.timer = setTimeout(() => { if (room.phase === 'reveal' && room.run === run) { room.phase = 'over'; broadcast(room); } }, hold);
  } else {
    const run = room.run, hold = YEAR_REVEAL;
    room.revealEnds = Date.now() + hold;
    room.timer = setTimeout(() => room.phase === 'reveal' && room.run === run && advance(room), hold);
    const pre = room.prefetch = { player: null, song: draw(room) };
    pre.song.then(song => {
      if (!song?.preview || room.prefetch !== pre) return;
      const msg = JSON.stringify({ preload: song.preview });
      for (const ws of [...room.players.map(p => p.ws), ...(room.screens ?? [])]) if (ws.readyState === 1) ws.send(msg);
    });
  }
  broadcast(room);
}

function advance(room) {
  // the round is over: now take out whoever has been gone too long (never in the middle of a turn)
  for (const p of room.players.filter(p => p.drop && !online(p))) {
    removePlayer(room, p, true);
    if (room.phase !== 'reveal') return; // closed, or too few left: back to the lobby
  }
  room.turn = (room.turn + 1) % room.players.length;
  nextSong(room);
}

// song lookups are async: `run` changes whenever the room moves on (new song, new game, room closed),
// so a lookup that finishes late doesn't overwrite the newer state
async function nextSong(room) {
  const run = room.run = (room.run ?? 0) + 1;
  clearTimeout(room.timer);
  room.current = room.result = room.guess = null;
  room.steals = [];
  room.acted = new Set();
  room.yguess = new Map();
  room.phase = 'loading';
  broadcast(room);
  const active = room.players[room.turn], pre = room.prefetch;
  room.prefetch = null;
  const years = isYears(room);
  let song = pre && (years || pre.player === active) ? await pre.song : undefined; // players may have left meanwhile: then draw fresh
  if (song === undefined) song = await draw(room, years ? undefined : new Set(active?.cards.map(c => c.year)));
  if (room.run !== run || room.phase !== 'loading') return;
  const wait = (room.startEnds ?? 0) - Date.now(); // a new game: the first song waits for the countdown to finish
  if (wait > 0) await new Promise(r => setTimeout(r, wait));
  if (room.run !== run || room.phase !== 'loading') return;
  room.current = song;
  room.phase = song ? 'guess' : 'over'; // deck ran out: most cards wins
  if (song) { // the active player has `place` seconds (Bullseye: everyone has `guess`); a second of grace covers the network
    const secs = years ? room.settings.guess : room.settings.place;
    room.placeEnds = Date.now() + secs * 1000;
    room.timer = setTimeout(() => room.phase === 'guess' && room.run === run && (years ? resolveYears(room) : place(room, null)), secs * 1000 + 1000);
  }
  broadcast(room);
}

// lock in the active player's spot (null = time ran out: a miss) and open the steal window
function place(room, index) {
  clearTimeout(room.timer);
  room.guess = index;
  room.phase = 'steal';
  if (allActed(room)) return resolve(room); // nobody can steal (solo, out of tokens, offline)
  const ms = room.settings.steal * 1000;
  room.stealEnds = Date.now() + ms;
  room.timer = setTimeout(() => resolve(room), ms);
  broadcast(room);
}

// starting cards also need cover art, so look them up like any other song
async function startGame(room) {
  const run = room.run = (room.run ?? 0) + 1;
  Object.assign(room, { votes: new Set(), phase: 'loading', turn: process.env.FIRST ? +process.env.FIRST % room.players.length : Math.random() * room.players.length | 0, current: null, result: null, guess: null, steals: [], acted: new Set(), prefetch: null });
  // turn above: a random player goes first, so joining first is no head start (tests pin it with FIRST)
  room.startEnds = Date.now() + COUNTDOWN; // everyone sees the same 3-2-1 while the cards are dealt
  room.deck = shuffle([...POOLS[room.settings.music]]);
  room.span = spanOf(POOLS[room.settings.music]);
  const years = isYears(room);
  for (const p of room.players) { p.cards = []; p.base = 0; p.tokens = years ? 0 : room.settings.tokens; p.streak = 0; p.points = years ? 0 : undefined; p.dd = years ? DOUBLE_DOWNS : 0; }
  broadcast(room);
  if (years) return nextSong(room); // no starting cards: nobody has a timeline
  for (const p of [...room.players]) {
    const s = await draw(room);
    if (room.run !== run) return;
    p.cards = s ? [s] : [];
    p.base = p.cards.length; // the starting card anchors the timeline but isn't a point
  }
  if (room.phase === 'loading') nextSong(room);
}

// heartbeat: phones and the tunnel drop sockets silently. Ping every 15s; whoever misses one is cut, and the
// 'close' below tells everyone else they went offline. Clients also ping us so idle proxies keep the socket open.
setInterval(() => {
  for (const ws of wss.clients) {
    if (!ws.alive) { ws.terminate(); continue; }
    ws.alive = false;
    ws.ping();
  }
}, 15000);

// housekeeping every 5s:
// - a player has been offline for 20s (phone died, walked off) while someone else is still here: they're out.
//   Never mid-turn: in a game they're flagged and removed when the round ends (see advance); in the lobby or on
//   the winner screen right away. If everyone dropped (wifi blip, server restart) nobody is removed: they'll be back.
// - nobody has been connected to a room for 30 minutes: forget it
const KICK_AFTER = +process.env.KICK_AFTER || 20000, FORGET_AFTER = 30 * 60000;
setInterval(() => {
  const now = Date.now();
  for (const room of rooms.values()) {
    for (const p of [...room.players]) {
      if (online(p)) { p.offSince = null; p.drop = false; continue; }
      p.offSince ??= now;
      const others = room.players.some(q => q !== p && online(q)) || [...(room.screens ?? [])].some(s => s.readyState === 1);
      p.drop = others && now - p.offSince > KICK_AFTER;
      if (p.drop && (room.phase === 'lobby' || room.phase === 'over') && rooms.has(room.code)) removePlayer(room, p, true);
    }
    if (!rooms.has(room.code)) continue;
    const anyone = room.players.some(online) || [...(room.screens ?? [])].some(s => s.readyState === 1);
    if (anyone) room.emptySince = null;
    else if (now - (room.emptySince ??= now) > FORGET_AFTER) closeRoom(room, { by: 'Nobody' });
  }
}, 5000);

wss.on('connection', ws => {
  let room, me, screen = false;
  ws.alive = true;
  ws.on('pong', () => (ws.alive = true));
  ws.on('error', () => {}); // a broken socket just closes; 'close' below cleans up
  const err = error => ws.readyState === 1 && ws.send(JSON.stringify({ error }));

  ws.on('message', raw => {
    let m;
    try { m = JSON.parse(raw); } catch { return; }
    if (!m || typeof m !== 'object') return;
    ws.alive = true;
    if (m.t === 'ping') return ws.send('{"pong":1}');

    // TV mode: a big screen hosts the room and plays the music; phones join as players/remotes.
    // A refreshed TV passes its old code and gets the same room back.
    if (m.t === 'tv') {
      const old = rooms.get(String(m.room ?? '').toUpperCase());
      room = old ?? newRoom();
      if (!old && m.settings && typeof m.settings === 'object') applySettings(room, m.settings); // picked on the TV before its lobby
      (room.screens ??= new Set()).add(ws);
      me = null; screen = true;
      return broadcast(room);
    }
    // a TV room's rules are set on the TV (it's the host screen), between games
    if (screen && m.t === 'settings' && room && (room.phase === 'lobby' || room.phase === 'over')) {
      applySettings(room, m);
      return broadcast(room);
    }
    if (screen && m.t === 'leave') { // the TV leaving ends the party
      room.screens.delete(ws);
      closeRoom(room, { by: 'The TV', tv: true });
      room = null;
      return;
    }

    // the join form asks which icons a room already has, so it can grey them out
    if (m.t === 'taken') {
      const r = rooms.get(String(m.room ?? '').toUpperCase());
      return ws.send(JSON.stringify({ taken: r ? takenIcons(r) : [], room: r?.code ?? null }));
    }

    if (m.t === 'join') {
      const name = String(m.name ?? '').trim().slice(0, 20);
      const code = String(m.room ?? '').trim().toUpperCase();
      if (!name) return err('Pick a name');
      const r = code ? rooms.get(code) : newRoom();
      if (!r) return err(`No room ${code}`);
      if (!code && m.settings && typeof m.settings === 'object') applySettings(r, m.settings); // host picked mode + rules before creating the room
      // same name + same device = same player (phones drop sockets on lock screen, so rejoining takes the seat back).
      // A different device may take an offline seat (switched phones), but not one that's in use.
      const id = String(m.id ?? '');
      let avatar = String(m.avatar ?? '').slice(0, 20); // sprite id, drawn by the client
      let p = r.players.find(p => p.name === name);
      if (p && p.id !== id && p.ws.readyState === 1) return err(`"${name}" is already in this room. Pick another name`);
      if (avatar && takenIcons(r, p).includes(avatar)) { // someone else has this icon: a returning player keeps theirs, a new one picks again
        if (p) avatar = p.avatar;
        else return ws.send(JSON.stringify({ error: 'Someone in this room already has that icon. Pick another one', taken: takenIcons(r) }));
      }
      if (p) Object.assign(p, { ws, id, avatar });
      else if (r.kicked?.has(id) && r.phase !== 'lobby') return ws.send(JSON.stringify({ closed: { kicked: true } }));
      else if (r.phase !== 'lobby') return err('Game already started');
      else if (r.players.length >= MAX_PLAYERS[r.settings.mode]) return err(`Room ${r.code} is full (${MAX_PLAYERS[r.settings.mode]} players max)`);
      else r.players.push(p = { name, id, avatar, ws, cards: [] });
      room = r;
      me = p;
      screen = false; // a socket that was a TV and now joins as a player is just a player
      return broadcast(room);
    }
    if (!me || !room.players.includes(me)) return; // not in a room, or it was closed / they left

    // host tweaks the rules between games: { t: 'settings', win?, tokens?, steal? }
    if (m.t === 'settings' && (room.phase === 'lobby' || room.phase === 'over')) {
      if (room.screens?.size) return err('Change the settings on the TV');
      if (room.players[0] !== me) return err('Only the host can change the rules');
      applySettings(room, m);
      return broadcast(room);
    }

    // lobby: each player taps Ready; the host (always ready) can start once everyone still here is
    if (m.t === 'ready' && room.phase === 'lobby' && room.players[0] !== me) {
      room.votes ??= new Set();
      m.ready === false ? room.votes.delete(me) : room.votes.add(me);
      return broadcast(room);
    }

    if (m.t === 'start' && (room.phase === 'lobby' || room.phase === 'over')) {
      // the host is whoever is first in the room: the creator, or the next player if they leave
      if (room.players[0] !== me) return err(`Only the host (${room.players[0].name}) can start the game`);
      if (room.players.length < 2) return err('You need at least 2 players to start. Invite a friend!');
      if (room.players.length > MAX_PLAYERS[room.settings.mode]) return err(`Timeline is for up to ${MAX_PLAYERS.timeline} players. Switch to Bullseye`);
      const notReady = room.phase === 'lobby' ? room.players.slice(1).filter(p => online(p) && !room.votes?.has(p)) : [];
      if (notReady.length) return err(`Waiting for ${notReady.map(p => p.name).join(' & ')} to get ready`);
      startGame(room);
    }

    // the active player's phone, live: which gap they're on and how far their timeline is scrolled.
    // Only the TV needs it (it mirrors their screen), and it isn't game state, so it's relayed, not stored.
    if (m.t === 'peek' && room.phase === 'guess' && room.players[room.turn] === me) {
      const pick = Number.isInteger(m.pick) && m.pick >= 0 && m.pick <= me.cards.length ? m.pick : null;
      const scroll = Math.max(0, Math.min(1, +m.scroll || 0));
      const msg = JSON.stringify({ peek: { turn: room.turn, pick, scroll } });
      for (const s of room.screens ?? []) if (s.readyState === 1) s.send(msg);
      return;
    }

    // Bullseye: lock in a year. One guess each; the round ends as soon as everyone still here has locked in
    if (m.t === 'year' && room.phase === 'guess' && isYears(room) && !room.acted.has(me)) {
      const [lo, hi] = room.span ?? SPAN;
      const year = Math.max(lo, Math.min(hi, Math.round(+m.year) || 0));
      const dd = !!m.dd && me.dd > 0; // double down, if they have one left
      if (dd) me.dd--;
      room.yguess.set(me, { year, dd, ms: Date.now() - (room.placeEnds - room.settings.guess * 1000) });
      room.acted.add(me);
      if (allGuessed(room)) return resolveYears(room);
      return broadcast(room);
    }

    if (m.t === 'place' && room.phase === 'guess' && room.players[room.turn] === me && !isYears(room)) {
      return place(room, Math.max(0, Math.min(me.cards.length, m.index | 0)));
    }

    // live reactions: relayed straight to every phone + TV, not part of the game state
    if (m.t === 'react' && REACTS.includes(m.r)) {
      if (Date.now() - (me.reactAt ?? 0) < 300) return; // a bit of spam protection
      me.reactAt = Date.now();
      const msg = JSON.stringify({ react: { r: m.r, name: me.name, avatar: me.avatar } });
      for (const ws of [...room.players.map(p => p.ws), ...(room.screens ?? [])]) if (ws.readyState === 1) ws.send(msg);
      return;
    }

    // index = a spot on the active player's timeline, or null to pass
    if (m.t === 'steal' && room.phase === 'steal' && room.players[room.turn] !== me && !room.acted.has(me)) {
      const n = room.players[room.turn].cards.length;
      if (m.index != null) {
        const i = m.index | 0;
        if (!me.tokens || i < 0 || i > n || i === room.guess) return;
        // one stealer per gap: a second one there could never win the card, they'd just lose a steal
        if (room.steals.some(s => s.index === i)) return err('Someone already stole that spot. Pick another gap');
        me.tokens--;
        room.steals.push({ player: me, index: i });
      }
      room.acted.add(me);
      if (allActed(room)) return resolve(room);
      broadcast(room);
    }

    // after a game: players say they're in for another; the host starts it
    if (m.t === 'vote' && room.phase === 'over') {
      room.votes.add(me);
      broadcast(room);
    }

    if (m.t === 'next' && room.phase === 'reveal') advance(room); // older clients; the round now moves on by itself

    if (m.t === 'leave') {
      const r = room, leaver = me;
      room = me = null;
      removePlayer(r, leaver, false);
    }
  });

  ws.on('close', () => {
    if (screen) room?.screens?.delete(ws);
    if (!room || (me && me.ws !== ws)) return; // this player already came back on a new socket
    // a stealer dropping out may mean everyone left has acted: don't make the others wait out the timer
    if (room.phase === 'steal' && allActed(room)) return resolve(room);
    if (room.phase === 'guess' && isYears(room) && allGuessed(room)) return resolveYears(room);
    broadcast(room);
  });
});

// ponytail: last-resort guard so one bad message can't end everyone's game; log it and keep serving
process.on('uncaughtException', e => console.error('uncaught', e));

server.listen(PORT, () => {
  const ips = Object.values(os.networkInterfaces()).flat().filter(i => i.family === 'IPv4' && !i.internal);
  console.log(`Needle Drop on http://localhost:${PORT}`);
  for (const i of ips) console.log(`  phones on same wifi: http://${i.address}:${PORT}`);
});
