/**
 * Seeded PRNG for chaos runs. Same seed → same draw sequence.
 * mulberry32 (public-domain style).
 */
export function parseSeed(raw) {
  if (raw === undefined || raw === null || raw === "") return (Date.now() >>> 0) || 1;
  if (typeof raw === "number" && Number.isFinite(raw)) return raw >>> 0 || 1;
  const s = String(raw);
  if (/^\d+$/.test(s)) return (Number(s) >>> 0) || 1;
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0 || 1;
}

export function createRng(seedInput) {
  const seed = parseSeed(seedInput);
  let a = seed;
  const next = () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return {
    seed,
    next,
    int(maxExclusive) {
      if (maxExclusive <= 0) return 0;
      return Math.floor(next() * maxExclusive);
    },
    pick(arr) {
      if (!arr.length) return undefined;
      return arr[Math.floor(next() * arr.length)];
    },
    bool(p = 0.5) {
      return next() < p;
    },
    float(min, max) {
      return min + next() * (max - min);
    },
  };
}
