export interface RobotsRules {
  isAllowed(pathAndQuery: string): boolean;
  sitemaps: string[];
}

/**
 * Minimal robots.txt parser. Uses the group for our bot name when present, otherwise "*".
 * Longest matching rule wins; Allow beats Disallow on ties. Supports * and $ wildcards.
 */
export function parseRobots(text: string, botName = 'leadscopeauditbot'): RobotsRules {
  const bot = botName.toLowerCase();
  const sitemaps: string[] = [];
  type Group = { agents: string[]; rules: { allow: boolean; pattern: string }[] };
  const groups: Group[] = [];
  let current: Group | null = null;
  let lastWasAgent = false;

  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.replace(/#.*$/, '').trim();
    if (!line) continue;
    const idx = line.indexOf(':');
    if (idx < 0) continue;
    const field = line.slice(0, idx).trim().toLowerCase();
    const value = line.slice(idx + 1).trim();
    if (field === 'sitemap') {
      if (value) sitemaps.push(value);
    } else if (field === 'user-agent') {
      if (!current || !lastWasAgent) {
        current = { agents: [], rules: [] };
        groups.push(current);
      }
      current.agents.push(value.toLowerCase());
      lastWasAgent = true;
      continue;
    } else if ((field === 'allow' || field === 'disallow') && current) {
      if (value) current.rules.push({ allow: field === 'allow', pattern: value });
    }
    lastWasAgent = false;
  }

  const specific = groups.filter((g) => g.agents.some((a) => a !== '*' && bot.includes(a)));
  const chosen = specific.length ? specific : groups.filter((g) => g.agents.includes('*'));
  const rules = chosen.flatMap((g) => g.rules);

  const toRegex = (pattern: string) => {
    const anchored = pattern.endsWith('$');
    const body = (anchored ? pattern.slice(0, -1) : pattern).replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
    return new RegExp(`^${body}${anchored ? '$' : ''}`);
  };
  const compiled = rules.map((r) => ({ ...r, re: toRegex(r.pattern), len: r.pattern.length }));

  return {
    sitemaps,
    isAllowed(pathAndQuery: string): boolean {
      let best: { allow: boolean; len: number } | null = null;
      for (const r of compiled) {
        if (!r.re.test(pathAndQuery)) continue;
        if (!best || r.len > best.len || (r.len === best.len && r.allow)) best = { allow: r.allow, len: r.len };
      }
      return best ? best.allow : true;
    },
  };
}
