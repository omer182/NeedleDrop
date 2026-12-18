// Unit tests for the rules: what a guess scores, and how the host's settings are clamped. Run with `node --test`.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { RULES, applyRules, defaultRules, guessPoints, yearPoints } from './rules.js';

describe('yearPoints', () => {
  it('goes from 20 spot on down to 1 at 14 years off', () => {
    const expected = [20, 16, 14, 12, 11, 10, 9, 8, 7, 6, 5, 4, 3, 2, 1];
    assert.deepEqual(expected.map((_, off) => yearPoints(off)), expected);
  });
  it('scores nothing from 15 years off, or without a guess', () => {
    assert.deepEqual([15, 16, 60, null, undefined].map(yearPoints), [0, 0, 0, 0, 0]);
  });
  it('never pays more for a guess that is further off', () => {
    for (let off = 1; off < 20; off++) assert.ok(yearPoints(off) <= yearPoints(off - 1), `${off} off pays more than ${off - 1} off`);
  });
});

describe('guessPoints', () => {
  it('adds the bullseye bonus to a spot-on guess, and more when doubled', () => {
    assert.deepEqual([guessPoints(0, false), guessPoints(0, true)], [25, 30]);
  });
  it('scores a plain miss by how far off it is', () => {
    assert.deepEqual([guessPoints(1, false), guessPoints(7, false), guessPoints(15, false)], [16, 8, 0]);
  });
  it('costs 5 for a double down that misses, however close', () => {
    assert.deepEqual([guessPoints(1, true), guessPoints(14, true), guessPoints(40, true)], [-5, -5, -5]);
  });
  it('scores nothing without a guess, doubled or not', () => {
    assert.deepEqual([guessPoints(null, false), guessPoints(null, true), guessPoints(undefined, true)], [0, 0, 0]);
  });
});

describe('defaultRules', () => {
  it('gives a double down for every song and three hints', () => {
    const rules = defaultRules();
    assert.deepEqual({ doubles: rules.doubles, hints: rules.hints }, { doubles: rules.songs, hints: 3 });
  });
});

describe('applyRules', () => {
  const rules = over => ({ ...defaultRules(), songs: 10, doubles: 10, ...over });

  it('clamps numbers into their range and ignores anything else', () => {
    const asked = { songs: 99, guess: 1, hints: 7.6, tokens: 'lots', steal: null, win: NaN };
    const expected = { ...rules(), songs: RULES.songs.max, doubles: RULES.songs.max, guess: RULES.guess.min, hints: 8 };
    assert.deepEqual(applyRules(rules(), asked), expected);
  });
  it('keeps a double down for every song when the number of songs changes', () => {
    assert.deepEqual([applyRules(rules(), { songs: 20 }).doubles, applyRules(rules(), { songs: 5 }).doubles], [20, 5]);
  });
  it('never allows more double downs than songs', () => {
    assert.deepEqual([applyRules(rules(), { doubles: 25 }).doubles, applyRules(rules(), { songs: 20, doubles: 30 }).doubles], [10, 20]);
  });
  it('keeps a lower number the host picked when songs are added', () => {
    assert.equal(applyRules(rules({ doubles: 3 }), { songs: 20 }).doubles, 3);
  });
  it('cuts a picked number down when the game gets shorter than it', () => {
    assert.equal(applyRules(rules({ songs: 20, doubles: 12 }), { songs: 5 }).doubles, 5);
  });
  it('never allows more hints than songs', () => {
    assert.deepEqual([applyRules(rules(), { hints: 10 }).hints, applyRules(rules(), { hints: 99 }).hints, applyRules(rules({ hints: 8 }), { songs: 5 }).hints], [10, 10, 5]);
  });
  it('keeps the hints the host picked when songs are added', () => {
    assert.equal(applyRules(rules({ hints: 3 }), { songs: 30 }).hints, 3);
  });
  it('lets the host turn double downs and hints off', () => {
    const off = applyRules(rules(), { doubles: -4, hints: 0 });
    assert.deepEqual({ doubles: off.doubles, hints: off.hints }, { doubles: 0, hints: 0 });
  });
});
