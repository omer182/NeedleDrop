// Daily challenge: everyone gets the same 10 Bullseye songs today, plays them alone, and lands on one leaderboard.
// One try per phone (its device id), a few per home address. A new set starts at midnight Israel time.
//
// The server is in charge: it hands out one song at a time (just the preview), times the guess itself and only tells
// the year after the guess is in. Starting counts as playing: a refresh carries on where it stopped, clock running.
// Each day is one small JSON file (today's songs and everyone's tries) in DATA_DIR/daily, so it survives a deploy.
import { badName, hiddenNames } from './names.js';
import { mkdirSync, readFileSync, writeFileSync, renameSync, readdirSync, accessSync, constants } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const EARLY_MS = +(process.env.DAILY_EARLY_MS ?? 800); // guesses this soon after a song starts are stray taps (a double tap on "Next song")
const SONGS = 10, GUESS_MS = +process.env.DAILY_GUESS_MS || 20000, GRACE_MS = +(process.env.DAILY_GRACE_MS ?? 3000); // grace: the time a preview takes to start on a slow phone
const TRIES_PER_IP = +process.env.DAILY_PER_IP || 3; // a home shares one address: a few phones may play from it
const BOARD = 20; // leaderboard rows (your own row is added below if you're further down)
const TZ = 'Asia/Jerusalem';
const AVATAR = /^[a-z0-9_-]{1,20}$/;
const ID = /^[a-z0-9]{4,40}$/i;

// the day as YYYY-MM-DD in Israel, and how long until the next one starts
const dayOf = t => new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' }).format(t);
function msToNextDay(now = Date.now()) {
  const today = dayOf(now);
  let lo = now, hi = now + 26 * 3600e3; // bisect for the first moment that's another day (DST-proof)
  while (hi - lo > 1000) { const mid = Math.floor((lo + hi) / 2); if (dayOf(mid) === today) lo = mid; else hi = mid; }
  return hi - now;
}
// how a guess did, for the score boxes and the leaderboard strip: no points (too far off, no guess, a lost double down), else spot on, close, near or far
const mark = g => g.pts <= 0 ? 'zero' : g.off === 0 ? 'bull' : g.off <= 3 ? 'close' : g.off <= 6 ? 'near' : 'far';

