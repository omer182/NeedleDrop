// Smoke test: two players join, start, first player places a song, the other tries to steal, turn passes on.
import { spawn } from 'node:child_process';
import assert from 'node:assert';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';

const PORT = 3999;
// start a server and wait until it says it's listening (or fail: no guessing how long a slow machine needs)
function serve(env) {
  const child = spawn('node', ['server.js'], { env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'inherit'] });
  return new Promise((res, rej) => {
    const t = setTimeout(() => rej(new Error(`server on port ${env.PORT} did not start within 15s`)), 15000);
    child.once('exit', code => { clearTimeout(t); rej(new Error(`server on port ${env.PORT} exited (${code}) before listening`)); });
    child.stdout.on('data', function seen(d) {
      if (!String(d).includes('Needle Drop on')) return;
      clearTimeout(t); child.stdout.off('data', seen); child.stdout.resume();
      res(child);
    });
  });
}
const srv = await serve({ PORT, COUNTDOWN: 600, FIRST: 0, MODE: 'timeline' }); // most of these tests play Timeline; real rooms default to Bullseye

function player() { return player2(PORT); }
// lobby: the guests tap Ready, and the host sees it before starting
async function readyUp(host, ...guests) {
  for (const g of guests) g.send({ t: 'ready' });
  await host.until(m => m.players?.length > guests.length && m.players.slice(1).every(p => p.ready));
}
function player2(port) {
  const ws = new WebSocket(`ws://localhost:${port}`);
  const waiters = [];
  ws.onmessage = e => { const m = JSON.parse(e.data); waiters.forEach(w => w(m)); };
  const until = pred => new Promise((res, rej) => {
    const at = new Error().stack.split('\n')[4]?.trim(); // the test line that's waiting
    const t = setTimeout(() => rej(new Error(`timed out waiting for ${pred} (${at})`)), 20000); // a hang names the step instead of freezing
    waiters.push(function w(m) { if (pred(m)) { clearTimeout(t); waiters.splice(waiters.indexOf(w), 1); res(m); } });
  });
  const send = m => ws.send(JSON.stringify(m));
  const open = new Promise((res, rej) => { // a socket that can't connect fails the run by name instead of hanging it
    const t = setTimeout(() => rej(new Error(`socket to port ${port} did not open within 10s`)), 10000);
    ws.onopen = () => { clearTimeout(t); res(); };
    ws.onerror = () => { clearTimeout(t); rej(new Error(`socket to port ${port} failed to open`)); };
  });
  return { ws, until, send, open };
}

// a phone that goes offline during a game keeps its seat and points, nobody waits for it, and it can come back.
// Takes a while (the server looks for absent players every 5s), so it runs next to the other tests
async function awayTest() {
  const port = PORT + 20, kid = await serve({ PORT: port, COUNTDOWN: 0, FIRST: 0, KICK_AFTER: 1000, YEAR_REVEAL: 300, REVEAL: 300 });
  const wait = ms => new Promise(r => setTimeout(r, ms));
  async function room(mode) {
    const ps = [player2(port), player2(port), player2(port)];
    await Promise.all(ps.map(p => p.open));
    ps[0].send({ t: 'join', name: 'A0', id: `${mode}0`, settings: { mode } });
    const { code } = await ps[0].until(m => m.code);
    ps.slice(1).forEach((p, i) => p.send({ t: 'join', name: `A${i + 1}`, room: code, id: `${mode}${i + 1}` }));
    await readyUp(ps[0], ps[1], ps[2]);
    return { ps, code, back: async i => { const p = player2(port); await p.open; p.send({ t: 'join', name: `A${i}`, room: code, id: `${mode}${i}` }); return p; } };
  }
  async function bullseye() {
    const { ps: [h, g, off], back } = await room('years');
    h.send({ t: 'start' });
    for (const r of [1, 2]) { // A2 plays the first song, then drops
      await h.until(m => m.phase === 'guess' && m.round === r);
      if (r === 2) off.ws.close();
      const rev = h.until(m => m.phase === 'reveal' && m.round === r);
      for (const p of r === 1 ? [h, g, off] : [h, g]) p.send({ t: 'year', year: 1990 });
      var points = (await rev).players[2].score; // the second reveal comes without A2: nobody waits for an offline phone
    }
    await wait(7000); // far longer than KICK_AFTER, and past the server's next look
    const p = await back(2), m = await p.until(m => m.players || m.closed || m.error);
    assert.ok(m.players, `an offline player can come back to a running game (got ${JSON.stringify(m)})`);
    assert.deepEqual([m.players.length, m.you, m.players[2].score], [3, 2, points], 'same seat, same points');
  }
  async function timeline() {
    const { ps: [h, off, g] } = await room('timeline');
    h.send({ t: 'start' });
    await h.until(m => m.phase === 'guess' && m.turn === 0);
    off.ws.close();
    const next = g.until(m => m.phase === 'guess' && m.turn !== 0);
    h.send({ t: 'place', index: 0 });
    await g.until(m => m.phase === 'steal');
    g.send({ t: 'pass' });
    const m = await next;
    assert.deepEqual([m.turn, m.players.length], [2, 3], "an offline player's turn is skipped, their seat stays");
  }
  async function lobby() {
    const { ps: [h, off] } = await room('years');
    const gone = h.until(m => m.gone);
    off.ws.close();
    assert.equal((await gone).gone.name, 'A1', 'in the lobby, offline too long still means out');
  }
  try { await Promise.all([bullseye(), timeline(), lobby()]); } finally { kid.kill(); }
}

