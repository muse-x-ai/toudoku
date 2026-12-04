// Seeded RNG (mulberry32). State is a single integer kept inside game state
// so the event log / replayer story stays deterministic per seed.
export function rngNext(rng) {
  rng.a = (rng.a + 0x6D2B79F5) | 0;
  let t = rng.a;
  t = Math.imul(t ^ (t >>> 15), t | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
}
export function rngInt(rng, n) { return Math.floor(rngNext(rng) * n); }
export function shuffleInPlace(rng, arr) {
  for (let i = arr.length - 1; i > 0; i--) {
    const j = rngInt(rng, i + 1);
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}