export function createDaily({ pool, withPreview, yearPoints, BULL_BONUS, DD_WIN, DD_LOSE, DOUBLE_DOWNS, span, songKey, shuffle }) {
  const dir = join(process.env.DATA_DIR || fileURLToPath(new URL('./data', import.meta.url)), 'daily');
  let on = true;
  try { mkdirSync(dir, { recursive: true }); accessSync(dir, constants.W_OK); }
  catch (e) { on = false; console.warn(`daily challenge off: can't write ${dir} (${e.code})`); }
  const testDates = process.env.DAILY_TEST === '1'; // tests may ask for another day with a header

  const days = new Map(); // date -> { date, songs, tries } (today, plus whatever a test asked for)
  const making = new Map(); // date -> promise while its songs are being picked
  const file = date => join(dir, `${date}.json`);
  const save = day => { const f = file(day.date); writeFileSync(`${f}.tmp`, JSON.stringify(day)); renameSync(`${f}.tmp`, f); };
  // during play, saves are gathered for a moment: one write covers every guess made in that time (a busy day would
  // otherwise rewrite the whole file on every tap). Written out before the server stops
  const dirty = new Map(), FLUSH_MS = 2000;
  const flush = () => { for (const day of dirty.values()) try { save(day); } catch (e) { console.error('daily save failed', e.message); } dirty.clear(); };
  const saveSoon = day => { if (!dirty.size) setTimeout(flush, FLUSH_MS).unref(); dirty.set(day.date, day); };
  for (const sig of ['SIGTERM', 'SIGINT']) process.once(sig, () => { flush(); process.exit(0); });
  const hidden = hiddenNames(dir);
  function read(date) { try { return JSON.parse(readFileSync(file(date), 'utf8')); } catch { return null; } }

  // pick today's songs: shuffled from the whole mix, each one with a working preview, nothing that was ever in a
  // daily before (once every song has had its turn, the ones from longest ago come back), and one song per artist. Saved before anyone plays, so a restart mid-day keeps the same set
  async function make(date) {
    const used = new Map(); // song -> the last day it was in
    const names = readdirSync(dir).filter(f => /^\d{4}-\d{2}-\d{2}\.json$/.test(f) && f < `${date}.json`).sort();
    for (const f of names) for (const s of read(f.slice(0, 10))?.songs ?? []) used.set(songKey(s), f);
    const songs = [], artists = new Set();
    let fails = 0;
    const all = shuffle([...pool]), last = s => used.get(songKey(s)) ?? '';
    for (const s of [...all.filter(s => !last(s)), ...all.filter(last).sort((a, b) => last(a) < last(b) ? -1 : last(a) > last(b) ? 1 : 0)]) {
      if (songs.length === SONGS) break;
      if (artists.has(s.artist.toLowerCase())) continue;
      const ok = await withPreview(s);
      if (ok === undefined) { if (++fails > 8) throw new Error('song service unreachable'); continue; }
      if (!ok) continue;
      artists.add(s.artist.toLowerCase());
      songs.push({ artist: s.artist, title: s.title, year: s.year, preview: s.preview, art: s.art ?? null, he: !!s.he, id: s.id ?? null });
    }
    if (songs.length < SONGS) throw new Error('not enough songs');
    const day = { date, songs, tries: {} };
    save(day);
    return day;
  }
  async function dayFor(date) {
    if (days.has(date)) return days.get(date);
    const saved = read(date);
    if (saved) { days.set(date, saved); return saved; }
    if (!making.has(date)) making.set(date, make(date).finally(() => making.delete(date)));
    const day = await making.get(date);
    days.set(date, day);
    for (const d of days.keys()) if (d < date && !testDates) days.delete(d); // yesterday is on disk; no need to keep it
    return day;
  }

  // each player's own record: finished tries from the days before `date`, by device id. Read from the saved days once a day,
  // and scored again from the guesses with today's points, so an old game counts the same as a new one
  const ptsOf = (off, dd) => off == null ? 0 : off === 0 ? yearPoints(0) + (dd ? DD_WIN : BULL_BONUS) : dd ? -DD_LOSE : yearPoints(off);
  let past = { date: '', by: new Map() };
  function pastOf(date) {
    if (past.date === date) return past.by;
    flush(); // yesterday's last guesses may still be waiting to be written
    const by = new Map();
    for (const f of readdirSync(dir).filter(f => /^\d{4}-\d{2}-\d{2}\.json$/.test(f) && f < `${date}.json`).sort())
      for (const [id, t] of Object.entries(read(f.slice(0, 10))?.tries ?? {})) if (t.done) {
        if (!by.has(id)) by.set(id, []);
        by.get(id).push({ date: f.slice(0, 10), points: t.guesses.reduce((n, g) => Math.max(0, n + ptsOf(g.off, g.dd)), 0) });
      }
    past = { date, by };
    return by;
  }
  const dayBefore = date => new Date(Date.parse(date) - 864e5).toISOString().slice(0, 10);
  // best: before today (null on a first day). streak: days finished in a row, up to today, or yesterday while today is still open
  function ownRecord(id, date, t) {
    const mine = pastOf(date).get(id) ?? [], on = new Set(mine.map(p => p.date));
    let streak = t?.done ? 1 : 0;
    for (let d = dayBefore(date); on.has(d); d = dayBefore(d)) streak++;
    return { best: mine.reduce((b, p) => !b || p.points > b.points ? p : b, null), streak, played: mine.length + (t?.done ? 1 : 0) };
  }

  // a song that ran out of time counts as no guess (the double down isn't spent). Then the next one waits for "next"
  function settle(t, day, now = Date.now()) {
    if (t.shownAt && now > t.shownAt + GUESS_MS + GRACE_MS) record(t, day, null, false, GUESS_MS);
  }
  function record(t, day, year, dd, ms) {
    const song = day.songs[t.i], off = year == null ? null : Math.abs(year - song.year);
    const pts = ptsOf(off, dd);
    t.points = Math.max(0, t.points + pts); // like a party game: a lost double down can't take you below zero
    t.ms += ms;
    if (dd) t.dd--;
    t.guesses.push({ year, dd, off, pts, ms });
    t.i++; t.shownAt = null;
    if (t.i >= SONGS) t.done = Date.now();
  }
  // what the player sees after a song: the answer, their points, and how everyone who played it before them guessed
  function reveal(t, day, n) {
    const song = day.songs[n], g = t.guesses[n];
    const crowd = Object.values(day.tries).filter(o => o !== t && o.guesses[n]?.year != null).map(o => o.guesses[n].year).slice(0, 300);
    return { n, year: song.year, artist: song.artist, title: song.title, art: song.art, preview: song.preview, he: song.he, id: song.id ?? null, guess: g.year, dd: g.dd, off: g.off, pts: g.pts, crowd };
  }
  const songMsg = (t, day, now = Date.now()) => ({ n: t.i, preview: day.songs[t.i].preview, left: Math.max(0, t.shownAt + GUESS_MS - now) });
  // finished tries, best first; a tie goes to whoever locked in faster overall
  const ranked = (day, me) => { const h = hidden(); return Object.values(day.tries).filter(t => t.done && (t === me || !h.has(t.name.toLowerCase()))).sort((a, b) => b.points - a.points || a.ms - b.ms || a.done - b.done); };
  function board(day, me) {
    const all = ranked(day, me), row = (t, i) => ({ rank: i + 1, name: t.name, avatar: t.avatar, points: t.points, marks: t.guesses.map(mark), me: t === me || undefined });
    const rows = all.slice(0, BOARD).map(row);
    const mine = me ? all.indexOf(me) : -1;
    if (mine >= BOARD) rows.push(row(me, mine));
    return { rows, players: all.length, rank: mine >= 0 ? mine + 1 : null };
  }
  // the whole picture for one phone: nothing played yet, mid-game (a song playing, or waiting for the next), or done
  function status(day, t) {
    const base = { on: true, date: day.date, songs: SONGS, nextIn: msToNextDay(), span, guessMs: GUESS_MS, doubleDowns: DOUBLE_DOWNS };
    if (!t) return { ...base, state: 'new', ...board(day, null) }; // not played yet: the leaderboard is open to look at (no songs in it)
    settle(t, day);
    const mine = { name: t.name, avatar: t.avatar, points: t.points, dd: t.dd, n: t.i, marks: t.guesses.map(g => ({ t: mark(g), pts: g.pts })) };
    if (t.done) return { ...base, state: 'done', me: mine, ...board(day, t), history: t.guesses.map((g, n) => reveal(t, day, n)) };
    return { ...base, state: 'play', ...board(day, t), me: mine, song: t.shownAt ? songMsg(t, day) : null, last: t.i ? reveal(t, day, t.i - 1) : null,
      preload: t.shownAt ? undefined : day.songs[t.i].preview }; // between songs: the next clip (just the sound), so it plays the moment its clock starts
  }

  // the device id also lives in a cookie the server sets: Safari clears a page's own storage after a week away, not this
  const cookieId = req => { const c = /(?:^|;\s*)nd_id=([a-z0-9]{4,40})(?:;|$)/i.exec(req.headers.cookie ?? ''); return c?.[1]; };
  const json = (res, code, body) => { res.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' }); res.end(JSON.stringify(body)); };
  const body = req => new Promise(res => {
    let s = '';
    req.on('data', d => { s += d; if (s.length > 2048) req.destroy(); });
    req.on('end', () => { try { res(JSON.parse(s)); } catch { res({}); } });
    req.on('error', () => res({}));
  });

  // GET /api/daily?id=…  POST /api/daily/start {id,name,avatar}  POST /api/daily/next {id}  POST /api/daily/guess {id,year,dd}
  async function handle(req, res, url, ip) {
    if (!on) return json(res, 200, { on: false });
    const post = req.method === 'POST', m = post ? await body(req) : Object.fromEntries(url.searchParams);
    const id = cookieId(req) ?? String(m.id ?? '');
    if (!ID.test(id)) return json(res, 400, { error: 'Bad device id' });
    res.setHeader('set-cookie', `nd_id=${id}; Path=/api/daily; Max-Age=34560000; HttpOnly; SameSite=Lax${req.headers['cf-connecting-ip'] ? '; Secure' : ''}`); // 400 days, renewed on every visit
    const asked = testDates && req.headers['x-daily-date'];
    const date = asked && /^\d{4}-\d{2}-\d{2}$/.test(asked) ? asked : dayOf(Date.now());
    let day;
    try { day = await dayFor(date); }
    catch { return json(res, 503, { error: "Today's songs aren't ready. Try again in a minute" }); }
    const t = day.tries[id];
    const full = t => { const s = status(day, t); return { ...s, own: ownRecord(id, date, t), ...(id !== m.id && { id }) }; }; // id: the page lost its own, here it is back
    const action = url.pathname.slice('/api/daily'.length);

    if (!post && action === '') return json(res, 200, full(t));
    if (!post) return json(res, 405, { error: 'POST only' });

    if (action === '/start') {
      if (t) return json(res, 200, full(t)); // one try a day: a second start just carries on (or shows the result)
      const name = String(m.name ?? '').trim().slice(0, 20);
      if (!name) return json(res, 400, { error: 'Pick a name' });
      if (badName(name)) return json(res, 400, { error: 'Pick another name, this one goes on a public leaderboard' });
      if (Object.values(day.tries).filter(o => o.ip === ip).length >= TRIES_PER_IP) return json(res, 429, { error: 'Too many tries from this network today. Come back tomorrow' });
      const avatar = AVATAR.test(m.avatar ?? '') ? m.avatar : null;
      const fresh = day.tries[id] = { name, avatar, ip, at: Date.now(), i: 0, shownAt: Date.now(), points: 0, ms: 0, dd: DOUBLE_DOWNS, guesses: [], done: 0 };
      saveSoon(day);
      return json(res, 200, full(fresh));
    }
    if (!t) return json(res, 409, { error: 'Start the challenge first' });
    settle(t, day);

    if (action === '/next') { // the next song starts now (and its clock with it)
      if (!t.done && !t.shownAt) { t.shownAt = Date.now(); saveSoon(day); }
      return json(res, 200, full(t));
    }
    if (action === '/guess') {
      if (t.done || !t.shownAt) return json(res, 200, full(t)); // too late, already in, or out of time: here's where things stand
      if (Date.now() - t.shownAt < EARLY_MS) return json(res, 200, full(t)); // a lock in before the song could be heard is a stray tap: ignore it
      const [lo, hi] = span;
      const year = m.year == null ? null : Math.max(lo, Math.min(hi, Math.round(+m.year) || lo));
      const dd = year != null && !!m.dd && t.dd > 0;
      const n = t.i;
      record(t, day, year, dd, Math.min(GUESS_MS, Date.now() - t.shownAt));
      saveSoon(day);
      return json(res, 200, { ...full(t), last: reveal(t, day, n) });
    }
    return json(res, 404, { error: 'Unknown' });
  }
  return { handle };
}
