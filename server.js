import http from 'node:http';
import os from 'node:os';
import { readFileSync } from 'node:fs';
import { WebSocketServer } from 'ws';
import QRCode from 'qrcode';

// game rules: defaults, and the range the host may set them to in the lobby
const RULES = {
  win: { def: +process.env.WIN || 10, min: 3, max: 20 }, // cards on your timeline to win (tests use WIN=1)
  tokens: { def: 3, min: 0, max: 10 }, // steals per player per game; 0 = no stealing
  steal: { def: 15, min: 5, max: 60 }, // seconds the others get to steal after a placement
};
const defaults = () => Object.fromEntries(Object.entries(RULES).map(([k, r]) => [k, r.def]));
const PORT = process.env.PORT || 3000;
const SONGS = JSON.parse(readFileSync(new URL('./songs.json', import.meta.url)))
  .map(([artist, title, year]) => ({ artist, title, year }));
// ponytail: rooms live in memory forever; restart clears them. Add idle cleanup if this ever runs long-term.
const rooms = new Map();

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  if (url.pathname === '/qr') { // QR for the TV lobby: /qr?u=<invite link>
    const u = url.searchParams.get('u') ?? '';
    if (!/^https?:\/\//.test(u) || u.length > 300) { res.writeHead(400); return res.end(); }
    res.writeHead(200, { 'content-type': 'image/svg+xml' });
    return res.end(await QRCode.toString(u, { type: 'svg', margin: 2 }));
  }
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
  res.end(readFileSync(new URL('./index.html', import.meta.url)));
});
const wss = new WebSocketServer({ server });

const shuffle = a => {
  for (let i = a.length - 1; i > 0; i--) {
    const j = (Math.random() * (i + 1)) | 0;
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
};

// 30s preview + cover art from the iTunes Search API (free, no key). Cached on the song object.
async function withPreview(song) {
  if (song.preview === undefined) {
    const q = new URLSearchParams({ term: `${song.artist} ${song.title}`, entity: 'song', limit: '10' });
    const res = await fetch(`https://itunes.apple.com/search?${q}`).catch(() => null);
    if (!res?.ok) return null; // rate-limited / offline: skip this song, don't cache
    const { results } = await res.json();
    const artist = song.artist.toLowerCase();
    const hit = results.find(r => r.previewUrl && r.artistName.toLowerCase().includes(artist));
    song.preview = hit?.previewUrl ?? null;
    song.art = hit?.artworkUrl100?.replace('100x100', '600x600');
  }
  return song.preview ? song : null;
}

const REACTS = ['fire', 'heart', 'laugh', 'skull', 'vinyl'];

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
    name: p.name, avatar: p.avatar, cards: p.cards, tokens: p.tokens, online: p.ws.readyState === 1, acted: !!room.acted?.has(p), ready: !!room.votes?.has(p),
  }));
  const hidden = phase === 'guess' || phase === 'steal'; // hide the answer until resolved
  const cur = current && (hidden ? { preview: current.preview } : current);
  const steals = room.steals?.map(s => ({ name: s.player.name, index: s.index }));
  const stealLeft = phase === 'steal' ? room.stealEnds - Date.now() : 0;
  const msg = { code, phase, turn, win: room.settings.win, settings: room.settings, players, current: cur, result, guess, steals, stealLeft, tv: !!room.screens };
  room.players.forEach((p, you) => p.ws.readyState === 1 && p.ws.send(JSON.stringify({ ...msg, you })));
  for (const s of room.screens ?? []) if (s.readyState === 1) s.send(JSON.stringify({ ...msg, you: -1 })); // TV = watcher, not a player
}

function closeRoom(r, closed) {
  clearTimeout(r.timer);
  rooms.delete(r.code);
  const msg = JSON.stringify({ closed });
  for (const ws of [...r.players.map(p => p.ws), ...(r.screens ?? [])]) if (ws.readyState === 1) ws.send(msg);
  r.players = [];
  r.screens?.clear();
}

const online = p => p.ws.readyState === 1;
// everyone who could still steal has stolen or passed
const allActed = room => room.players.every((p, i) => i === room.turn || room.acted.has(p) || !p.tokens || !online(p));

function resolve(room) {
  if (room.phase !== 'steal') return;
  clearTimeout(room.timer);
  const active = room.players[room.turn], song = room.current, y = song.year;
  const fits = (cards, i) => (i === 0 || cards[i - 1].year <= y) && (i === cards.length || y <= cards[i].year);
  const ok = fits(active.cards, room.guess);
  // first stealer (in order of stealing) with a correct spot takes the card into their own timeline
  const thief = !ok && room.steals.find(s => fits(active.cards, s.index))?.player;
  if (ok) active.cards.splice(room.guess, 0, song);
  if (thief) {
    const i = thief.cards.findIndex(c => c.year > y);
    thief.cards.splice(i < 0 ? thief.cards.length : i, 0, song);
  }
  room.result = { ok, index: room.guess, thief: thief?.name ?? null };
  room.phase = room.players.some(p => p.cards.length >= room.settings.win) ? 'over' : 'reveal';
  broadcast(room);
}

async function nextSong(room) {
  room.current = room.result = room.guess = null;
  room.steals = [];
  room.acted = new Set();
  room.phase = 'loading';
  broadcast(room);
  while (room.deck.length && !room.current) room.current = await withPreview(room.deck.pop());
  room.phase = room.current ? 'guess' : 'over'; // deck ran out: most cards wins
  broadcast(room);
}

