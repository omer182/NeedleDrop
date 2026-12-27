import http from 'node:http';
import os from 'node:os';
import { readFileSync, readdirSync } from 'node:fs';
import zlib from 'node:zlib';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { WebSocketServer } from 'ws';
import QRCode from 'qrcode';
import { createDaily } from './daily.js';

// game rules: defaults, and the range the host may set them to in the lobby
const RULES = {
  win: { def: +process.env.WIN || 10, min: 3, max: 20 }, // cards won to win; the starting card doesn't count (tests use WIN=1)
  tokens: { def: 3, min: 0, max: 10 }, // steals per player per game; 0 = no stealing
  steal: { def: 15, min: 5, max: 60 }, // seconds the others get to steal after a placement
  place: { def: 30, min: 10, max: 60 }, // seconds the active player gets to lock in a spot (30 = one song preview)
  songs: { def: +process.env.SONGS || 10, min: 5, max: 30 }, // Bullseye: songs in a game; the most points after the last one wins
  guess: { def: 20, min: 10, max: 40 }, // Bullseye: seconds everyone gets to pick a year
};
// game modes: 'timeline' = take turns dropping songs into your own timeline (steals and all);
// 'years' = Bullseye: everyone hears the song and picks its year at the same time, closer = more points
const MODES = ['timeline', 'years'];
// Bullseye points by how many years off the guess is: spot on 20, then every year closer is worth more, 15+ off nothing
const yearPoints = off => off == null ? 0 : [20, 15, 13, 11, 9, 7, 5, 4, 3, 2, 1][off] ?? 0; // points up to 10 years off
// Bullseye double down: bet that you'll nail the exact year. Spot on: +10 on top; anything else: -5. A couple per game
const DOUBLE_DOWNS = 2, DD_WIN = 10, DD_LOSE = 0, BULL_BONUS = 0; // spot on is 20, doubled 30; a missed double down scores 0 (nothing is ever taken away); a missed double down scores -5
const FINAL_REVEAL = 5500; // ms the last round's ruler shows before the winner screen
const YEAR_REVEAL = +process.env.YEAR_REVEAL || 5000; // ms the Bullseye reveal (pins on the ruler, then the points) stays up
const DART_EXTRA = process.env.YEAR_REVEAL ? 0 : 1500; // and longer when someone was spot on: their dart covers part of it
// which songs to deal: everything shuffled together, international hits (rock included), Israeli hits, or just rock
const MUSIC = ['intl', 'he', 'rock']; // the song lists. A room plays one, several ('he,rock') or all of them ('mix')
const MAX_PLAYERS = { timeline: 4, years: 8 }; // Timeline: everyone's timeline fits one TV screen. Bullseye only needs a row each
const STREAK = 3; // right answers in a row on your own turns that earn an extra steal
const defaults = () => ({ ...Object.fromEntries(Object.entries(RULES).map(([k, r]) => [k, r.def])), music: 'mix', mode: process.env.MODE === 'timeline' ? 'timeline' : 'years' }); // Bullseye unless MODE=timeline (the tests)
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
// clips and covers looked up ahead of time (scripts/bake-previews.mjs), so a game rarely has to ask iTunes mid-play
// (it allows only ~20 lookups a minute). A song missing from the file is looked up live, as before
try {
  const baked = JSON.parse(readFileSync(new URL('./previews.json', import.meta.url), 'utf8'));
  for (const s of Object.values(POOLS).flat()) { const b = baked[songKey(s)]; if (b) [s.preview, s.art] = b; }
} catch { console.warn('no previews.json: every song is looked up on iTunes when first dealt'); }
const union = (...lists) => [...new Map(lists.flat().map(s => [songKey(s), s])).values()];
POOLS.mix = union(POOLS.intl, POOLS.he, POOLS.rock);
// 'mix', one list ('rock') or a few ('intl,he'): the songs dealt from it, built once per combination
const poolOf = music => (POOLS[music] ??= union(...music.split(',').map(k => POOLS[k])));
// what a client asked for, tidied: known lists only, in a fixed order, and every list picked is just 'mix'. Junk: null
function musicOf(v) {
  if (v === 'mix') return 'mix';
  const picked = MUSIC.filter(k => String(v ?? '').split(',').includes(k));
  return !picked.length ? null : picked.length === MUSIC.length ? 'mix' : picked.join(',');
}
// the years the Bullseye ruler covers: the deck's range, widened to whole 5 years
const spanOf = pool => [Math.floor(Math.min(...pool.map(s => s.year)) / 5) * 5, Math.ceil(Math.max(...pool.map(s => s.year)) / 5) * 5];
const SPAN = spanOf(POOLS.mix);
// shown in the corner of the menu and lobby: package version + the commit the image was built from
const VERSION = `v${JSON.parse(readFileSync(new URL('./package.json', import.meta.url))).version}${process.env.GIT_SHA ? ` · ${process.env.GIT_SHA.slice(0, 7)}` : ''}`;
const rooms = new Map();
// abuse limits. Generous on purpose: a whole party often shares one home IP
const MAX_ROOMS = +process.env.MAX_ROOMS || 500; // rooms alive at once, server-wide
const ROOMS_PER_IP = +process.env.ROOMS_PER_IP || 30, ROOMS_WINDOW = 10 * 60000; // new rooms one address may open per 10 minutes
const SOCKETS_PER_IP = +process.env.SOCKETS_PER_IP || 80; // open connections per address
const MISSES_PER_IP = +process.env.MISSES_PER_IP || 150, MISS_WINDOW = 60000; // different wrong room codes per address per minute (no guessing codes)
const MSG_RATE = 30, MSG_BURST = 90; // messages per second per socket, and how many may come at once
const AVATAR = /^[a-z0-9_-]{1,20}$/; // icon ids are plain words: anything else is dropped (it ends up in every screen's HTML)
// per address: open sockets, when it opened rooms, when it asked for rooms that don't exist
const ips = new Map();
const ipInfo = ip => ips.get(ip) ?? ips.set(ip, { socks: 0, rooms: [], misses: new Map() }).get(ip);
// behind the Cloudflare tunnel every socket comes from the proxy: Cloudflare's header has the real address
const ipOf = req => String(req.headers['cf-connecting-ip'] || req.socket.remoteAddress || '');
// a wrong room code (pass it as `code`) counts against the address. True once it has had too many: then codes aren't
// looked up at all. Different codes are counted, not tries: someone guessing varies the code, while phones left over
// from a room that closed keep asking for the same one (a whole house of them, behind one address)
function missed(ip, code) {
  const st = ipInfo(ip), now = Date.now();
  for (const [c, at] of st.misses) if (now - at >= MISS_WINDOW) st.misses.delete(c);
  if (code !== undefined) st.misses.set(String(code).slice(0, 8), now);
  return st.misses.size > MISSES_PER_IP;
}
const sameKey = (a, b) => {
  if (typeof a !== 'string') return false;
  const x = Buffer.from(a), y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
};
const DRUMROLL = readFileSync(new URL('./drumroll.mp3', import.meta.url));
const OG_IMAGE = readFileSync(new URL('./og.jpg', import.meta.url)); // the picture in link previews (WhatsApp, iMessage, Slack...)
const sleep = ms => new Promise(r => setTimeout(r, ms));

