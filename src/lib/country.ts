/** Lower-case, accent-free, single-spaced form used to compare country names. */
function norm(s: string): string {
  return s
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z ]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Common names that differ from the English name Intl.DisplayNames gives. */
const ALIASES: Record<string, string> = {
  usa: 'us',
  'united states of america': 'us',
  america: 'us',
  uk: 'gb',
  'great britain': 'gb',
  england: 'gb',
  scotland: 'gb',
  wales: 'gb',
  uae: 'ae',
  emirates: 'ae',
  turkey: 'tr',
  'czech republic': 'cz',
  russia: 'ru',
  'south korea': 'kr',
  korea: 'kr',
  'north korea': 'kp',
  'ivory coast': 'ci',
  'cote d ivoire': 'ci',
  'dr congo': 'cd',
  'democratic republic of the congo': 'cd',
  'republic of the congo': 'cg',
  burma: 'mm',
  holland: 'nl',
  ksa: 'sa',
};

let byName: Map<string, string> | undefined;

function isCanonical(code: string): boolean {
  try {
    const region = Intl.getCanonicalLocales(`und-${code}`)[0]?.split('-')[1];
    return !region || region.toUpperCase() === code;
  } catch {
    return false;
  }
}

function table(): Map<string, string> {
  if (byName) return byName;
  byName = new Map(Object.entries(ALIASES));
  let names: Intl.DisplayNames | undefined;
  try {
    names = new Intl.DisplayNames(['en'], { type: 'region' });
  } catch {
    names = undefined;
  }
  if (names) {
    for (let a = 65; a <= 90; a++) {
      for (let b = 65; b <= 90; b++) {
        const code = String.fromCharCode(a, b);
        const name = names.of(code);
        if (!name || name === code || name === 'Unknown Region') continue;
        if (!isCanonical(code)) continue; // deprecated codes such as DD (East Germany) or BU (Burma)
        // Some reserved codes repeat a country's name (UK = United Kingdom); the first, official code wins.
        if (!byName.has(norm(name))) byName.set(norm(name), code.toLowerCase());
      }
    }
  }
  return byName;
}

/**
 * ISO 3166-1 alpha-2 code (lower case) for a country name such as "India" or "Pakistan",
 * as used by search APIs (Serper "gl"). Accepts a 2-letter code too. Undefined when unknown.
 */
export function countryCode(country: string): string | undefined {
  const n = norm(country);
  if (!n) return undefined;
  if (/^[a-z]{2}$/.test(n) && n !== 'uk') return n;
  return table().get(n);
}