const away = awayTest();
away.catch(() => {}); // reported where it's awaited, at the end
try {
  const a = player(), b = player();
  await Promise.all([a.open, b.open]);

  a.send({ t: 'join', name: 'Ann' });
  const { code } = await a.until(m => m.phase === 'lobby');
  a.send({ t: 'start' }); // alone: refused
  assert.match((await a.until(m => m.error)).error, /at least 2 players/);
  b.send({ t: 'join', name: 'Ben', room: code });
  await a.until(m => m.players.length === 2);
  b.send({ t: 'start' }); // only the host (Ann, first in) may start
  assert.match((await b.until(m => m.error)).error, /Only the host/);

  // someone else can't take a seat that's in use
  const c = player();
  await c.open;
  c.send({ t: 'join', name: 'Ann', room: code, id: 'other-phone' });
  assert.match((await c.until(m => m.error)).error, /already in this room/);

  // the host nudges Ben, who isn't ready yet: Ben's phone hears about it. Only the host can nudge, and only once every few seconds
  let nudges = 0, annNudged = false;
  b.ws.addEventListener('message', e => { if (JSON.parse(e.data).nudge) nudges++; });
  a.ws.addEventListener('message', e => { if (JSON.parse(e.data).nudge) annNudged = true; });
  b.send({ t: 'nudge', name: 'Ann' });
  a.send({ t: 'nudge', name: 'Ben' });
  assert.equal((await b.until(m => m.nudge)).nudge.name, 'Ann');
  a.send({ t: 'nudge', name: 'Ben' });
  await new Promise(r => setTimeout(r, 300));
  assert.equal(nudges, 1, 'a second nudge right away is dropped');
  assert.equal(annNudged, false, 'a guest cannot nudge');

  a.send({ t: 'start' }); // Ben isn't ready yet
  assert.match((await a.until(m => m.error)).error, /Waiting for Ben to get ready/);
  b.send({ t: 'ready', ready: false });
  b.send({ t: 'ready' });
  assert.equal((await a.until(m => m.players[1].ready)).players[0].ready, false, 'the host needs no Ready');
  a.send({ t: 'start' });
  const cd = await a.until(m => m.phase === 'loading');
  assert.ok(cd.startLeft > 0 && cd.startLeft <= 600, 'countdown sent with the start');
  const g = await a.until(m => m.phase === 'guess');
  assert.equal(g.turn, 0);
  assert.ok(g.current.preview.startsWith('https://'), 'has a preview');
  assert.equal(g.current.year, undefined, 'year hidden while guessing');

  // reactions reach everyone; unknown ones are dropped
  b.send({ t: 'react', r: 'bomb' });
  b.send({ t: 'react', r: 'fire' });
  assert.deepEqual((await a.until(m => m.react)).react, { r: 'fire', name: 'Ben', avatar: '' });

  b.send({ t: 'place', index: 0 }); // not Ben's turn: ignored
  a.send({ t: 'place', index: 0 }); // Ann places before her one card
  const st = await b.until(m => m.phase === 'steal');
  assert.equal(st.guess, 0);
  assert.equal(st.current.year, undefined, 'year hidden during steal window');
  b.send({ t: 'steal', index: 0 }); // same spot as Ann: rejected
  b.send({ t: 'steal', index: 1 }); // Ben bets after her card; he's the only one who can act, so it resolves now
  const r = await a.until(m => m.phase === 'reveal');
  assert.ok(r.revealLeft > 0, 'reveal countdown sent: the next song starts by itself');
  const first = g.players[0].cards[0], y = r.current.year;
  assert.equal(r.result.ok, y <= first.year, 'placement judged by year');
  assert.equal(r.players[0].cards.length, r.result.ok ? 2 : 1);
  assert.equal(r.players[0].score, r.result.ok ? 1 : 0, "the starting card is not a point");
  assert.equal(r.players[1].tokens, r.result.thief ? 3 : 2, 'a missed steal costs one; a landed steal comes back');
  assert.equal(r.result.thief, r.result.ok ? null : 'Ben', 'wrong placement + right steal = stolen');
  assert.equal(r.players[1].cards.length, r.result.ok ? 1 : 2);
  assert.equal(r.result.player, 'Ann', 'summary names whose turn it was');
  assert.deepEqual(r.result.stealers, [{ name: 'Ben', ok: !r.result.ok }], 'summary lists each steal and whether it was right');
  assert.deepEqual(r.players[1].cards.map(c => c.year), r.players[1].cards.map(c => c.year).toSorted(), 'thief timeline sorted');

  const g2 = await b.until(m => m.phase === 'guess');
  assert.equal(g2.turn, 1);
  b.send(null); b.send([1]); b.send({ t: 42 }); // junk must not break anything

  // rejoin with same name takes the seat back
  const b2 = player();
  await b2.open;
  b2.send({ t: 'join', name: 'Ben', room: code });
  assert.equal((await b2.until(m => m.code)).you, 1);

  // Ben leaves mid-game: Ann is alone, so the room drops back to the lobby
  b2.send({ t: 'leave' });
  const left = await a.until(m => m.phase === 'lobby');
  assert.deepEqual(left.players.map(p => p.name), ['Ann']);

  // the host leaving closes the room for everyone left in it
  c.send({ t: 'join', name: 'Cat', room: code, id: 'cat' });
  await a.until(m => m.players.length === 2);
  a.send({ t: 'leave' });
  assert.equal((await c.until(m => m.closed)).closed.by, 'Ann');
  c.send({ t: 'start' }); // stale room: ignored, must not crash the server
  c.send({ t: 'join', name: 'Cat', id: 'cat' });
  assert.equal((await c.until(m => m.phase === 'lobby')).players.length, 1, 'server still alive, new room works');

  // heartbeat: app-level ping gets a pong
  c.send({ t: 'ping' });
  await c.until(m => m.pong);

  // game over -> players vote for another round -> host starts it (WIN=1: the first card won ends the game.
  // X takes the gap before their starting card and Y steals the one after it, so one of them always wins it)
  const srv2 = await serve({ PORT: PORT + 1, WIN: 1, COUNTDOWN: 0, FIRST: 0, MODE: 'timeline' });
  const x = player2(PORT + 1), yy = player2(PORT + 1);
  await Promise.all([x.open, yy.open]);
  x.send({ t: 'join', name: 'X' });
  const { code: code2 } = await x.until(m => m.phase === 'lobby');
  yy.send({ t: 'join', name: 'Y', room: code2 });
  await x.until(m => m.players.length === 2);
  await readyUp(x, yy);
  x.send({ t: 'start' });
  await x.until(m => m.phase === 'guess');
  x.send({ t: 'place', index: 0 });
  await yy.until(m => m.phase === 'steal');
  yy.send({ t: 'steal', index: 1 });
  const over = await yy.until(m => m.phase === 'over');
  assert.ok(over.players.some(p => p.score === 1), 'one card won ends a WIN=1 game');
  yy.send({ t: 'vote' });
  assert.equal((await x.until(m => m.players[1].ready)).players[1].ready, true, 'vote is broadcast');
  // a newcomer can join while the winner screen is up: they wait for the next game, outside the last one's standings
  const z = player2(PORT + 1);
  await z.open;
  z.send({ t: 'join', name: 'Zed', room: code2, id: 'zed' });
  const zl = await z.until(m => m.players?.length === 3);
  assert.equal(zl.phase, 'over');
  assert.deepEqual(zl.players.map(p => p.late), [false, false, true], 'only the newcomer is marked late');
  assert.equal(zl.players[2].score, 0);
  assert.deepEqual(zl.final.map(p => p.name), ['X', 'Y'], 'the frozen result is the game that was played');
  x.send({ t: 'start' }); // the newcomer hasn't said they're in yet
  assert.match((await x.until(m => m.error)).error, /Waiting for Zed/);
  z.send({ t: 'profile', name: 'Zoe' }); // their lobby works, Edit included
  await x.until(m => m.players[2]?.name === 'Zoe');
  z.send({ t: 'ready' }); // the lobby's Ready counts as a vote for the next game
  assert.equal((await x.until(m => m.players[2]?.ready)).players[2].ready, true);
  // host changes the rules between games; values are clamped; others can't
  yy.send({ t: 'settings', tokens: 9 });
  assert.match((await yy.until(m => m.error)).error, /Only the host/);
  x.send({ t: 'settings', tokens: 5, steal: 99, win: 'lots' });
  const set = await yy.until(m => m.settings?.tokens === 5);
  assert.deepEqual(set.settings, { win: 1, tokens: 5, steal: 60, place: 30, songs: 10, guess: 20, music: 'mix', mode: 'timeline' }, 'clamped, junk ignored');
  x.send({ settings: 1, t: 'settings', music: 'k-pop' });
  x.send({ t: 'settings', music: 'rock,intl,polka' }); // a few lists: kept in a fixed order, junk dropped
  assert.equal((await yy.until(m => m.settings?.music !== 'mix')).settings.music, 'intl,rock');
  x.send({ t: 'settings', music: 'he,intl,rock' }); // every list picked is just Mix
  assert.equal((await yy.until(m => m.settings?.music === 'mix')).settings.music, 'mix');
  x.send({ t: 'settings', music: 'he' }); // Israeli songs only
  assert.equal((await yy.until(m => m.settings?.music !== 'mix')).settings.music, 'he', 'song pool setting, junk ignored');
  const hegP = yy.until(m => m.phase === 'guess'); // listen first: with clips saved ahead, the song can land in the same instant as 'loading'
  x.send({ t: 'start' });
  const again = await yy.until(m => m.phase === 'loading');
  assert.equal(again.players[1].ready, false, 'votes reset for the new game');
  assert.equal(again.players[1].tokens, 5, 'new game uses the new steal count');
  assert.deepEqual(again.players.map(p => [p.name, p.late]), [['X', false], ['Y', false], ['Zoe', false]], 'the newcomer plays the next game');
  const heg = await hegP;
  assert.ok(heg.current.preview.startsWith('https://'), 'Israeli pool plays a pinned track');
  assert.match(heg.players[0].cards[0].artist, /[֐-׿]/, 'starting card comes from the Israeli list');
  srv2.kill();

  // TV mode: the TV owns the room and watches (you = -1); phones see tv: true
  const tv = player(), p1 = player(), p2 = player();
  await Promise.all([tv.open, p1.open, p2.open]);
  tv.send({ t: 'tv' });
  const tvl = await tv.until(m => m.phase === 'lobby');
  assert.equal(tvl.you, -1);
  assert.equal(tvl.players.length, 0);
  p1.send({ t: 'join', name: 'P1', room: tvl.code, id: 'p1' });
  p2.send({ t: 'join', name: 'P2', room: tvl.code, id: 'p2' });
  const [both] = await Promise.all([p2.until(m => m.players.length === 2), tv.until(m => m.players.length === 2)]); // wait on both at once: no missed message
  assert.equal(both.tv, true, 'phones know a TV is in charge');
  p1.send({ t: 'leave' }); // host phone leaves: room stays, P2 becomes host
  assert.deepEqual((await tv.until(m => m.players.length === 1)).players.map(p => p.name), ['P2']);
  tv.send({ t: 'leave' }); // the TV leaving closes it for the phones
  assert.equal((await p2.until(m => m.closed)).closed.tv, true);
  // a socket that was a TV, then joins a normal room as a player, then disconnects: must not crash the server
  const ex = player();
  await ex.open;
  ex.send({ t: 'tv' });
  await ex.until(m => m.you === -1);
  ex.send({ t: 'leave' });
  ex.send({ t: 'join', name: 'Ex', id: 'ex' });
  await ex.until(m => m.you === 0);
  ex.ws.close();
  await new Promise(r => setTimeout(r, 300));
  const alive = player();
  await alive.open;
  alive.send({ t: 'join', name: 'Alive', id: 'alive' });
  await alive.until(m => m.phase === 'lobby');

  // the active player runs out of time: the turn becomes a miss and the others get a free steal window
  const t1 = player(), t2 = player();
  await Promise.all([t1.open, t2.open]);
  t1.send({ t: 'join', name: 'Slow', id: 'slow' });
  const { code: tc } = await t1.until(m => m.phase === 'lobby');
  t2.send({ t: 'join', name: 'Quick', room: tc, id: 'quick' });
  await t1.until(m => m.players.length === 2);
  t1.send({ t: 'settings', place: 1 }); // clamped to the 10s minimum
  assert.equal((await t1.until(m => m.settings.place !== 30)).settings.place, 10);
  await readyUp(t1, t2);
  t1.send({ t: 'start' });
  const tg = await t1.until(m => m.phase === 'guess');
  assert.ok(tg.placeLeft > 8000 && tg.placeLeft <= 10000, 'place countdown sent');
  const ts = await t2.until(m => m.phase === 'steal');
  assert.equal(ts.guess, null, 'no spot locked in');
  t2.send({ t: 'steal', index: null });
  const tr = await t1.until(m => m.phase === 'reveal');
  assert.equal(tr.result.timeout, true);
  assert.equal(tr.result.ok, false);
  assert.equal(tr.players[0].cards.length, 1, 'a timed-out turn earns nothing');
  assert.equal((await t2.until(m => m.phase === 'guess')).turn, 1, 'next round starts by itself after the summary');
  t1.send({ t: 'leave' });

  // two players can't have the same icon
  const i1 = player(), i2 = player();
  await Promise.all([i1.open, i2.open]);
  i1.send({ t: 'join', name: 'I1', id: 'i1', avatar: 'bowie' });
  const { code: ic } = await i1.until(m => m.phase === 'lobby');
  i2.send({ t: 'taken', room: ic });
  assert.deepEqual((await i2.until(m => m.taken)).taken, ['bowie']);
  i2.send({ t: 'join', name: 'I2', room: ic, id: 'i2', avatar: 'bowie' });
  const te = await i2.until(m => m.error);
  assert.match(te.error, /already has that icon/);
  i2.send({ t: 'join', name: 'I2', room: ic, id: 'i2', avatar: 'amy' });
  assert.deepEqual((await i1.until(m => m.players?.length === 2)).players.map(p => p.avatar), ['bowie', 'amy']);

  // in the lobby you can change your name or icon, with the same rules as joining
  i2.send({ t: 'profile', name: 'I1', avatar: 'amy' });
  assert.match((await i2.until(m => m.error)).error, /"I1" is already in this room/);
  i2.send({ t: 'profile', name: 'I2', avatar: 'bowie' });
  assert.match((await i2.until(m => m.error)).error, /already has that icon/);
  i2.send({ t: 'profile', name: '   ', avatar: 'amy' });
  assert.match((await i2.until(m => m.error)).error, /Pick a name/);
  i2.send({ t: 'profile', name: 'Izzy', avatar: 'prince' });
  assert.deepEqual((await i1.until(m => m.players?.[1]?.name === 'Izzy')).players.map(p => [p.name, p.avatar]), [['I1', 'bowie'], ['Izzy', 'prince']]);
  i2.send({ t: 'profile', name: 'Izzy', avatar: '"><img src=x>' });
  assert.equal((await i1.until(m => m.players?.[1])).players[1].avatar, 'prince', 'an icon id that is not a plain word keeps the old icon');
  i2.ws.close(); // the new name is the seat now: the same device takes it back after a refresh
  const i3 = player();
  await i3.open;
  i3.send({ t: 'join', name: 'Izzy', room: ic, id: 'i2', avatar: 'prince' });
  assert.equal((await i3.until(m => m.players)).players.length, 2, 'rejoining under the new name takes the same seat');
  i1.send({ t: 'leave' });

  // two stealers can't take the same gap: the second would only lose a steal
  const d1 = player(), d2 = player(), d3 = player();
  await Promise.all([d1.open, d2.open, d3.open]);
  d1.send({ t: 'join', name: 'D1', id: 'd1' });
  const { code: dc } = await d1.until(m => m.phase === 'lobby');
  d2.send({ t: 'join', name: 'D2', room: dc, id: 'd2' });
  d3.send({ t: 'join', name: 'D3', room: dc, id: 'd3' });
  await d1.until(m => m.players.length === 3);
  await readyUp(d1, d2, d3);
  d1.send({ t: 'start' });
  await d1.until(m => m.phase === 'guess');
  d1.send({ t: 'place', index: 0 });
  await d2.until(m => m.phase === 'steal');
  d2.send({ t: 'steal', index: 1 });
  await d3.until(m => m.steals?.length === 1);
  d3.send({ t: 'steal', index: 1 });
  assert.match((await d3.until(m => m.error)).error, /already stole that spot/);
  d3.send({ t: 'steal', index: null }); // passing still works and ends the window
  const dr = await d1.until(m => m.phase === 'reveal');
  assert.equal(dr.players[2].tokens, 3, 'the refused steal cost nothing');
  d1.send({ t: 'leave' });

  // TV room: 4 players max, and the TV sees the active phone's pick and scroll live
  const scr = player();
  await scr.open;
  scr.send({ t: 'tv', settings: { mode: 'timeline', music: 'rock' } });
  const tvFirst = await scr.until(m => m.code), tvc = tvFirst.code;
  assert.equal(tvFirst.settings.music, 'rock', 'a new TV room starts with the rules picked on the TV');
  const four = [player(), player(), player(), player(), player()];
  await Promise.all(four.map(f => f.open));
  for (const [i, f] of four.slice(0, 4).entries()) { f.send({ t: 'join', name: `P${i}`, room: tvc, id: `p${i}` }); await scr.until(m => m.players.length === i + 1); }
  // icons are unique per room: the form can ask which are gone, and a taken one is refused
  four[4].send({ t: 'taken', room: tvc });
  assert.deepEqual((await four[4].until(m => m.taken)).taken, [], 'bare joins have no icon');
  four[4].send({ t: 'join', name: 'P4', room: tvc, id: 'p4' });
  assert.match((await four[4].until(m => m.error)).error, /full \(4 players max\)/);
  await readyUp(four[0], ...four.slice(1, 4));
  four[0].send({ t: 'settings', win: 5 }); // a TV room's rules live on the TV
  assert.match((await four[0].until(m => m.error)).error, /on the TV/);
  scr.send({ t: 'settings', win: 5 });
  assert.equal((await four[0].until(m => m.settings?.win === 5)).settings.win, 5, 'the TV sets the rules');
  four[0].send({ t: 'start' });
  await scr.until(m => m.phase === 'guess');
  four[1].send({ t: 'peek', pick: 0, scroll: 0.5 }); // not their turn: not relayed
  four[0].send({ t: 'peek', pick: 1, scroll: 2 });
  assert.deepEqual((await scr.until(m => m.peek)).peek, { turn: 0, pick: 1, scroll: 1 }, 'relayed, clamped');
  scr.send({ t: 'leave' });

  // Bullseye: everyone picks a year at once; closer = more points, and the round ends once everyone has locked in
  const y1 = player(), y2 = player();
  await Promise.all([y1.open, y2.open]);
  y1.send({ t: 'join', name: 'Y1', id: 'y1' });
  const { code: yc } = await y1.until(m => m.phase === 'lobby');
  y2.send({ t: 'join', name: 'Y2', room: yc, id: 'y2' });
  await y1.until(m => m.players?.length === 2);
  y2.send({ t: 'settings', mode: 'years' }); // only the host
  assert.match((await y2.until(m => m.error)).error, /Only the host/);
  y1.send({ t: 'settings', mode: 'years', songs: 99 });
  const ys = await y1.until(m => m.settings?.mode === 'years');
  assert.equal(ys.win, 30, 'win = songs in the game, clamped');
  await readyUp(y1, y2);
  y1.send({ t: 'start' });
  const yg = await y1.until(m => m.phase === 'guess');
  assert.equal(yg.current.year, undefined, 'year hidden while guessing');
  assert.equal(yg.round, 1, 'song 1 of the game');
  assert.deepEqual(yg.players.map(p => p.cards.length), [0, 0], 'no starting cards');
  assert.ok(yg.placeLeft > 15000 && yg.placeLeft <= 20000, 'everyone gets the guess time');
  y1.send({ t: 'year', year: 1990 });
  const yw = await y2.until(m => m.players?.[0].acted);
  assert.equal(yw.phase, 'guess', 'waits for everyone');
  assert.equal(yw.result, null, "nobody sees anyone's guess yet");
  y1.send({ t: 'year', year: 2000 }); // a second guess is ignored
  assert.equal(yg.players[1].dd, 2, 'two double downs each');
  y2.send({ t: 'year', year: 1500, dd: true }); // clamped to the ruler, and doubled down
  const yr = await y1.until(m => m.phase === 'reveal' || m.phase === 'over');
  const [yg1, yg2] = yr.result.guesses, real = yr.current.year;
  assert.equal(yg1.year, 1990);
  assert.equal(yg2.year, yr.span[0], 'clamped to the start of the ruler');
  const pts = off => [20, 15, 13, 11, 9, 7, 5, 4, 3, 2, 1][off] ?? 0;
  assert.equal(yg1.pts, 1990 === real ? 20 : pts(Math.abs(1990 - real)), 'spot on is 20');
  assert.equal(yr.players[0].score, yg1.pts, 'score = points');
  const off2 = Math.abs(yg2.year - real);
  assert.equal(yg2.dd, true);
  assert.equal(yg2.pts, off2 === 0 ? 30 : 0, 'double down: 30 spot on, 0 otherwise');
  assert.equal(yr.players[1].score, Math.max(0, yg2.pts), 'never below zero');
  assert.equal(yr.players[1].dd, 1, 'one double down used');
  y1.send({ t: 'leave' });

  // Bullseye rooms take up to 8; a room that size can't switch to Timeline (4 max)
  const crowd = Array.from({ length: 9 }, player);
  await Promise.all(crowd.map(c => c.open));
  crowd[0].send({ t: 'join', name: 'C0', settings: { mode: 'years' } });
  const { code: cc } = await crowd[0].until(m => m.code);
  for (let i = 1; i < 8; i++) { crowd[i].send({ t: 'join', name: `C${i}`, room: cc, id: `c${i}` }); await crowd[0].until(m => m.players?.length === i + 1); }
  crowd[8].send({ t: 'join', name: 'C8', room: cc, id: 'c8' });
  assert.match((await crowd[8].until(m => m.error)).error, /full \(8 players max\)/);
  crowd[0].send({ t: 'settings', mode: 'timeline', win: 7 });
  const cs = await crowd[0].until(m => m.settings?.win === 7);
  assert.equal(cs.settings.mode, 'years', '8 players stay in Bullseye');
  for (const c of crowd) c.send({ t: 'leave' });

  // ---- abuse: none of this may work, and the server must stay up ----
  // a TV room belongs to the screen that opened it: a stranger who knows the code gets a room of their own instead
  const own = player(), thief = player(), q1 = player(), q2 = player();
  await Promise.all([own.open, thief.open, q1.open, q2.open]);
  own.send({ t: 'tv' });
  const ownl = await own.until(m => m.code);
  assert.match(ownl.key, /^[0-9a-f]{32}$/, 'the TV gets the key to its room');
  q1.send({ t: 'join', name: 'G1', room: ownl.code, id: 'g1', avatar: '" onload="alert(1)' });
  const [withG1, asG1] = await Promise.all([own.until(m => m.players.length === 1), q1.until(m => m.code)]);
  assert.equal(withG1.players[0].avatar, '', 'an icon id that is not a plain word is dropped');
  assert.equal(asG1.key, undefined, 'phones never see the key');
  thief.send({ t: 'tv', room: ownl.code });
  assert.notEqual((await thief.until(m => m.code)).code, ownl.code, 'no key: not that room');
  thief.send({ t: 'tv', room: ownl.code, key: 'f'.repeat(32) });
  assert.notEqual((await thief.until(m => m.code && m.key)).code, ownl.code, 'wrong key: not that room');
  const own2 = player(); // the real TV after a refresh: same room back
  await own2.open;
  own2.send({ t: 'tv', room: ownl.code, key: ownl.key });
  assert.equal((await own2.until(m => m.code)).players.length, 1);
  // a seat belongs to the phone that took it, online or not
  q1.ws.close();
  await own.until(m => m.players[0]?.online === false);
  q2.send({ t: 'join', name: 'G1', room: ownl.code, id: 'someone-else' });
  assert.match((await q2.until(m => m.error)).error, /already in this room/);
  const q1b = player(); // the same phone, back from the lock screen
  await q1b.open;
  q1b.send({ t: 'join', name: 'G1', room: ownl.code, id: 'g1', avatar: 'bowie' });
  assert.equal((await q1b.until(m => m.code)).you, 0);
  // the host removes a player from the lobby; they can't come back, and nobody but the host can do it
  q2.send({ t: 'join', name: 'G2', room: ownl.code, id: 'g2' });
  await own.until(m => m.players.length === 2);
  q2.send({ t: 'kick', name: 'G1' });
  assert.match((await q2.until(m => m.error)).error, /Only the host/);
  // all three waits are set up before the kick: the TV's "gone" note and its new player list can arrive in one
  // network read, back to back, with no chance to start a second wait in between
  const kicked = [q2.until(m => m.closed), own.until(m => m.gone), own.until(m => m.players?.length === 1)];
  q1b.send({ t: 'kick', name: 'G2' });
  const [told, note, after] = await Promise.all(kicked);
  assert.equal(told.closed.host, true, 'the removed player is told');
  assert.equal(note.gone.host, true, 'and so is everyone else');
  assert.deepEqual(after.players.map(p => p.name), ['G1']);
  q2.send({ t: 'join', name: 'G2 again', room: ownl.code, id: 'g2' });
  assert.equal((await q2.until(m => m.closed)).closed.host, true, 'removed phones stay out');
  own.send({ t: 'kick', name: 'G1' }); // the TV can remove players too
  assert.equal((await q1b.until(m => m.closed)).closed.host, true);
  // one room per socket: opening another lets go of the first
  const hop = player(), look = player();
  await Promise.all([hop.open, look.open]);
  hop.send({ t: 'join', name: 'Hop', id: 'hop' });
  const { code: h1 } = await hop.until(m => m.code);
  hop.send({ t: 'join', name: 'Hop', id: 'hop' });
  assert.notEqual((await hop.until(m => m.code && m.code !== h1)).code, h1);
  look.send({ t: 'taken', room: h1 });
  assert.equal((await look.until(m => m.taken)).room, null, 'the first room is gone');
  // a flood of messages is dropped, not served
  for (let i = 0; i < 400; i++) look.send({ t: 'ping' });
  await new Promise(r => setTimeout(r, 300));
  look.send({ t: 'ping' });
  await look.until(m => m.pong);
  // a whole Bullseye game: a fixed number of songs, then the most points wins. The last song gets the drumroll,
  // and the winner screen keeps its result when the winner leaves
  // the game also reports to the stats dashboard (hs-stats): catch what it sends
  const tracked = [];
  const statsSrv = createServer((req, res) => { let b = ''; req.on('data', d => (b += d)); req.on('end', () => { tracked.push(JSON.parse(b)); res.end(); }); });
  await new Promise(res => statsSrv.listen(PORT + 9, res));
  const srv4 = await serve({ PORT: PORT + 3, COUNTDOWN: 0, YEAR_REVEAL: 200, SUSPENSE: 100, STATS_URL: `http://localhost:${PORT + 9}/event` });
  const bz = ['B1', 'B2', 'B3'].map(() => player2(PORT + 3));
  await Promise.all(bz.map(b => b.open));
  bz[0].send({ t: 'join', name: 'B1', id: 'b1', settings: { songs: 5 } });
  const { code: bc } = await bz[0].until(m => m.code);
  bz[1].send({ t: 'join', name: 'B2', room: bc, id: 'b2' });
  bz[2].send({ t: 'join', name: 'B3', room: bc, id: 'b3' });
  assert.equal((await bz[0].until(m => m.players?.length === 3)).settings.mode, 'years', 'Bullseye is the default game');
  await readyUp(bz[0], bz[1], bz[2]);
  bz[0].send({ t: 'start' });
  const rounds = [];
  let br;
  for (let r = 1; r <= 5; r++) {
    const g = await bz[0].until(m => m.phase === 'guess' && m.round === r);
    rounds.push(g.round);
    bz.forEach((b, i) => b.send({ t: 'year', year: g.span[0] + 20 + i * 7 })); // different guesses, so points differ
    br = await bz[0].until(m => m.phase === 'reveal' && m.round === r);
    assert.equal(br.result.final, r === 5, r === 5 ? 'the last song ends the game' : 'not over before the last song');
    assert.equal(br.suspenseLeft > 0, r === 5, 'the drumroll is for the last song only');
  }
  assert.deepEqual(rounds, [1, 2, 3, 4, 5]);
  bz[1].send({ t: 'react', r: 'fire' });
  await new Promise(res => setTimeout(res, 300));
  const kinds = tracked.map(e => e.type);
  assert.ok(tracked.every(e => e.app === 'needledrop'));
  assert.deepEqual(kinds.filter(k => k === 'room_open' || k === 'join' || k === 'game_start').sort(), ['game_start', 'join', 'join', 'join', 'room_open'], 'stats: a room, three joins, a game');
  assert.equal(tracked.filter(e => e.type === 'join' && e.data.host).length, 1, 'stats: the host is marked');
  assert.equal(kinds.filter(k => k === 'round').length, 5, 'stats: one round per song');
  assert.ok(tracked.find(e => e.type === 'round').data.offs.length === 3 && tracked.some(e => e.type === 'react' && e.data.r === 'fire'));
  assert.ok(!JSON.stringify(tracked).includes('"B1"'), 'stats: no player names are sent');
  statsSrv.close();
  assert.ok(br.matchPoint.length >= 1, 'the drumroll names who can still finish first');
  const bo = await bz[1].until(m => m.phase === 'over');
  const ranked = bo.players.map(p => [p.name, p.score]).toSorted((a, b) => b[1] - a[1]);
  assert.deepEqual(bo.final.map(p => [p.name, p.score]).toSorted((a, b) => b[1] - a[1]), ranked, 'the result is the scores after the last song');
  const leader = bz[bo.players.findIndex(p => p.name === ranked[0][0])];
  leader.send({ t: 'leave' }); // the winner walks off (if it's the host, the room closes: skip the check then)
  if (leader !== bz[0]) {
    const after = await bz.find(b => b !== leader && b !== bz[0]).until(m => m.players?.length === 2);
    assert.equal(after.phase, 'over');
    assert.deepEqual(after.final.map(p => p.name), bo.final.map(p => p.name), 'leaving the winner screen changes nobody\'s place');
  }
  srv4.kill();

  // rooms are capped (per address and in total), and wrong codes run out: no filling the server, no guessing codes
  const srv3 = await serve({ PORT: PORT + 2, MAX_ROOMS: 3, MISSES_PER_IP: 5 });
  const many = Array.from({ length: 5 }, () => player2(PORT + 2));
  await Promise.all(many.map(c => c.open));
  const made = [];
  for (let i = 0; i < 3; i++) { many[i].send({ t: 'join', name: `R${i}`, id: `r${i}` }); made.push((await many[i].until(m => m.code)).code); }
  many[3].send({ t: 'join', name: 'R3', id: 'r3' });
  assert.match((await many[3].until(m => m.error)).error, /Too many rooms/);
  many[3].send({ t: 'tv' });
  assert.match((await many[3].until(m => m.error)).error, /Too many rooms/);
  for (let i = 0; i < 20; i++) { many[4].send({ t: 'taken', room: 'ZZZZ' }); await many[4].until(m => m.taken); } // one dead code, asked for over and over (phones left from a closed room): that's one wrong code
  many[4].send({ t: 'taken', room: made[0] });
  assert.equal((await many[4].until(m => m.taken)).room, made[0], 'repeating one wrong code locks nobody out');
  for (const c of ['ZZZA', 'ZZZB', 'ZZZC', 'ZZZD', 'ZZZE']) { many[4].send({ t: 'taken', room: c }); await many[4].until(m => m.taken); } // six different ones: guessing
  many[1].send({ t: 'leave' }); many[1].send({ t: 'join', name: 'R1', id: 'r1' });
  const { code: live } = await many[1].until(m => m.code);
  many[4].send({ t: 'taken', room: live });
  assert.equal((await many[4].until(m => m.taken)).room, null, 'too many wrong codes: real ones are no longer confirmed');
  many[4].send({ t: 'join', name: 'Guess', room: live, id: 'guess' });
  assert.match((await many[4].until(m => m.error)).error, /Too many wrong room codes/);
  srv3.kill();

  { // daily challenge (own block: its names don't clash with the party tests)
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  // daily challenge: same 10 songs for everyone today, one try per phone, the server keeps the answers until you guess
  const { mkdtempSync, rmSync, readFileSync, writeFileSync } = await import('node:fs'), { tmpdir } = await import('node:os'), { join } = await import('node:path');
  const dataDir = mkdtempSync(join(tmpdir(), 'nd-daily-'));
  const dailyEnv = { PORT: PORT + 5, DATA_DIR: dataDir, DAILY_TEST: '1', DAILY_GUESS_MS: 2500, DAILY_GRACE_MS: 200, DAILY_EARLY_MS: 0 };
  let srv5 = await serve(dailyEnv);
  const D = `http://localhost:${PORT + 5}/api/daily`, DAY = '2030-01-01';
  const dget = (id, date = DAY) => fetch(`${D}?id=${id}`, { headers: { 'x-daily-date': date } }).then(r => r.json());
  const dpost = (path, body, date = DAY) => fetch(`${D}/${path}`, { method: 'POST', headers: { 'x-daily-date': date }, body: JSON.stringify(body) })
    .then(async r => ({ status: r.status, ...(await r.json()) }));
  const fresh = await dget('anna1');
  assert.ok(fresh.on && fresh.state === 'new' && fresh.songs === 10 && fresh.nextIn > 0, 'nobody has played yet');
  assert.equal((await dpost('start', { id: 'anna1', name: ' ' })).error, 'Pick a name');
  let ds = await dpost('start', { id: 'anna1', name: 'Anna', avatar: 'cat' });
  assert.ok(ds.state === 'play' && ds.song.n === 0 && ds.song.preview.startsWith('https://') && ds.song.left > 2000, 'the first song starts right away');
  assert.ok(!('year' in ds.song) && !ds.last, 'and its year stays on the server');
  // Anna: song 0 a guess, then let song 1 run out of time, then guess the rest (one double down)
  const answers = [];
  ds = await dpost('guess', { id: 'anna1', year: 1985 });
  answers.push(ds.last.year);
  assert.ok(ds.last.n === 0 && ds.last.title && ds.last.guess === 1985 && ds.song === null && ds.me.n === 1, 'after a guess: the answer, and the next song waits');
  ds = await dpost('next', { id: 'anna1' });
  assert.equal(ds.song.n, 1);
  const again = await dget('anna1'); // a refresh mid-song: same song, clock still running
  assert.ok(again.song.n === 1 && again.song.left <= ds.song.left, 'a refresh carries on with the same song');
  await sleep(2900);
  ds = await dget('anna1');
  assert.ok(ds.song === null && ds.last.n === 1 && ds.last.guess === null && ds.last.pts === 0 && ds.me.dd === 2, 'out of time: no points, no double down spent');
  assert.ok(ds.preload && !('preload' in again), 'between songs the phone can already load the next clip');
  answers.push(ds.last.year);
  assert.equal((await dpost('guess', { id: 'anna1', year: 1990 })).last.n, 1, 'a guess after the clock ran out changes nothing');
  for (let n = 2; n < 10; n++) {
    await dpost('next', { id: 'anna1' });
    ds = await dpost('guess', { id: 'anna1', year: 1980, dd: n === 2 });
    answers.push(ds.last.year);
  }
  assert.ok(ds.state === 'done' && ds.rank === 1 && ds.players === 1 && ds.history.length === 10 && ds.rows[0].marks.length === 10, 'Anna is done and first');
  assert.ok(ds.me.marks.every((m, i) => (m.t === 'zero') === (m.pts <= 0) && m.t === ds.rows[0].marks[i]) && ds.me.marks[1].t === 'zero', 'no points is marked zero (red), whatever the reason');
  const annaPts = ds.me.points;
  const restart = await dpost('start', { id: 'anna1', name: 'Anna again' });
  assert.ok(restart.state === 'done' && restart.me.name === 'Anna' && restart.me.points === annaPts, 'one try a day: starting again just shows the result');
  // Ben plays the same songs and nails every year: he sees Anna's guesses as dots, and goes above her
  ds = await dpost('start', { id: 'ben22', name: 'Ben', avatar: 'dog' });
  for (let n = 0; n < 10; n++) {
    if (n) await dpost('next', { id: 'ben22' });
    ds = await dpost('guess', { id: 'ben22', year: answers[n], dd: n < 2 });
    assert.equal(ds.last.year, answers[n], 'everyone gets the same songs');
    if (n === 0) assert.deepEqual(ds.last.crowd, [1985], "earlier players' guesses show on the ruler");
  }
  assert.ok(ds.rank === 1 && ds.players === 2 && ds.rows.map(r => r.name).join() === 'Ben,Anna' && ds.rows[0].marks.every(m => m === 'bull'), 'the leaderboard ranks by points');
  assert.equal(ds.me.points, 2 * 30 + 8 * 20, 'spot on is 20, doubled 30');
  assert.ok(!JSON.stringify(ds.rows).includes('anna1'), 'device ids stay private');
  const look = await dget('carl33');
  assert.ok(look.state === 'new' && look.rank === null && look.rows.map(r => r.name).join() === 'Ben,Anna' && !look.history && !look.song, "today's leaderboard can be seen before playing, without the songs");
  // a third phone from the same address may play; a fourth may not
  const mid = await dpost('start', { id: 'cleo3', name: 'Cleo' });
  assert.ok(mid.state === 'play' && mid.rank === null && mid.rows.length === 2, 'halfway through, the leaderboard comes along too');
  const fourth = await dpost('start', { id: 'dan44', name: 'Dan' });
  assert.ok(fourth.status === 429 && /Too many tries/.test(fourth.error), 'a few tries per address a day');
  // the leaderboard is public: crude names are turned away, and the owner can hide one by hand
  const rude = await dpost('start', { id: 'eve55', name: 'F u c k' });
  assert.ok(rude.status === 400 && /another name/.test(rude.error), 'a crude name is turned away, even spaced out');
  const { hide, badName } = await import('./names.js');
  assert.ok(!['Dickens', 'Nazir', 'Hancock', 'Cassie', 'אורי'].some(badName) && ['N1gg3r', 'big ass', 'שרמוטה'].every(badName), 'the filter leaves ordinary names alone');
  hide(join(dataDir, 'daily'), 'ben');
  assert.equal((await dget('carl33')).rows.map(r => r.name).join(), 'Anna', 'a hidden name is off the leaderboard for everyone else');
  assert.ok((await dget('ben22')).rows.some(r => r.name === 'Ben' && r.me), 'the hidden player still sees their own row');
  (await import('node:fs')).writeFileSync(join(dataDir, 'daily', 'hidden.json'), '[]'); // unhide for the tests below
  // the days are saved: a restart keeps today's songs and results (saves are gathered for 2s, so let them land first;
  // on Linux a normal stop writes them out anyway, but Windows can't catch the signal)
  await new Promise(r => setTimeout(r, 2300));
  srv5.kill();
  srv5 = await serve(dailyEnv);
  const back = await dget('anna1');
  assert.ok(back.state === 'done' && back.me.points === annaPts && back.players === 2, 'results survive a restart');
  // a new day: new songs (none from yesterday), and everyone may play again
  const tomorrow = await dpost('start', { id: 'anna1', name: 'Anna' }, '2030-01-02');
  assert.equal(tomorrow.state, 'play', 'a new day, a new try');
  const day1 = JSON.parse((await import('node:fs')).readFileSync(join(dataDir, 'daily', `${DAY}.json`), 'utf8'));
  const day2 = JSON.parse((await import('node:fs')).readFileSync(join(dataDir, 'daily', '2030-01-02.json'), 'utf8'));
  assert.ok(!day2.songs.some(s => day1.songs.some(o => o.title === s.title && o.artist === s.artist)), "yesterday's songs aren't picked again");
  assert.equal(new Set(day2.songs.map(s => s.artist)).size, 10, 'one song per artist');
  // your own record: best before today, days in a row, scored with today's points; the cookie brings back a lost id
  const own = async (id, date, headers = {}) => { const r = await fetch(`${D}?id=${id}`, { headers: { 'x-daily-date': date, ...headers } }); return { cookie: r.headers.get('set-cookie'), ...(await r.json()) }; };
  assert.deepEqual((await own('anna1', DAY)).own, { best: null, streak: 1, played: 1 }, 'a first day has no best before it');
  const next = await own('ben22', '2030-01-02');
  assert.deepEqual(next.own, { best: { date: DAY, points: 220 }, streak: 1, played: 1 }, 'the day after: yesterday is the best to beat, and the streak is alive');
  assert.deepEqual((await own('ben22', '2030-01-03')).own, { best: { date: DAY, points: 220 }, streak: 0, played: 1 }, 'a missed day ends the streak, not the best');
  assert.deepEqual((await own('nobody9', DAY)).own, { best: null, streak: 0, played: 0 });
  assert.ok(/^nd_id=ben22;.*HttpOnly/.test(next.cookie) && !next.id, 'the id is kept in a cookie too');
  const lost = await own('wiped77', '2030-01-02', { cookie: 'x=1; nd_id=ben22' });
  assert.ok(lost.id === 'ben22' && lost.own.best.points === 220, 'a browser that lost its id gets it back from the cookie');
  // a daily never repeats a song, however long ago it was: all but 40 were used years back, so the day is made of those 40
  const everySong = ['songs.json', 'songs-he.json', 'songs-rock.json'].flatMap(f => JSON.parse(readFileSync(new URL(f, import.meta.url), 'utf8')));
  const left = new Map(); // 40 songs, all by different artists and by title too (a rock hit can be in two lists)
  for (const [artist, title] of everySong) if (left.size < 40 && ![...left.values()].includes(artist.toLowerCase())) left.set(title.toLowerCase(), artist.toLowerCase());
  writeFileSync(join(dataDir, 'daily', '2020-01-01.json'), JSON.stringify({ date: '2020-01-01', tries: {}, songs: everySong.filter(s => !left.has(s[1].toLowerCase())).map(([artist, title, year]) => ({ artist, title, year })) }));
  await dpost('start', { id: 'anna1', name: 'Anna' }, '2031-01-01');
  const day3 = JSON.parse(readFileSync(join(dataDir, 'daily', '2031-01-01.json'), 'utf8'));
  assert.ok(day3.songs.length === 10 && day3.songs.every(s => left.has(s.title.toLowerCase())), 'a song from any earlier daily never comes back while others are left');
  const gone = new Promise(r => srv5.once('exit', r));
  srv5.kill(); await gone; // it saves on its way out: deleting its folder before it's gone fails now and then
  rmSync(dataDir, { recursive: true, force: true });
  }

  const page = await fetch(`http://localhost:${PORT}/`, { headers: { 'accept-encoding': 'br' } });
  const policy = page.headers.get('content-security-policy'), hash = /script-src 'sha256-([^']+)'/.exec(policy)?.[1];
  const html = await page.text(), scripts = [...html.matchAll(/<script[^>]*>([^]*?)<\/script>/g)];
  assert.ok(!html.includes('\r'), 'no CRLF in the page: browsers hash the script with LF line ends');
  assert.ok(scripts.length === 1 && hash === createHash('sha256').update(scripts[0][1]).digest('base64'), 'the policy allows the one page script, by its hash');
  assert.equal(page.headers.get('x-frame-options'), 'DENY');
  assert.equal(page.headers.get('content-encoding'), 'br', 'the page comes compressed');
  const cached = await fetch(`http://localhost:${PORT}/`, { headers: { "if-none-match": page.headers.get("etag") } });
  assert.equal(cached.status, 304, "an unchanged page is not sent again");
  const plain = await fetch(`http://localhost:${PORT}/`, { headers: { 'accept-encoding': 'identity' } });
  assert.ok(!plain.headers.get('content-encoding') && (await plain.text()).includes('<title>Needle Drop</title>'), 'and plain for a client that takes no compression');
  const font = await fetch(`http://localhost:${PORT}/fonts/inter-latin.woff2`);
  assert.ok(font.headers.get('content-type') === 'font/woff2' && /immutable/.test(font.headers.get('cache-control')), 'fonts are served from here, cached for good');

  const qr = await fetch(`http://localhost:${PORT}/qr?u=${encodeURIComponent('https://x.test/?room=ABCD')}`);
  assert.match(await qr.text(), /^<svg/);

  await away;
  console.log('ok', { song: r.current, correct: r.result.ok });
} catch (e) {
  console.error(e);
  process.exitCode = 1;
} finally {
  srv.kill();
  process.exit();
}