// the page is one file with one inline script: the policy names that script by its hash, so nothing injected
// into the page (an inline handler, another script tag) can run. CSP=off turns the policy off (the other headers stay).
// The page is the same bytes for everyone until the next deploy, so it is compressed once here (brotli at full
// strength, far smaller than what a proxy does on the fly) and carries an ETag: a return visit costs one empty 304.
const INDEX = readFileSync(new URL('./index.html', import.meta.url), 'utf8').replace('__VERSION__', VERSION)
  .replace(/\r\n?/g, '\n'); // a Windows checkout has CRLF; browsers hash the script as they parse it, with LF
const sha =(s, enc) => createHash('sha256').update(s).digest(enc);
const brotli = quality => ({ params: { [zlib.constants.BROTLI_PARAM_QUALITY]: quality } });
const PAGE = { raw: Buffer.from(INDEX), br: zlib.brotliCompressSync(INDEX, brotli(5)),
  gzip: zlib.gzipSync(INDEX, { level: 9 }), etag: `"${sha(INDEX, 'base64url').slice(0, 22)}"` };
zlib.brotliCompress(INDEX, brotli(11), (err, best) => { if (!err) PAGE.br = best; }); // full strength takes ~0.3s: off the main thread, so startup doesn't wait
const FONTS = new Map(readdirSync(new URL('./fonts/', import.meta.url)).filter(f => f.endsWith('.woff2'))
  .map(f => [`/fonts/${f}`, readFileSync(new URL(`./fonts/${f}`, import.meta.url))])); // a changed font gets a new file name: these are cached for a year
