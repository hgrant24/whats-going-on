// ─────────────────────────────────────────────────────────────────────────
// LOCATIONS — the only place you edit to add a new hub.
// Add an object here (slug + name + region + blurb) and a new page,
// dropdown entry, sitemap entry, and submit option all appear automatically.
// ─────────────────────────────────────────────────────────────────────────

export interface LocationDef {
  slug: string;       // URL segment, e.g. 'sagamore-beach'  ('' default hub lives at '/')
  name: string;       // display name + the value stored in the sheet's Location column
  region: string;     // short subtitle, e.g. 'East Bay, RI'
  blurb: string;      // hero subtitle sentence
  isDefault?: boolean; // the hub served at '/'
  towns: string[];    // lowercase town names that belong to this hub (used when a row has no Location tag)
  domains?: string[]; // source-link domains that belong to this hub (fallback when the town is unknown)
}

export const LOCATIONS: LocationDef[] = [
  {
    slug: 'bristol',
    name: 'Bristol',
    region: 'East Bay, RI',
    blurb:
      'A simple local guide to trivia, live music, markets, food events, and things happening around Bristol and the East Bay.',
    isDefault: true,
    towns: [
      'bristol', 'warren', 'barrington', 'tiverton', 'little compton', 'newport', 'portsmouth',
      'middletown', 'jamestown', 'providence', 'east providence', 'riverside', 'pawtucket',
      'fall river', 'swansea', 'somerset', 'seekonk', 'rehoboth', 'wakefield',
    ],
  },
  {
    slug: 'sagamore-beach',
    name: 'Sagamore Beach',
    region: 'Cape Cod, MA',
    blurb:
      'A simple local guide to trivia, live music, markets, food events, and things happening around Sagamore Beach and the Upper Cape.',
    towns: [
      'sagamore beach', 'sagamore', 'bourne', 'buzzards bay', 'onset', 'sandwich', 'plymouth',
      'hyannis', 'barnstable', 'falmouth', 'mashpee', 'yarmouth', 'dennis', 'wareham', 'marion',
      'mattapoisett', 'new bedford', 'cape cod', 'kingston', 'duxbury',
    ],
    domains: ['gpubrestaurants.com', 'eastbaygrille.com', 'sandwichartsalliance.org', 'ciscokitchenbar.com'],
  },
  {
    slug: 'somerville',
    name: 'Somerville',
    region: 'Greater Boston, MA',
    blurb:
      'A simple local guide to trivia, live music, markets, food events, and things happening around Somerville and Greater Boston.',
    towns: [
      'somerville', 'cambridge', 'boston', 'medford', 'arlington', 'charlestown', 'allston',
      'brighton', 'brookline', 'malden', 'everett',
    ],
  },
  {
    slug: 'saratoga',
    name: 'Saratoga',
    region: 'Saratoga Springs, NY',
    blurb:
      'A simple local guide to trivia, live music, markets, food events, and things happening around Saratoga Springs.',
    towns: [
      'saratoga springs', 'saratoga', 'lake george', 'ballston spa', 'glens falls', 'schuylerville',
      'malta', 'clifton park', 'queensbury', 'wilton',
    ],
  },
];

export const DEFAULT_LOCATION: LocationDef =
  LOCATIONS.find(l => l.isDefault) ?? LOCATIONS[0];

export function getLocationBySlug(slug: string): LocationDef | undefined {
  return LOCATIONS.find(l => l.slug === slug.toLowerCase());
}

/** Path for a hub: the default hub lives at '/', others at '/<slug>'. */
export function locationPath(loc: LocationDef): string {
  return loc.isDefault ? '/' : `/${loc.slug}`;
}

/** 'Plymouth, MA' → 'plymouth' — lowercase, state suffix and punctuation removed. */
function normTown(town: string | null | undefined): string {
  return (town ?? '')
    .toLowerCase()
    .replace(/,\s*(ri|ma|ny|ct|nh|rhode island|massachusetts|new york)\.?\s*$/i, '')
    .replace(/[^a-z ]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

interface HubFields {
  location?: string | null;
  town?: string | null;
  sourceLink?: string | null;
}

/**
 * Which hub does an event belong to?
 *  1. An explicit Location tag on the row always wins.
 *  2. Otherwise the event's TOWN decides (Plymouth → Sagamore Beach, etc.).
 *  3. Otherwise the source link's domain decides.
 *  4. Only when nothing matches does it fall to the default hub.
 * This is what keeps one area's events off another area's page even when a
 * row arrives without a Location tag.
 */
export function hubForEvent(e: HubFields): LocationDef {
  const tag = (e.location ?? '').trim().toLowerCase();
  if (tag) {
    const tagged = LOCATIONS.find(l => tag === l.name.toLowerCase() || tag === l.slug.toLowerCase());
    if (tagged) return tagged;
  }

  const byTown = hubFromTown(e.town);
  if (byTown) return byTown;

  const src = (e.sourceLink ?? '').toLowerCase();
  if (src) {
    const byDomain = LOCATIONS.find(l => (l.domains ?? []).some(d => src.includes(d)));
    if (byDomain) return byDomain;
  }

  return DEFAULT_LOCATION;
}

/** The hub a town belongs to, or null when the town isn't on any hub's list. */
export function hubFromTown(townRaw: string | null | undefined): LocationDef | null {
  const town = normTown(townRaw);
  if (!town) return null;
  // Longest town name wins so 'east providence' is tested before 'providence'
  let best: { hub: LocationDef; len: number } | null = null;
  for (const hub of LOCATIONS) {
    for (const t of hub.towns) {
      if ((town === t || town.startsWith(t + ' ') || town.endsWith(' ' + t)) && (!best || t.length > best.len)) {
        best = { hub, len: t.length };
      }
    }
  }
  return best ? best.hub : null;
}

/** Does an event belong to this hub? */
export function eventInLocation(e: HubFields, loc: LocationDef): boolean {
  return hubForEvent(e).slug === loc.slug;
}

/** Tidy a town for display: 'Plymouth, MA' → 'Plymouth', 'Saratoga' → 'Saratoga Springs'. */
export function cleanTown(town: string | null | undefined): string {
  const t = (town ?? '')
    .trim()
    .replace(/,\s*(RI|MA|NY|CT|NH|Rhode Island|Massachusetts|New York)\.?\s*$/i, '')
    .trim();
  if (/^saratoga$/i.test(t)) return 'Saratoga Springs';
  return t;
}