// starting cards also need cover art, so look them up like any other song
async function startGame(room) {
  Object.assign(room, { votes: new Set(), phase: 'loading', turn: 0, current: null, result: null, guess: null, steals: [], acted: new Set() });
  room.deck = shuffle([...SONGS]);
  for (const p of room.players) { p.cards = []; p.tokens = room.settings.tokens; }
  broadcast(room);
  for (const p of room.players) {
    let s = null;
    while (!s && room.deck.length) s = await withPreview(room.deck.pop());
    p.cards = [s];
  }
  nextSong(room);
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

wss.on('connection', ws => {
  let room, me, screen = false;
  ws.alive = true;
  ws.on('pong', () => (ws.alive = true));
  const err = error => ws.send(JSON.stringify({ error }));

  ws.on('message', raw => {
    let m;
    try { m = JSON.parse(raw); } catch { return; }
    ws.alive = true;
    if (m.t === 'ping') return ws.send('{"pong":1}');

    // TV mode: a big screen hosts the room and plays the music; phones join as players/remotes.
    // A refreshed TV passes its old code and gets the same room back.
    if (m.t === 'tv') {
      room = rooms.get(String(m.room ?? '').toUpperCase()) ?? newRoom();
      (room.screens ??= new Set()).add(ws);
      me = null; screen = true;
      return broadcast(room);
    }
    if (screen && m.t === 'leave') { // the TV leaving ends the party
      room.screens.delete(ws);
      closeRoom(room, { by: 'The TV', tv: true });
      room = null;
      return;
    }

    if (m.t === 'join') {
      const name = String(m.name ?? '').trim().slice(0, 20);
      const code = String(m.room ?? '').trim().toUpperCase();
      if (!name) return err('Pick a name');
      const r = code ? rooms.get(code) : newRoom();
      if (!r) return err(`No room ${code}`);
      // same name + same device = same player (phones drop sockets on lock screen, so rejoining takes the seat back).
      // A different device may take an offline seat (switched phones), but not one that's in use.
      const id = String(m.id ?? '');
      const avatar = String(m.avatar ?? '').slice(0, 20); // sprite id, drawn by the client
      let p = r.players.find(p => p.name === name);
      if (p && p.id !== id && p.ws.readyState === 1) return err(`"${name}" is already in this room. Pick another name`);
      if (p) Object.assign(p, { ws, id, avatar });
      else if (r.phase !== 'lobby') return err('Game already started');
      else r.players.push(p = { name, id, avatar, ws, cards: [] });
      room = r;
      me = p;
      screen = false; // a socket that was a TV and now joins as a player is just a player
      return broadcast(room);
    }
    if (!me || !room.players.includes(me)) return; // not in a room, or it was closed / they left

    // host tweaks the rules between games: { t: 'settings', win?, tokens?, steal? }
    if (m.t === 'settings' && (room.phase === 'lobby' || room.phase === 'over')) {
      if (room.players[0] !== me) return err('Only the host can change the rules');
      for (const [k, r] of Object.entries(RULES)) if (Number.isFinite(m[k])) room.settings[k] = Math.max(r.min, Math.min(r.max, Math.round(m[k])));
      return broadcast(room);
    }

    if (m.t === 'start' && (room.phase === 'lobby' || room.phase === 'over')) {
      // the host is whoever is first in the room: the creator, or the next player if they leave
      if (room.players[0] !== me) return err(`Only the host (${room.players[0].name}) can start the game`);
      if (room.players.length < 2) return err('You need at least 2 players to start. Invite a friend!');
      startGame(room);
    }

    if (m.t === 'place' && room.phase === 'guess' && room.players[room.turn] === me) {
      room.guess = Math.max(0, Math.min(me.cards.length, m.index | 0));
      room.phase = 'steal';
      if (allActed(room)) return resolve(room); // nobody can steal (solo, out of tokens, offline)
      const ms = room.settings.steal * 1000;
      room.stealEnds = Date.now() + ms;
      room.timer = setTimeout(() => resolve(room), ms);
      broadcast(room);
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

    if (m.t === 'next' && room.phase === 'reveal') {
      room.turn = (room.turn + 1) % room.players.length;
      nextSong(room);
    }

    if (m.t === 'leave') {
      const r = room, leaver = me, i = r.players.indexOf(me), wasTurn = i === r.turn;
      r.players.splice(i, 1);
      room = me = null;
      // host left: the room closes for everyone. In TV mode the TV owns the room, so the next phone becomes host instead.
      if (!r.screens && (i === 0 || !r.players.length)) return closeRoom(r, { by: leaver.name, avatar: leaver.avatar });
      if (!r.players.length) { clearTimeout(r.timer); r.phase = 'lobby'; return broadcast(r); } // TV waits for new players
      if (r.phase === 'lobby') return broadcast(r);
      const n = r.players.length;
      // keep the turn pointing at the same player; in reveal, 'next' will step forward from here
      if (i < r.turn || (wasTurn && r.phase === 'reveal')) r.turn = (r.turn - 1 + n) % n;
      r.turn %= n;
      if (n < 2) { clearTimeout(r.timer); r.phase = 'lobby'; return broadcast(r); } // alone: back to the lobby to invite more
      if (wasTurn && (r.phase === 'guess' || r.phase === 'steal')) { clearTimeout(r.timer); return nextSong(r); } // their song is dropped
      if (r.phase === 'steal' && allActed(r)) return resolve(r);
      broadcast(r);
    }
  });

  ws.on('close', () => { if (screen) room?.screens?.delete(ws); room && broadcast(room); });
});

// ponytail: last-resort guard so one bad message can't end everyone's game; log it and keep serving
process.on('uncaughtException', e => console.error('uncaught', e));

server.listen(PORT, () => {
  const ips = Object.values(os.networkInterfaces()).flat().filter(i => i.family === 'IPv4' && !i.internal);
  console.log(`Needle Drop on http://localhost:${PORT}`);
  for (const i of ips) console.log(`  phones on same wifi: http://${i.address}:${PORT}`);
});