const SAFE_HEADERS = { 'x-frame-options': 'DENY', 'x-content-type-options': 'nosniff', 'referrer-policy': 'same-origin' };
const CSP = [
  "default-src 'none'", `script-src 'sha256-${sha(/<script>([^]*?)<\/script>/.exec(INDEX)[1], 'base64')}' blob:`, 'worker-src blob:', // blob: = the scratch deck's audio worklet
  "style-src 'unsafe-inline'", "font-src 'self'",
  "img-src 'self' data: https:", "media-src 'self' data: blob: https:", "connect-src 'self' ws: wss: https: blob: data:",
  "frame-ancestors 'none'", "base-uri 'none'", "form-action 'none'",
].join('; ');

const server = http.createServer(async (req, res) => {
  let url;
  try { url = new URL(req.url, 'http://x'); } catch { res.writeHead(400); return res.end(); }
  if (url.pathname === '/qr') { // QR for the TV lobby: /qr?u=<invite link>
    const u = url.searchParams.get('u') ?? '';
    if (!/^https?:\/\//.test(u) || u.length > 300) { res.writeHead(400); return res.end(); }
    res.writeHead(200, { 'content-type': 'image/svg+xml', ...SAFE_HEADERS, 'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'" });
    return res.end(await QRCode.toString(u, { type: 'svg', margin: 2 }));
  }
  if (url.pathname === '/drumroll.mp3') { // match point drumroll (BigSoundBank, royalty free)
    res.writeHead(200, { 'content-type': 'audio/mpeg', 'cache-control': 'public, max-age=86400', ...SAFE_HEADERS });
    return res.end(DRUMROLL);
  }
  if (url.pathname === '/og.jpg') {
    res.writeHead(200, { 'content-type': 'image/jpeg', 'cache-control': 'public, max-age=86400', ...SAFE_HEADERS });
    return res.end(OG_IMAGE);
  }
  if (url.pathname === '/api/daily' || url.pathname.startsWith('/api/daily/')) return daily.handle(req, res, url, ipOf(req));
  if (url.pathname === '/api/jam') { // a random song for the menu record to scratch: its clip and cover only, no title
    const all = Object.values(POOLS).flat();
    let song = null;
    for (let k = 0; k < 4 && !song; k++) song = await withPreview(all[Math.floor(Math.random() * all.length)]).catch(() => null);
    res.writeHead(song ? 200 : 503, { 'content-type': 'application/json', 'cache-control': 'no-store', ...SAFE_HEADERS });
    return res.end(JSON.stringify(song ? { preview: song.preview, art: song.art ?? null } : { error: 'No song right now' }));
  }
  if (FONTS.has(url.pathname)) {
    res.writeHead(200, { 'content-type': 'font/woff2', 'cache-control': 'public, max-age=31536000, immutable', ...SAFE_HEADERS });
    return res.end(FONTS.get(url.pathname));
  }
  // no-cache = keep a copy but ask before using it, so a deploy shows up on the next visit. no-transform = proxies pass
  // it on untouched: without it Cloudflare recompresses the page (bigger) and drops the ETag, so no visit ever gets a 304
  const head = { 'cache-control': 'no-cache, no-transform', etag: PAGE.etag, vary: 'accept-encoding', ...SAFE_HEADERS,
    ...(process.env.CSP === 'off' ? {} : { 'content-security-policy': CSP }) };
  if ((req.headers['if-none-match'] ?? '').includes(PAGE.etag)) { res.writeHead(304, head); return res.end(); } // includes: a proxy may have made it W/"…"
  const accepts = req.headers['accept-encoding'] ?? '', enc = /\bbr\b/.test(accepts) ? 'br' : /\bgzip\b/.test(accepts) ? 'gzip' : null;
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', ...head, ...(enc ? { 'content-encoding': enc } : {}) });
  res.end(PAGE[enc ?? 'raw']);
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

// the daily challenge: same 10 Bullseye songs for everyone today, one leaderboard (daily.js)
const daily = createDaily({ pool: POOLS.mix, withPreview, yearPoints, BULL_BONUS, DD_WIN, DD_LOSE, DOUBLE_DOWNS, span: SPAN, songKey, shuffle });

const REACTS = ['fire', 'heart', 'rock', 'skull', 'angry'];
// stats for the homeserver dashboard (hs-stats): small anonymous events, sent and forgotten. Off unless STATS_URL is set
const STATS_URL = process.env.STATS_URL || '';
function track(type, data = {}) {
  if (!STATS_URL) return;
  fetch(STATS_URL, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ app: 'needledrop', type, data }), signal: AbortSignal.timeout(2000) }).catch(() => {});
}

// clamp whatever the host asked for into the allowed rules
function applySettings(room, m) {
  for (const [k, r] of Object.entries(RULES)) if (Number.isFinite(m[k])) room.settings[k] = Math.max(r.min, Math.min(r.max, Math.round(m[k])));
  const music = musicOf(m.music);
  if (music) room.settings.music = music;
  if (MODES.includes(m.mode) && room.players.length <= MAX_PLAYERS[m.mode]) room.settings.mode = m.mode; // can't squeeze 8 players into Timeline
}

// null = no room for you: the server is full, or this address has opened too many lately
function newRoom(ip) {
  const st = ipInfo(ip), now = Date.now();
  st.rooms = st.rooms.filter(t => now - t < ROOMS_WINDOW);
  if (rooms.size >= MAX_ROOMS || st.rooms.length >= ROOMS_PER_IP) return null;
  st.rooms.push(now);
  let code;
  do code = Array.from({ length: 4 }, () => 'ABCDEFGHJKLMNPQRSTUVWXYZ'[(Math.random() * 24) | 0]).join('');
  while (rooms.has(code));
  const room = { code, players: [], phase: 'lobby', turn: 0, settings: defaults() };
  rooms.set(code, room);
  return room;
}

function broadcast(room) {
  const { code, phase, turn, current, result, guess } = room;
  // the result of a finished game, frozen when it ends: someone leaving the winner screen mustn't move everyone else up a place
  if (phase === 'over') room.final ??= room.players.filter(p => !p.late).map(p => ({ name: p.name, avatar: p.avatar, score: score(p) }));
  else room.final = null;
  const players = room.players.map(p => ({
    name: p.name, avatar: p.avatar, cards: p.cards, score: score(p), tokens: p.tokens, streak: p.streak ?? 0, online: p.ws.readyState === 1, acted: !!room.acted?.has(p), ready: !!room.votes?.has(p), dd: p.dd ?? 0, late: !!p.late, doubled: !!room.yguess?.get(p)?.dd,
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
  const win = isYears(room) ? room.settings.songs : room.settings.win; // Bullseye: how many songs the game has (round = which one this is)
  const msg = { code, phase, turn, win, round: room.round ?? 0, final: room.final ?? undefined, mode: room.settings.mode, span: room.span ?? SPAN, settings: room.settings, players, current: cur, result, guess, steals, stealLeft, placeLeft, revealLeft, startLeft, suspenseLeft, matchPoint, tv: !!room.screens };
  room.players.forEach((p, you) => p.ws.readyState === 1 && p.ws.send(JSON.stringify({ ...msg, you })));
  // TV = watcher, not a player. It also gets the room's key: only a screen that has it may come back to this room
  for (const s of room.screens ?? []) if (s.readyState === 1) s.send(JSON.stringify({ ...msg, you: -1, key: room.tvKey }));
}

// someone leaves (or is removed: `kicked` is true for offline too long, 'host' for removed by the host):
// fix up the turn and carry on without them
function removePlayer(r, leaver, kicked) {
  const i = r.players.indexOf(leaver), wasTurn = i === r.turn;
  if (i < 0) return;
  r.players.splice(i, 1);
  r.votes?.delete(leaver); r.acted?.delete(leaver);
  if (kicked) {
    (r.kicked ??= new Set()).add(leaver.id); // if their phone comes back, it's told why it's out
    const msg = JSON.stringify({ gone: { name: leaver.name, avatar: leaver.avatar, host: kicked === 'host' } });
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

// the host (or the TV) removes a player between games: they're told, and neither that phone nor (unless it's the
// host's own address: a house party shares one) that address gets back into this room
function kick(room, name, by, byIp) {
  const p = room.players.find(p => p.name === name);
  if (!p || p === by) return;
  if (p.id) (room.banned ??= new Set()).add(p.id);
  if (p.ip && p.ip !== byIp) (room.bannedIps ??= new Set()).add(p.ip);
  if (p.ws.readyState === 1) p.ws.send(JSON.stringify({ closed: { kicked: true, host: true } }));
  removePlayer(room, p, 'host');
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
  const y = room.current.year, last = room.round >= room.settings.songs;
  // the last song: who could still finish first with it (best possible score for their guess vs. everyone else's total so far)
  const most = (p, g) => score(p) + (g ? yearPoints(0) + (g.dd ? DD_WIN : BULL_BONUS) : 0);
  const onMatch = last ? room.players.filter(p => room.players.every(q => q === p || most(p, room.yguess.get(p)) >= score(q))) : [];
  const guesses = room.players.map(p => {
    const g = room.yguess.get(p), off = g ? Math.abs(g.year - y) : null;
    const pts = off == null ? 0 : off === 0 ? yearPoints(0) + (g.dd ? DD_WIN : BULL_BONUS) : g.dd ? -DD_LOSE : yearPoints(off);
    p.points = Math.max(0, (p.points ?? 0) + pts); // a lost double down can't take you below zero
    p.streak = off != null && off <= 2 ? (p.streak ?? 0) + 1 : 0;
    return { name: p.name, year: g?.year ?? null, off, pts, ms: g?.ms ?? null, dd: !!g?.dd };
  });
  const won = last;
  // the drumroll only plays for the last song, the one that decides the game
  room.suspenseEnds = won ? Date.now() + SUSPENSE : 0;
  room.matchPoint = won ? onMatch.map(p => p.name) : [];
  room.result = { mode: 'years', year: y, guesses, final: won };
  track('round', { song: `${room.current.artist} – ${room.current.title}`, year: y, offs: guesses.map(g => g.off) });
  // the last round still gets its ruler, pins and points; then the winner screen
  room.phase = 'reveal';
  if (won) {
    const run = room.run, hold = FINAL_REVEAL + SUSPENSE;
    room.revealEnds = Date.now() + hold;
    room.timer = setTimeout(() => { if (room.phase === 'reveal' && room.run === run) { room.phase = 'over'; broadcast(room); } }, hold);
  } else {
    const run = room.run, hold = YEAR_REVEAL + (guesses.some(g => g.off === 0) ? DART_EXTRA : 0);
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
  // Bullseye's last song: a short "Last song!" card on every screen before the music starts
  const lastCall = years && room.round > 0 && room.round + 1 >= room.settings.songs ? Date.now() + (+(process.env.LAST_CALL ?? 2400)) : 0;
  const wait = Math.max(room.startEnds ?? 0, lastCall) - Date.now(); // a new game: the first song waits for the countdown to finish
  if (wait > 0) await new Promise(r => setTimeout(r, wait));
  if (room.run !== run || room.phase !== 'loading') return;
  room.current = song;
  room.phase = song ? 'guess' : 'over'; // deck ran out: most cards wins
  if (song && years) room.round = (room.round ?? 0) + 1; // Bullseye: song 1, 2, 3… of the game's `songs`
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
  Object.assign(room, { round: 0, votes: new Set(), phase: 'loading', turn: process.env.FIRST ? +process.env.FIRST % room.players.length : Math.random() * room.players.length | 0, current: null, result: null, guess: null, steals: [], acted: new Set(), prefetch: null });
  // turn above: a random player goes first, so joining first is no head start (tests pin it with FIRST)
  room.startEnds = Date.now() + COUNTDOWN; // everyone sees the same 3-2-1 while the cards are dealt
  room.deck = shuffle([...poolOf(room.settings.music)]);
  room.span = spanOf(poolOf(room.settings.music));
  const years = isYears(room);
  track('game_start', { mode: room.settings.mode, music: room.settings.music, tv: !!room.screens?.size, players: room.players.length });
  for (const p of room.players) { p.cards = []; p.base = 0; p.tokens = years ? 0 : room.settings.tokens; p.streak = 0; p.points = years ? 0 : undefined; p.dd = years ? DOUBLE_DOWNS : 0; p.late = false; }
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
  for (const [ip, st] of ips) if (!st.socks && !st.rooms.some(t => now - t < ROOMS_WINDOW) && ![...st.misses.values()].some(t => now - t < MISS_WINDOW)) ips.delete(ip);
}, 5000);

wss.on('connection', (ws, req) => {
  ws.send(JSON.stringify({ ver: VERSION })); // a page left open since before a deploy sees it is old and refreshes itself
  let room, me, screen = false;
  const ip = ipOf(req), ipSt = ipInfo(ip);
  ipSt.socks++;
  ws.on('close', () => ipSt.socks--);
  if (ipSt.socks > SOCKETS_PER_IP) return ws.close(1013, 'Too many connections');
  let budget = MSG_BURST, budgetAt = Date.now(), dropped = 0;
  // one room per socket: before it opens or joins another, it lets go of the one it has (so rooms can't pile up)
  const detach = () => {
    const r = room, p = me, wasScreen = screen;
    room = me = null; screen = false;
    if (!r || !rooms.has(r.code)) return;
    if (wasScreen) {
      r.screens?.delete(ws);
      if (!r.players.length && ![...r.screens ?? []].some(s => s.readyState === 1)) closeRoom(r, { by: 'The TV', tv: true });
    } else if (p && p.ws === ws && r.players.includes(p)) removePlayer(r, p, false);
  };
  ws.alive = true;
  ws.on('pong', () => (ws.alive = true));
  ws.on('error', () => {}); // a broken socket just closes; 'close' below cleans up
  const err = error => ws.readyState === 1 && ws.send(JSON.stringify({ error }));

  ws.on('message', raw => {
    // a phone sends a few messages a second at most: a flood is dropped, and a socket that keeps flooding is cut
    const now = Date.now();
    budget = Math.min(MSG_BURST, budget + (now - budgetAt) * MSG_RATE / 1000); budgetAt = now;
    if (budget < 1) { if (++dropped > 500) ws.terminate(); return; }
    budget--;
    let m;
    try { m = JSON.parse(raw); } catch { return; }
    if (!m || typeof m !== 'object') return;
    ws.alive = true;
    if (m.t === 'ping') return ws.send('{"pong":1}');

    // TV mode: a big screen hosts the room and plays the music; phones join as players/remotes.
    // A refreshed TV passes its old code and gets the same room back.
    // Only with the key that room gave its TV: without it anyone who guessed a code could take a room over.
    if (m.t === 'tv') {
      const asked = rooms.get(String(m.room ?? '').toUpperCase());
      const old = asked?.tvKey && sameKey(m.key, asked.tvKey) ? asked : null;
      if (old && screen && room === old) return broadcast(room);
      detach();
      const r = old ?? newRoom(ip);
      if (!r) return err('Too many rooms right now. Try again in a few minutes');
      if (!old) {
        r.tvKey = randomBytes(16).toString('hex');
        track('room_open', { tv: true });
        if (m.settings && typeof m.settings === 'object') applySettings(r, m.settings); // picked on the TV before its lobby
      }
      (r.screens ??= new Set()).add(ws);
      room = r; me = null; screen = true;
      return broadcast(room);
    }
    // a TV room's rules are set on the TV (it's the host screen), between games
    if (screen && m.t === 'settings' && room && (room.phase === 'lobby' || room.phase === 'over')) {
      applySettings(room, m);
      return broadcast(room);
    }
    if (screen && m.t === 'kick' && room && (room.phase === 'lobby' || room.phase === 'over')) return kick(room, String(m.name ?? ''), null, ip);
    if (screen && m.t === 'leave') { // the TV leaving ends the party
      const r = room;
      room = null; screen = false;
      if (!r || !rooms.has(r.code)) return;
      r.screens.delete(ws);
      return closeRoom(r, { by: 'The TV', tv: true });
    }

    // the join form asks which icons a room already has, so it can grey them out
    if (m.t === 'taken') {
      const code = String(m.room ?? '').toUpperCase(), locked = missed(ip);
      const r = locked ? null : rooms.get(code);
      if (!r && !locked) missed(ip, code); // while locked out nothing is looked up, so nothing counts as wrong either
      return ws.send(JSON.stringify({ taken: r ? takenIcons(r) : [], room: r?.code ?? null, locked: locked || undefined })); // locked: can't tell if the room exists, so the form shouldn't call it closed
    }

    if (m.t === 'join') {
      const name = String(m.name ?? '').trim().slice(0, 20);
      const code = String(m.room ?? '').trim().toUpperCase();
      if (!name) return err('Pick a name');
      if (code && missed(ip)) return err('Too many wrong room codes. Wait a minute and try again');
      // already sitting in that room under that name: just a refresh. Anything else: leave the old seat first
      if (!(me && room?.code === code && me.name === name && room.players.includes(me))) detach();
      const r = code ? rooms.get(code) : newRoom(ip);
      if (!r && !code) return err('Too many rooms right now. Try again in a few minutes');
      if (!r) { missed(ip, code); return err(`No room ${code}`); }
      if (!code && m.settings && typeof m.settings === 'object') applySettings(r, m.settings); // host picked mode + rules before creating the room
      // same name + same device = same player (phones drop sockets on lock screen, so rejoining takes the seat back).
      // Another device never gets the seat, in use or not: a name is public, the device id isn't.
      const id = String(m.id ?? '').slice(0, 64);
      let avatar = String(m.avatar ?? ''); // sprite id, drawn by the client
      if (!AVATAR.test(avatar)) avatar = '';
      let p = r.players.find(p => p.name === name);
      if (p && p.id !== id) return err(`"${name}" is already in this room. Pick another name`);
      if (avatar && takenIcons(r, p).includes(avatar)) { // someone else has this icon: a returning player keeps theirs, a new one picks again
        if (p) avatar = p.avatar;
        else return ws.send(JSON.stringify({ error: 'Someone in this room already has that icon. Pick another one', taken: takenIcons(r) }));
      }
      if (p) Object.assign(p, { ws, id, avatar, ip });
      else if ((id && r.banned?.has(id)) || r.bannedIps?.has(ip)) return ws.send(JSON.stringify({ closed: { kicked: true, host: true } })); // the host removed them
      else if (r.kicked?.has(id) && r.phase !== 'lobby') return ws.send(JSON.stringify({ closed: { kicked: true } }));
      else if (r.phase !== 'lobby' && r.phase !== 'over') return err('Game already started');
      else if (r.players.length >= MAX_PLAYERS[r.settings.mode]) return err(`Room ${r.code} is full (${MAX_PLAYERS[r.settings.mode]} players max)`);
      // after a game (winner screen up) a newcomer waits in the lobby for the next one, out of the last game's standings
      else {
        r.players.push(p = { name, id, avatar, ws, ip, cards: [], late: r.phase === 'over', tokens: 0, dd: 0, points: isYears(r) ? 0 : undefined });
        if (!code) track('room_open', { tv: false });
        track('join', { avatar: avatar || null, host: !code });
      }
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

    // the host takes someone out of the room between games (a stranger who found the code, a phone that won't get ready)
    if (m.t === 'kick' && (room.phase === 'lobby' || room.phase === 'over')) {
      if (room.players[0] !== me) return err('Only the host can remove a player');
      return kick(room, String(m.name ?? ''), me, ip);
    }

    // lobby: change your own name or icon (regretted the first pick). Same rules as joining: a free name, a known-shape icon nobody else has
    if (m.t === 'profile' && (room.phase === 'lobby' || (room.phase === 'over' && me.late))) { // a newcomer after a game sees the lobby too
      const name = String(m.name ?? '').trim().slice(0, 20);
      let avatar = String(m.avatar ?? '');
      if (!AVATAR.test(avatar)) avatar = me.avatar;
      if (!name) return err('Pick a name');
      if (room.players.some(q => q !== me && q.name === name)) return err(`"${name}" is already in this room. Pick another name`);
      if (avatar && takenIcons(room, me).includes(avatar)) return ws.send(JSON.stringify({ error: 'Someone in this room already has that icon. Pick another one', taken: takenIcons(room, me) }));
      Object.assign(me, { name, avatar });
      return broadcast(room);
    }

    // lobby: the host taps someone who isn't ready yet: their phone buzzes and their Ready button shakes.
    // Once every 4 seconds per player, so it can't be used to spam them
    if (m.t === 'nudge' && room.phase === 'lobby' && room.players[0] === me) {
      const p = room.players.find(q => q.name === String(m.name ?? ''));
      if (!p || p === me || room.votes?.has(p) || !online(p) || Date.now() - (p.nudgedAt ?? 0) < 4000) return;
      p.nudgedAt = Date.now();
      return p.ws.send(JSON.stringify({ nudge: { name: me.name, avatar: me.avatar } }));
    }

    // lobby: each player taps Ready; the host (always ready) can start once everyone still here is
    if (m.t === 'ready' && (room.phase === 'lobby' || room.phase === 'over') && room.players[0] !== me) { // over: a newcomer's lobby Ready counts as a vote for the next game
      room.votes ??= new Set();
      m.ready === false ? room.votes.delete(me) : room.votes.add(me);
      return broadcast(room);
    }

    if (m.t === 'start' && (room.phase === 'lobby' || room.phase === 'over')) {
      // the host is whoever is first in the room: the creator, or the next player if they leave
      if (room.players[0] !== me) return err(`Only the host (${room.players[0].name}) can start the game`);
      if (room.players.length < 2) return err('You need at least 2 players to start. Invite a friend!');
      if (room.players.length > MAX_PLAYERS[room.settings.mode]) return err(`Timeline is for up to ${MAX_PLAYERS.timeline} players. Switch to Bullseye`);
      const notReady = room.players.slice(1).filter(p => online(p) && !room.votes?.has(p)); // after a game too: a new one starts when everyone's in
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
      track('react', { r: m.r });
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
