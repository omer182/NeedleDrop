// Smoke test: two players join, start, first player places a song, the other tries to steal, turn passes on.
import { spawn } from 'node:child_process';
import assert from 'node:assert';

const PORT = 3999;
const srv = spawn('node', ['server.js'], { env: { ...process.env, PORT, COUNTDOWN: 600, FIRST: 0 }, stdio: 'ignore' });
await new Promise(r => setTimeout(r, 500));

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
    const t = setTimeout(() => rej(new Error(`timed out waiting for ${pred}`)), 20000); // a hang names the step instead of freezing
    waiters.push(function w(m) { if (pred(m)) { clearTimeout(t); waiters.splice(waiters.indexOf(w), 1); res(m); } });
  });
  const send = m => ws.send(JSON.stringify(m));
  return { ws, until, send, open: new Promise(r => (ws.onopen = r)) };
}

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

  b.send({ t: 'next' });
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
  const srv2 = spawn('node', ['server.js'], { env: { ...process.env, PORT: PORT + 1, WIN: 1, COUNTDOWN: 0, FIRST: 0 }, stdio: 'ignore' });
  await new Promise(r => setTimeout(r, 500));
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
  // host changes the rules between games; values are clamped; others can't
  yy.send({ t: 'settings', tokens: 9 });
  assert.match((await yy.until(m => m.error)).error, /Only the host/);
  x.send({ t: 'settings', tokens: 5, steal: 99, win: 'lots' });
  const set = await yy.until(m => m.settings?.tokens === 5);
  assert.deepEqual(set.settings, { win: 1, tokens: 5, steal: 60, place: 30, target: 100, guess: 20, music: 'mix', mode: 'timeline' }, 'clamped, junk ignored');
  x.send({ settings: 1, t: 'settings', music: 'k-pop' });
  x.send({ t: 'settings', music: 'he' }); // Israeli songs only
  assert.equal((await yy.until(m => m.settings?.music !== 'mix')).settings.music, 'he', 'song pool setting, junk ignored');
  x.send({ t: 'start' });
  const again = await yy.until(m => m.phase === 'loading');
  assert.equal(again.players[1].ready, false, 'votes reset for the new game');
  assert.equal(again.players[1].tokens, 5, 'new game uses the new steal count');
  const heg = await yy.until(m => m.phase === 'guess');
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
  y1.send({ t: 'settings', mode: 'years', target: 60 });
  const ys = await y1.until(m => m.settings?.mode === 'years');
  assert.equal(ys.win, 60, 'win = points target');
  await readyUp(y1, y2);
  y1.send({ t: 'start' });
  const yg = await y1.until(m => m.phase === 'guess');
  assert.equal(yg.current.year, undefined, 'year hidden while guessing');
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
  const pts = off => [20, 16, 14, 12, 11, 10, 9, 8, 7, 6, 5, 4, 3, 2, 1][off] ?? 0;
  assert.equal(yg1.pts, 1990 === real ? 25 : pts(Math.abs(1990 - real)), 'spot on gets a 5-point bonus');
  assert.equal(yr.players[0].score, yg1.pts, 'score = points');
  const off2 = Math.abs(yg2.year - real);
  assert.equal(yg2.dd, true);
  assert.equal(yg2.pts, off2 === 0 ? 30 : -5, 'double down: 30 spot on, -5 otherwise');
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

  const qr = await fetch(`http://localhost:${PORT}/qr?u=${encodeURIComponent('https://x.test/?room=ABCD')}`);
  assert.match(await qr.text(), /^<svg/);

  console.log('ok', { song: r.current, correct: r.result.ok });
} catch (e) {
  console.error(e);
  process.exitCode = 1;
} finally {
  srv.kill();
  process.exit();
}
