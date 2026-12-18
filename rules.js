// The rules of the game with no server around them: what the host may set, and what a year guess scores.

// defaults, and the range the host may set them to in the lobby
export const RULES = {
  win: { def: +process.env.WIN || 10, min: 3, max: 20 }, // cards won to win; the starting card doesn't count (tests use WIN=1)
  tokens: { def: 3, min: 0, max: 10 }, // steals per player per game; 0 = no stealing
  steal: { def: 15, min: 5, max: 60 }, // seconds the others get to steal after a placement
  place: { def: 30, min: 10, max: 60 }, // seconds the active player gets to lock in a spot (30 = one song preview)
  songs: { def: +process.env.SONGS || 10, min: 5, max: 30 }, // Bullseye: songs in a game; the most points after the last one wins
  guess: { def: 20, min: 10, max: 40 }, // Bullseye: seconds everyone gets to pick a year
  doubles: { def: +process.env.DOUBLE_DOWNS || 30, min: 0, max: 30 }, // Bullseye: double downs per player per game. Capped at the songs, so the default is one for every song
  hints: { def: +process.env.HINTS || 3, min: 0, max: 30 }, // hints per player per game (the song's name and artist); 0 = no hints. Capped at the songs, like double downs
};

// one guess per song, so more double downs or hints than songs could never be used
function capToSongs(settings) {
  settings.doubles = Math.min(settings.doubles, settings.songs);
  settings.hints = Math.min(settings.hints, settings.songs);
  return settings;
}
export const defaultRules = () => capToSongs(Object.fromEntries(Object.entries(RULES).map(([k, r]) => [k, r.def])));

// clamp whatever the host asked for into the allowed rules; anything that isn't a number is ignored
export function applyRules(settings, asked) {
  const everySong = settings.doubles >= settings.songs; // "one for every song" has to follow when the number of songs changes
  for (const [k, r] of Object.entries(RULES)) if (Number.isFinite(asked[k])) settings[k] = Math.max(r.min, Math.min(r.max, Math.round(asked[k])));
  if (everySong && !Number.isFinite(asked.doubles)) settings.doubles = RULES.doubles.max;
  return capToSongs(settings);
}

// Bullseye points by how many years off the guess is: spot on 20, then every year closer is worth more, 15+ off nothing
export const yearPoints = off => off == null ? 0 : [20, 16, 14, 12, 11, 10, 9, 8, 7, 6, 5, 4, 3, 2, 1][off] ?? 0;

const BULL_BONUS = 5, DD_WIN = 10, DD_LOSE = 5;
// what one guess scores. Spot on: +5 on top, or +10 with a double down. A double down that misses costs 5
// instead of scoring. off = null: no guess, nothing either way
export function guessPoints(off, doubled) {
  if (off == null) return 0;
  if (off === 0) return yearPoints(0) + (doubled ? DD_WIN : BULL_BONUS);
  return doubled ? -DD_LOSE : yearPoints(off);
}
