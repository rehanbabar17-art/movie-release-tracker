import 'dotenv/config';
import { GetObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';

type Movie = { title?: string; name?: string; tmdbId?: number | null; tmdb_id?: number | null; releases?: Array<'cinema' | 'digital'> };
type SeasonRequest = number | { seasonNumber?: number; seasonName?: string; number?: number; name?: string };
type Show = { title?: string; name?: string; tmdbId?: number | null; tmdb_id?: number | null; seasons?: SeasonRequest[]; seasonNumber?: number; seasonName?: string };
type MobileEntry = {
  model?: string;
  title?: string;
  name?: string;
  brand?: string;
  market?: 'PK';
  whatmobileSlug?: string;
  whatmobileUrl?: string;
  priceoyeUrl?: string;
  expectedPricePkr?: number | null;
  officialPricePkr?: number | null;
  pakistanStatus?: 'coming_soon' | 'announced' | 'launched_pk';
  launchDate?: string | null;
};
type Config = { region: string; ntfy?: { server?: string; topic?: string }; movies: Movie[]; shows: Show[]; mobiles?: MobileEntry[] };
type Release = { id: string; title: string; kind: 'cinema' | 'digital' | 'episode' | 'season' | 'mobile_pk'; date: string; detail: string; url: string };
type TrackedStatus = {
  title: string;
  kind: 'movie' | 'tv' | 'mobile';
  tmdbId: number | null;
  upcomingCount: number;
  latestDate: string | null;
  status: string;
  market?: 'PK';
  pakistanStatus?: 'coming_soon' | 'announced' | 'launched_pk';
  expectedPricePkr?: number | null;
  officialPricePkr?: number | null;
  url?: string;
};
type State = { checkedAt?: string; releases: Release[]; notified: string[]; tracked?: TrackedStatus[] };

const PREFIX = 'movie-release-tracker/';
const BUCKET = process.env.B2_BUCKET;
const s3 = new S3Client({
  region: 'us-east-1',
  endpoint: process.env.B2_ENDPOINT?.replace(/\/$/, ''),
  forcePathStyle: true,
  credentials: { accessKeyId: process.env.B2_KEY_ID || '', secretAccessKey: process.env.B2_APPLICATION_KEY || '' }
});

async function readJson<T>(key: string, fallback?: T): Promise<T> {
  try {
    const r = await s3.send(new GetObjectCommand({ Bucket: BUCKET, Key: PREFIX + key }));
    return JSON.parse(await r.Body!.transformToString()) as T;
  } catch (e: any) {
    if ((e?.$metadata?.httpStatusCode === 404 || e?.name === 'NoSuchKey') && fallback !== undefined) return fallback;
    throw e;
  }
}

async function writeJson(key: string, value: unknown) {
  await s3.send(new PutObjectCommand({ Bucket: BUCKET, Key: PREFIX + key, Body: JSON.stringify(value, null, 2), ContentType: 'application/json' }));
}

export async function loadDashboard() {
  const state = await readJson<State>('state.json', { releases: [], notified: [], tracked: [] });
  return { checkedAt: state.checkedAt || null, releases: state.releases || [], tracked: state.tracked || [] };
}

function dateOnly(s?: string | null) {
  const value = s?.slice(0, 10) || '';
  return /^\d{4}-\d{2}-\d{2}$/.test(value) ? value : '';
}

function releaseBaseKey(id: string): string {
  return id.replace(/-\d{4}-\d{2}-\d{2}$/, '');
}

function sanitizeHeader(value: string): string {
  return value
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[\r\n]+/g, ' ')
    .replace(/[^\x20-\x7E]/g, '-')
    .trim();
}

type TmdbSeason = { season_number: number; name: string; air_date?: string | null };

function normalizeSeasonName(name = '') {
  return name.toLocaleLowerCase().normalize('NFKD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]+/g, ' ').trim();
}

function editDistance(a: string, b: string): number {
  const row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    let prev = row[0];
    row[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const old = row[j];
      row[j] = Math.min(row[j] + 1, row[j - 1] + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1));
      prev = old;
    }
  }
  return row[b.length];
}

export function resolveSeason(request: SeasonRequest, available: TmdbSeason[]): TmdbSeason | undefined {
  const requestedNumber = typeof request === 'number' ? request : request.seasonNumber ?? request.number;
  const requestedName = normalizeSeasonName(typeof request === 'number' ? '' : request.seasonName ?? request.name ?? '');
  const numberMatch = available.find(s => s.season_number === requestedNumber);
  if (!requestedName) return numberMatch;
  const exactName = available.find(s => normalizeSeasonName(s.name) === requestedName);
  if (exactName) return exactName;
  if (numberMatch) return numberMatch;
  const ranked = available
    .map(s => ({ season: s, distance: editDistance(requestedName, normalizeSeasonName(s.name)) }))
    .sort((a, b) => a.distance - b.distance || a.season.season_number - b.season.season_number);
  const best = ranked[0];
  return best && best.distance <= Math.max(2, Math.floor(requestedName.length * 0.25)) ? best.season : undefined;
}

function normalizedTitle(title = '') {
  return title.toLocaleLowerCase().normalize('NFKD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]+/g, ' ').trim();
}

function stripLeadingArticle(title = '') {
  return normalizedTitle(title).replace(/^(the|a|an)\s+/, '').trim();
}

type SearchCandidate = { id: number; title?: string; original_title?: string; name?: string; original_name?: string; popularity?: number };

export function chooseTitleMatch<T extends SearchCandidate>(query: string, results: T[]): T | undefined {
  const q = normalizedTitle(query);
  if (!q) return undefined;
  const exact = results.filter(item => [item.title, item.original_title, item.name, item.original_name].some(value => normalizedTitle(value || '') === q));
  if (exact.length) return exact.sort((a, b) => (b.popularity || 0) - (a.popularity || 0))[0];

  const qNoArticle = stripLeadingArticle(query);
  if (qNoArticle) {
    const articleExact = results.filter(item =>
      [item.title, item.original_title, item.name, item.original_name].some(value => stripLeadingArticle(value || '') === qNoArticle)
    );
    if (articleExact.length) return articleExact.sort((a, b) => (b.popularity || 0) - (a.popularity || 0))[0];
  }

  const ranked = results
    .map(item => {
      const names = [item.title, item.original_title, item.name, item.original_name].filter(Boolean).map(value => stripLeadingArticle(value!));
      return { item, distance: Math.min(...names.map(name => editDistance(qNoArticle || q, name))) };
    })
    .sort((a, b) => a.distance - b.distance || (b.item.popularity || 0) - (a.item.popularity || 0));
  return ranked[0]?.item;
}

async function ensureCatalogId(kind: 'movie' | 'tv', item: Movie | Show): Promise<number | undefined> {
  const enteredTitle = (item.title || item.name || '').trim();
  const existing = item.tmdbId ?? item.tmdb_id;
  if (Number.isInteger(existing) && (existing as number) > 0) {
    item.tmdbId = existing as number;
    delete item.tmdb_id;
    if (!item.title && item.name) item.title = item.name;
    return existing as number;
  }
  if (!enteredTitle) {
    console.warn(`Skipping a ${kind} entry without a title or TMDB ID.`);
    return undefined;
  }
  const searchQueries = [enteredTitle];
  const withoutArticle = enteredTitle.replace(/^(the|a|an)\s+/i, '').trim();
  if (withoutArticle && withoutArticle.toLowerCase() !== enteredTitle.toLowerCase()) {
    searchQueries.push(withoutArticle);
  }
  const allResults: SearchCandidate[] = [];
  for (const q of searchQueries) {
    const result = kind === 'movie'
      ? await tmdb<{ results: SearchCandidate[] }>(`/search/movie?query=${encodeURIComponent(q)}`)
      : await tmdb<{ results: SearchCandidate[] }>(`/search/tv?query=${encodeURIComponent(q)}`);
    for (const r of result.results || []) {
      if (!allResults.some(x => x.id === r.id)) allResults.push(r);
    }
  }
  const candidate = chooseTitleMatch(enteredTitle, allResults);
  if (!candidate) {
    console.warn(`TMDB returned no search results for one ${kind} entry; skipping it this run.`);
    return undefined;
  }
  item.tmdbId = candidate.id;
  item.title = (kind === 'movie' ? candidate.title || candidate.original_title : candidate.name || candidate.original_name) || enteredTitle;
  delete item.name;
  delete item.tmdb_id;
  console.log(`Linked one ${kind} entry to a TMDB catalog record; saving the match to B2.`);
  return candidate.id;
}

export type ReminderStage = 'announced' | 30 | 7 | 3 | 0;

export function getReminderStage(releaseDate: string, today = new Date().toISOString().slice(0, 10)): ReminderStage | null {
  const daysUntil = Math.round((Date.parse(`${releaseDate}T00:00:00Z`) - Date.parse(`${today}T00:00:00Z`)) / 86_400_000);
  if (!Number.isFinite(daysUntil) || daysUntil < 0) return null;
  if (daysUntil === 0) return 0;
  if (daysUntil <= 3) return 3;
  if (daysUntil <= 7) return 7;
  if (daysUntil <= 30) return 30;
  return 'announced';
}

async function tmdb<T>(path: string): Promise<T> {
  const key = process.env.TMDB_API_KEY;
  if (!key) throw new Error('TMDB_API_KEY is not configured');
  const url = new URL(`https://api.themoviedb.org/3${path}`);
  const isV3ApiKey = /^[a-f0-9]{32}$/i.test(key);
  if (isV3ApiKey) url.searchParams.set('api_key', key);
  const headers: Record<string, string> = { accept: 'application/json' };
  if (!isV3ApiKey) headers.Authorization = `Bearer ${key}`;
  const r = await fetch(url, { headers });
  if (!r.ok) throw new Error(`TMDB returned ${r.status} for ${path}`);
  return r.json() as Promise<T>;
}

type CountryReleaseBucket = {
  iso_3166_1: string;
  release_dates: Array<{ release_date: string; type: number; note?: string }>;
};

function mapMovieReleaseType(type: number, includePremiere = false): 'cinema' | 'digital' | null {
  if ([2, 3].includes(type)) return 'cinema';
  if ([4, 7].includes(type)) return 'digital';
  if (includePremiere && type === 1) return 'cinema';
  return null;
}

function collectMovieEntries(
  movieId: number,
  movieTitle: string,
  region: string,
  today: string,
  allowedKinds: Array<'cinema' | 'digital'>,
  movieInfo: { title?: string; release_date?: string | null },
  releaseBuckets: CountryReleaseBucket[]
): { releases: Release[]; latestDate: string | null; upcomingCount: number } {
  const orderedCountries: CountryReleaseBucket[] = [];
  const preferred = [region, 'US'];
  for (const code of preferred) {
    const match = releaseBuckets.find(x => x.iso_3166_1 === code);
    if (match && !orderedCountries.includes(match)) orderedCountries.push(match);
  }
  for (const bucket of releaseBuckets) {
    if (!orderedCountries.includes(bucket)) orderedCountries.push(bucket);
  }

  const extractFromBucket = (bucket: CountryReleaseBucket, includePremiere: boolean) => {
    const items: Release[] = [];
    for (const r of bucket.release_dates || []) {
      const kind = mapMovieReleaseType(r.type, includePremiere);
      if (!kind || (allowedKinds.length && !allowedKinds.includes(kind))) continue;
      const date = dateOnly(r.release_date);
      if (!date) continue;
      items.push({
        id: `movie-${movieId}-${kind}-${date}`,
        title: movieTitle,
        kind,
        date,
        detail:
          r.note ||
          (r.type === 1
            ? `Premiere release · ${bucket.iso_3166_1}`
            : kind === 'cinema'
            ? `Cinema release · ${bucket.iso_3166_1}`
            : `Digital release · ${bucket.iso_3166_1}`),
        url: `https://www.themoviedb.org/movie/${movieId}`
      });
    }
    return items;
  };

  let picked: Release[] = [];
  for (const bucket of orderedCountries) {
    const items = extractFromBucket(bucket, false);
    if (items.some(i => i.date >= today)) {
      picked = items;
      break;
    }
  }
  if (!picked.some(i => i.date >= today)) {
    for (const bucket of orderedCountries) {
      const items = extractFromBucket(bucket, true);
      if (items.some(i => i.date >= today)) {
        picked = items;
        break;
      }
    }
  }
  if (!picked.length) {
    for (const bucket of orderedCountries) {
      const items = extractFromBucket(bucket, false);
      if (items.length) {
        picked = items;
        break;
      }
    }
  }
  const primaryDate = dateOnly(movieInfo.release_date);
  if (primaryDate && (!picked.some(i => i.date >= today) || (primaryDate >= today && !picked.some(i => i.date === primaryDate)))) {
    picked.push({
      id: `movie-${movieId}-cinema-${primaryDate}`,
      title: movieTitle,
      kind: 'cinema',
      date: primaryDate,
      detail: 'Announced theatrical release',
      url: `https://www.themoviedb.org/movie/${movieId}`
    });
  }

  const deduped = [...new Map(picked.map(r => [r.id, r])).values()];
  let latestDate: string | null = null;
  let upcomingCount = 0;
  for (const item of deduped) {
    if (!latestDate || item.date > latestDate) latestDate = item.date;
    if (item.date >= today) upcomingCount++;
  }
  return { releases: deduped, latestDate, upcomingCount };
}

// ---------- Pakistan-Only Mobile Release Checking (WhatMobile PK + PriceOye PK + Google News PK) ----------

function mobileSlugKey(model: string): string {
  return normalizedTitle(model).replace(/\s+/g, '-');
}

function inferMobileBrand(model: string, explicitBrand?: string): string {
  if (explicitBrand?.trim()) return explicitBrand.trim();
  const clean = model.trim();
  if (/^iphone\b/i.test(clean)) return 'Apple';
  if (/^galaxy\b/i.test(clean)) return 'Samsung';
  if (/^(redmi|poco)\b/i.test(clean)) return 'Xiaomi';
  return clean.split(/\s+/)[0] || 'Mobile';
}

function buildWhatMobileCandidateSlugs(model: string, brand: string): string[] {
  const clean = model.trim().replace(/\s+/g, ' ');
  const brandLower = brand.toLowerCase();
  const withoutBrand = clean.toLowerCase().startsWith(brandLower + ' ')
    ? clean.slice(brand.length).trim()
    : clean;
  const hyphenRest = withoutBrand.replace(/[^a-z0-9]+/gi, '-').replace(/^-|-$/g, '');
  const titleBrand = brand.charAt(0).toUpperCase() + brand.slice(1);
  const fullUnderscore = clean.replace(/[^a-z0-9]+/gi, '-').replace(/^-|-$/g, '');
  return [...new Set([`${titleBrand}_${hyphenRest}`, `${brand}_${hyphenRest}`, fullUnderscore].filter(Boolean))];
}

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function containsExactModel(text: string, model: string): boolean {
  const normText = ` ${normalizedTitle(text)} `;
  const normModel = normalizedTitle(model);
  if (!normModel) return false;
  const re = new RegExp(`\\b${escapeRegex(normModel)}\\b(?!\\s+(?:max|ultra|plus|mini|lite|pro|fe|5g|4g)\\b)`, 'i');
  return re.test(normText);
}

const MONTHS: Record<string, string> = {
  january: '01', jan: '01',
  february: '02', feb: '02',
  march: '03', mar: '03',
  april: '04', apr: '04',
  may: '05',
  june: '06', jun: '06',
  july: '07', jul: '07',
  august: '08', aug: '08',
  september: '09', sep: '09', sept: '09',
  october: '10', oct: '10',
  november: '11', nov: '11',
  december: '12', dec: '12'
};

function parseExplicitCalendarDate(text: string): string | null {
  const iso = text.match(/\b(202[6-9]|203\d)-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])\b/);
  if (iso) return iso[0];

  const mdy = text.match(/\b(January|February|March|April|May|June|July|August|September|October|November|December|Jan|Feb|Mar|Apr|Jun|Jul|Aug|Sep|Sept|Oct|Nov|Dec)\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(202[6-9]|203\d)\b/i);
  if (mdy) {
    const m = MONTHS[mdy[1].toLowerCase()];
    const d = mdy[2].padStart(2, '0');
    if (m) return `${mdy[3]}-${m}-${d}`;
  }

  const dmy = text.match(/\b(\d{1,2})(?:st|nd|rd|th)?\s+(January|February|March|April|May|June|July|August|September|October|November|December|Jan|Feb|Mar|Apr|Jun|Jul|Aug|Sep|Sept|Oct|Nov|Dec),?\s+(202[6-9]|203\d)\b/i);
  if (dmy) {
    const m = MONTHS[dmy[2].toLowerCase()];
    const d = dmy[1].padStart(2, '0');
    if (m) return `${dmy[3]}-${m}-${d}`;
  }
  return null;
}

type WhatMobileResult = {
  url: string;
  title: string;
  isComingSoon: boolean;
  expectedPricePkr: number | null;
  officialPricePkr: number | null;
};

async function fetchWhatMobilePage(url: string): Promise<WhatMobileResult | null> {
  try {
    const res = await fetch(url, { headers: { 'user-agent': 'Mozilla/5.0' } });
    if (!res.ok) return null;
    const html = await res.text();
    const title = html.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i)?.[1]?.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim() || '';
    if (!title) return null;
    const h1Idx = html.search(/<h1\b/i);
    const block = (h1Idx >= 0 ? html.slice(h1Idx, h1Idx + 1200) : html.slice(0, 2500))
      .replace(/<script[\s\S]*?<\/script>/gi, ' ')
      .replace(/<style[\s\S]*?<\/style>/gi, ' ')
      .replace(/<[^>]+>/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    const isComingSoon = /\bcoming\s*soon\b/i.test(block) || /\bexpected\s*rs\.?/i.test(block);
    const expMatch = block.match(/Expected\s*Rs\.?\s*([\d,]+)/i);
    const offMatch = !isComingSoon ? block.match(/Rs\.?\s*([\d,]+)/i) : null;
    let ldPrice: number | null = null;
    for (const m of html.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/gi)) {
      try {
        const obj = JSON.parse(m[1]);
        if (obj['@type'] === 'Product' && obj.offers) {
          const p = Number(obj.offers.Price ?? obj.offers.price);
          if (Number.isFinite(p) && p > 0) ldPrice = p;
        }
      } catch {
        // ignore invalid json-ld
      }
    }
    const expectedPricePkr = isComingSoon ? (expMatch ? Number(expMatch[1].replace(/,/g, '')) : ldPrice) : null;
    const officialPricePkr = !isComingSoon ? (offMatch ? Number(offMatch[1].replace(/,/g, '')) : ldPrice) : null;
    return { url, title, isComingSoon, expectedPricePkr, officialPricePkr };
  } catch {
    return null;
  }
}

async function resolveWhatMobileMobile(model: string, brand: string, entry: MobileEntry): Promise<WhatMobileResult | null> {
  if (entry.whatmobileUrl) {
    const direct = await fetchWhatMobilePage(entry.whatmobileUrl);
    if (direct && containsExactModel(direct.title, model)) return direct;
  }
  if (entry.whatmobileSlug) {
    const slugRes = await fetchWhatMobilePage(`https://www.whatmobile.com.pk/${entry.whatmobileSlug.replace(/^\//, '')}`);
    if (slugRes && containsExactModel(slugRes.title, model)) return slugRes;
  }
  for (const candidateSlug of buildWhatMobileCandidateSlugs(model, brand)) {
    const candidateRes = await fetchWhatMobilePage(`https://www.whatmobile.com.pk/${candidateSlug}`);
    if (candidateRes && containsExactModel(candidateRes.title, model)) return candidateRes;
  }
  // Search brand coming-soon & active listing pages on WhatMobile
  for (const listPath of [`Comingsoon_${brand}_Mobiles_Prices`, `${brand}_Mobiles_Prices`]) {
    try {
      const res = await fetch(`https://www.whatmobile.com.pk/${listPath}`, { headers: { 'user-agent': 'Mozilla/5.0' } });
      if (!res.ok) continue;
      const html = await res.text();
      for (const m of html.matchAll(/<a[^>]*href="(\/[^"]+)"[^>]*>([\s\S]*?)<\/a>/gi)) {
        const href = m[1];
        const linkText = m[2].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
        if (containsExactModel(linkText, model)) {
          const found = await fetchWhatMobilePage(`https://www.whatmobile.com.pk${href}`);
          if (found) return found;
        }
      }
    } catch {
      // continue
    }
  }
  return null;
}

type PriceOyeResult = {
  url: string;
  pricePkr: number | null;
  availability: 'InStock' | 'PreOrder' | 'OutOfStock';
};

async function checkPriceOyePakistan(model: string, brand: string, explicitUrl?: string): Promise<PriceOyeResult | null> {
  const brandSlug = brand.toLowerCase().replace(/[^a-z0-9]+/g, '-');
  const modelSlug = mobileSlugKey(model);
  const candidateUrl = explicitUrl || `https://priceoye.pk/mobiles/${brandSlug}/${modelSlug}`;
  try {
    const res = await fetch(candidateUrl, { headers: { 'user-agent': 'Mozilla/5.0' } });
    if (!res.ok) return null;
    const html = await res.text();
    for (const m of html.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/gi)) {
      try {
        const obj = JSON.parse(m[1]);
        if (obj['@type'] === 'Product' && containsExactModel(obj.name || '', model)) {
          const offers = obj.offers || {};
          const p = Number(offers.price ?? offers.Price);
          const availRaw = String(offers.availability || '');
          const availability: PriceOyeResult['availability'] = /PreOrder/i.test(availRaw)
            ? 'PreOrder'
            : /InStock/i.test(availRaw)
            ? 'InStock'
            : 'OutOfStock';
          return {
            url: candidateUrl,
            pricePkr: Number.isFinite(p) && p > 0 ? p : null,
            availability
          };
        }
      } catch {
        // ignore invalid json
      }
    }
  } catch {
    // ignore fetch failures
  }
  return null;
}

async function checkPakistanNewsLaunchDate(model: string, today: string): Promise<{ date: string; sourceUrl: string; headline: string } | null> {
  try {
    const q = `"${model}" Pakistan (launch OR launching OR release OR available)`;
    const rssUrl = `https://news.google.com/rss/search?q=${encodeURIComponent(q)}&hl=en-PK&gl=PK&ceid=PK:en`;
    const res = await fetch(rssUrl, { headers: { 'user-agent': 'Mozilla/5.0' } });
    if (!res.ok) return null;
    const xml = await res.text();
    for (const m of xml.matchAll(/<item>([\s\S]*?)<\/item>/gi)) {
      const itemXml = m[1];
      const title = (itemXml.match(/<title>([\s\S]*?)<\/title>/i)?.[1] || '').replace(/<!\[CDATA\[|\]\]>/g, '').trim();
      const desc = (itemXml.match(/<description>([\s\S]*?)<\/description>/i)?.[1] || '').replace(/<[^>]+>/g, ' ').trim();
      const link = (itemXml.match(/<link>([\s\S]*?)<\/link>/i)?.[1] || '').trim();
      const combined = `${title} ${desc}`;
      if (!containsExactModel(combined, model)) continue;
      // Strictly require Pakistan market context (ignore China/India/Global launch stories)
      if (!/\bpakistan\b/i.test(combined)) continue;
      if (!/\b(launch(?:es|ing|ed)?|releas(?:e|ing|ed)|available\s+in\s+pakistan|sale\s+in\s+pakistan|arriving\s+in\s+pakistan)\b/i.test(combined)) continue;
      if (/\bexpected\s+price\b/i.test(title) && !/\b(launch\s+date|launching\s+on|releases?\s+on)\b/i.test(combined)) continue;
      const parsedDate = parseExplicitCalendarDate(combined);
      if (parsedDate && parsedDate >= today) {
        return { date: parsedDate, sourceUrl: link, headline: title };
      }
    }
  } catch {
    // ignore RSS errors
  }
  return null;
}

async function syncMoviesJsonIfPresent(upcoming: Release[], notifiedSet: Set<string>, tracked: TrackedStatus[], checkedAt: string) {
  try {
    const store = await readJson<any>('movies.json', null);
    if (!store || !Array.isArray(store.items)) return;

    let changed = false;
    for (const item of store.items) {
      const isMobile = item.type === 'mobile';
      const isMovie = item.type === 'movie' && (item.seasonNumber === null || item.seasonNumber === undefined);
      const tmdbId = item.tmdbId ? Number(item.tmdbId) : null;
      const titleLower = (item.title || '').toLowerCase();

      const matchingReleases = upcoming
        .filter(r => {
          if (isMobile) return r.kind === 'mobile_pk' && r.title.toLowerCase() === titleLower;
          if (tmdbId && r.url && r.url.includes(`/${isMovie ? 'movie' : 'tv'}/${tmdbId}`)) return true;
          return r.title.toLowerCase() === titleLower;
        })
        .sort((a, b) => {
          const d = a.date.localeCompare(b.date);
          if (d !== 0) return d;
          const rank = (k: Release['kind']) => (k === 'season' || k === 'cinema' || k === 'mobile_pk' ? 0 : k === 'digital' ? 1 : 2);
          return rank(a.kind) - rank(b.kind);
        });

      const primary = matchingReleases[0];
      const diag = tracked.find(t => {
        if (isMobile) return t.kind === 'mobile' && t.title.toLowerCase() === titleLower;
        return (tmdbId && t.tmdbId === tmdbId && t.kind === (isMovie ? 'movie' : 'tv')) || t.title.toLowerCase() === titleLower;
      });

      if (primary) {
        const alertStages = {
          announced: notifiedSet.has(`${primary.id}:announced`),
          d30: notifiedSet.has(`${primary.id}:d30`),
          d7: notifiedSet.has(`${primary.id}:d7`) || notifiedSet.has(primary.id),
          d3: notifiedSet.has(`${primary.id}:d3`),
          d0: notifiedSet.has(`${primary.id}:d0`)
        };
        if (
          item.releaseDate !== primary.date ||
          item.detail !== primary.detail ||
          item.status !== 'confirmed' ||
          JSON.stringify(item.alertStages || {}) !== JSON.stringify(alertStages)
        ) {
          item.releaseDate = primary.date;
          item.status = 'confirmed';
          item.detail = primary.detail;
          item.url = primary.url;
          item.alertStages = alertStages;
          item.updatedAt = checkedAt;
          changed = true;
        }
      }

      if (diag) {
        if (
          item.trackedStatus !== diag.status ||
          item.latestKnownDate !== diag.latestDate ||
          item.upcomingCount !== diag.upcomingCount ||
          (isMobile && (item.expectedPricePkr !== diag.expectedPricePkr || item.officialPricePkr !== diag.officialPricePkr || item.pakistanStatus !== diag.pakistanStatus))
        ) {
          item.trackedStatus = diag.status;
          item.latestKnownDate = diag.latestDate;
          item.upcomingCount = diag.upcomingCount;
          if (isMobile) {
            item.expectedPricePkr = diag.expectedPricePkr ?? null;
            item.officialPricePkr = diag.officialPricePkr ?? null;
            item.pakistanStatus = diag.pakistanStatus;
            if (diag.pakistanStatus === 'launched_pk') item.status = 'released';
          }
          changed = true;
        }
      }
    }

    if (changed) {
      if (store.config) store.config.lastAudit = checkedAt;
      await writeJson('movies.json', store);
      console.log('Synchronized updated release dates to B2 movies.json.');
    }
  } catch (err) {
    console.warn('Skipped optional B2 movies.json sync:', err instanceof Error ? err.message : err);
  }
}

export async function checkReleases() {
  if (!BUCKET || !process.env.B2_ENDPOINT || !process.env.B2_KEY_ID || !process.env.B2_APPLICATION_KEY) {
    throw new Error('Configure B2_BUCKET, B2_ENDPOINT, B2_KEY_ID and B2_APPLICATION_KEY');
  }
  const config = await readJson<Config>('config.json');
  const state = await readJson<State>('state.json', { releases: [], notified: [] });
  const region = (config.region || process.env.RELEASE_REGION || 'US').toUpperCase();
  const today = new Date().toISOString().slice(0, 10);
  const found: Release[] = [];
  const tracked: TrackedStatus[] = [];
  const immediateMobileAlerts: Array<{ key: string; title: string; body: string; tags: string; url: string; priority: 'high' | 'default' }> = [];

  for (const [idx, m] of (config.movies || []).entries()) {
    m.releases = ['cinema', 'digital'];
    const movieId = await ensureCatalogId('movie', m);
    if (!movieId) {
      tracked.push({
        title: m.title || m.name || 'Unknown movie',
        kind: 'movie',
        tmdbId: null,
        upcomingCount: 0,
        latestDate: null,
        status: 'No TMDB match found'
      });
      continue;
    }
    const [movieInfo, releaseDatesData] = await Promise.all([
      tmdb<{ title?: string; release_date?: string | null }>(`/movie/${movieId}`),
      tmdb<{ results: CountryReleaseBucket[] }>(`/movie/${movieId}/release_dates`)
    ]);
    if (movieInfo.title) m.title = movieInfo.title;
    const movieTitle = m.title || m.name || `Movie ${movieId}`;
    const { releases: movieReleases, latestDate: movieLatest, upcomingCount: movieUpcoming } = collectMovieEntries(
      movieId,
      movieTitle,
      region,
      today,
      m.releases,
      movieInfo,
      releaseDatesData.results || []
    );
    found.push(...movieReleases);
    console.log(`Movie #${idx + 1}: ${movieUpcoming} upcoming date(s), latest ${movieLatest || 'none'}.`);
    tracked.push({
      title: movieTitle,
      kind: 'movie',
      tmdbId: movieId,
      upcomingCount: movieUpcoming,
      latestDate: movieLatest,
      status: movieUpcoming > 0 ? `${movieUpcoming} upcoming date(s)` : movieLatest ? `Latest date ${movieLatest} (past)` : 'No release date listed on TMDB yet'
    });
  }

  for (const [idx, show] of (config.shows || []).entries()) {
    const showId = await ensureCatalogId('tv', show);
    if (!showId) {
      tracked.push({
        title: show.title || show.name || 'Unknown series',
        kind: 'tv',
        tmdbId: null,
        upcomingCount: 0,
        latestDate: null,
        status: 'No TMDB match found'
      });
      continue;
    }
    const info = await tmdb<{
      name?: string;
      seasons?: TmdbSeason[];
      next_episode_to_air?: { id: number; name?: string; season_number: number; episode_number: number; air_date?: string | null } | null;
    }>(`/tv/${showId}`);
    if (info.name) show.title = info.name;
    const showTitle = show.title || show.name || `Series ${showId}`;
    const available = (info.seasons || []).filter(s => s.season_number >= 0);
    const requests: SeasonRequest[] = show.seasons?.length
      ? show.seasons
      : show.seasonNumber
      ? [{ seasonNumber: show.seasonNumber, seasonName: show.seasonName || `Season ${show.seasonNumber}` }]
      : available.map(s => s.season_number);
    const canonicalRequests: SeasonRequest[] = [];
    const checkedSeasonNumbers = new Set<number>();
    let showUpcoming = 0;
    let showLatest: string | null = null;

    const recordDate = (d: string) => {
      if (!showLatest || d > showLatest) showLatest = d;
      if (d >= today) showUpcoming++;
    };

    const collectSeason = async (sn: number, fallbackName?: string, fallbackAirDate?: string | null) => {
      const season = await tmdb<{ name?: string; air_date?: string | null; episodes?: Array<{ id: number; name: string; episode_number: number; air_date?: string }> }>(`/tv/${showId}/season/${sn}`);
      const seasonName = season.name || fallbackName || (sn === 0 ? 'Specials' : `Season ${sn}`);
      const firstEpisodeDate = (season.episodes || [])
        .map(ep => dateOnly(ep.air_date))
        .filter(Boolean)
        .sort()[0];
      const seasonReleaseDate = dateOnly(season.air_date || fallbackAirDate || firstEpisodeDate || undefined);
      if (seasonReleaseDate) {
        recordDate(seasonReleaseDate);
        found.push({
          id: `season-${showId}-${sn}-${seasonReleaseDate}`,
          title: showTitle,
          kind: 'season',
          date: seasonReleaseDate,
          detail: sn === 0 ? `Specials: ${seasonName} premiere` : `Season ${sn}: ${seasonName} premiere`,
          url: `https://www.themoviedb.org/tv/${showId}/season/${sn}`
        });
      }
      for (const ep of season.episodes || []) {
        const date = dateOnly(ep.air_date);
        if (!date) continue;
        recordDate(date);
        found.push({
          id: `episode-${ep.id}-${date}`,
          title: showTitle,
          kind: 'episode',
          date,
          detail: `${seasonName}, Episode ${ep.episode_number}: ${ep.name}`,
          url: `https://www.themoviedb.org/tv/${showId}/season/${sn}`
        });
      }
      return seasonName;
    };

    for (const request of requests) {
      const seasonMeta = resolveSeason(request, available);
      if (!seasonMeta) {
        console.warn('Could not match one requested season to TMDB; leaving that season entry unchanged in B2.');
        canonicalRequests.push(request);
        continue;
      }
      const sn = seasonMeta.season_number;
      checkedSeasonNumbers.add(sn);
      canonicalRequests.push({ seasonNumber: sn, seasonName: seasonMeta.name });
      await collectSeason(sn, seasonMeta.name, seasonMeta.air_date);
    }

    for (const seasonMeta of available) {
      if (checkedSeasonNumbers.has(seasonMeta.season_number)) continue;
      await collectSeason(seasonMeta.season_number, seasonMeta.name, seasonMeta.air_date);
    }

    if (info.next_episode_to_air?.air_date) {
      const nextEp = info.next_episode_to_air;
      const date = dateOnly(nextEp.air_date);
      const epId = `episode-${nextEp.id}-${date}`;
      if (date && !found.some(r => r.id === epId)) {
        recordDate(date);
        found.push({
          id: epId,
          title: showTitle,
          kind: 'episode',
          date,
          detail: `Season ${nextEp.season_number}, Episode ${nextEp.episode_number}: ${nextEp.name || 'Upcoming episode'}`,
          url: `https://www.themoviedb.org/tv/${showId}/season/${nextEp.season_number}`
        });
      }
    }

    if (show.seasons?.length) {
      show.seasons = [...new Map(canonicalRequests.map((s, i) => [typeof s === 'number' ? s : s.seasonNumber ?? s.number ?? i, s])).values()];
    }

    console.log(`Show #${idx + 1}: ${available.length} TMDB season(s) checked, ${showUpcoming} upcoming date(s), latest ${showLatest || 'none'}.`);
    tracked.push({
      title: showTitle,
      kind: 'tv',
      tmdbId: showId,
      upcomingCount: showUpcoming,
      latestDate: showLatest,
      status: showUpcoming > 0 ? `${showUpcoming} upcoming date(s)` : showLatest ? `Latest date ${showLatest} (past)` : 'No air date listed on TMDB yet'
    });
  }

  // ---------- Check Tracked Mobiles (Pakistan Market Only) ----------
  for (const [idx, mobile] of (config.mobiles || []).entries()) {
    const modelName = (mobile.model || mobile.title || mobile.name || '').trim();
    if (!modelName) continue;
    const brand = inferMobileBrand(modelName, mobile.brand);
    const slug = mobileSlugKey(modelName);
    mobile.model = modelName;
    mobile.brand = brand;
    mobile.market = 'PK';

    const [wm, po, pkNews] = await Promise.all([
      resolveWhatMobileMobile(modelName, brand, mobile),
      checkPriceOyePakistan(modelName, brand, mobile.priceoyeUrl),
      checkPakistanNewsLaunchDate(modelName, today)
    ]);

    if (wm) {
      mobile.whatmobileUrl = wm.url;
      mobile.whatmobileSlug = wm.url.replace(/^https?:\/\/[^/]+\//, '');
    }
    if (po) {
      mobile.priceoyeUrl = po.url;
    }

    const expectedPricePkr = wm?.expectedPricePkr ?? mobile.expectedPricePkr ?? null;
    const officialPricePkr = po?.pricePkr ?? wm?.officialPricePkr ?? null;
    const isLaunchedPk = Boolean((po && (po.availability === 'InStock' || po.availability === 'PreOrder')) || (wm && !wm.isComingSoon && wm.officialPricePkr));
    const announcedLaunchDate = pkNews?.date || (mobile.launchDate && mobile.launchDate >= today ? mobile.launchDate : null);

    mobile.expectedPricePkr = expectedPricePkr;
    mobile.officialPricePkr = officialPricePkr;
    mobile.launchDate = announcedLaunchDate;
    mobile.pakistanStatus = isLaunchedPk ? 'launched_pk' : announcedLaunchDate ? 'announced' : 'coming_soon';

    const primaryUrl = po?.url || wm?.url || `https://www.whatmobile.com.pk/${mobile.whatmobileSlug || buildWhatMobileCandidateSlugs(modelName, brand)[0]}`;
    const priceLabel = officialPricePkr
      ? `Rs. ${officialPricePkr.toLocaleString()}`
      : expectedPricePkr
      ? `Expected Rs. ${expectedPricePkr.toLocaleString()}`
      : 'Price TBD';

    if (announcedLaunchDate) {
      found.push({
        id: `mobile-pk-${slug}-${announcedLaunchDate}`,
        title: modelName,
        kind: 'mobile_pk',
        date: announcedLaunchDate,
        detail: `Pakistan Launch · ${priceLabel}`,
        url: pkNews?.sourceUrl || primaryUrl
      });
    }

    if (isLaunchedPk) {
      const availLabel = po?.availability === 'PreOrder' ? 'Pre-Order Open in Pakistan' : 'Launched in Pakistan';
      const alertKey = po?.availability === 'PreOrder' ? `mobile-pk-${slug}:preorder-pk` : `mobile-pk-${slug}:launched-pk`;
      immediateMobileAlerts.push({
        key: alertKey,
        title: `${modelName} - ${availLabel}!`,
        body: `${availLabel} (${priceLabel}).\nMarket: Pakistan (PK)\nSource: ${po ? 'PriceOye & WhatMobile PK' : 'WhatMobile PK'}`,
        tags: 'iphone,flag_pk,tada',
        url: primaryUrl,
        priority: 'high'
      });
      if (!announcedLaunchDate) {
        found.push({
          id: `mobile-pk-${slug}-${today}`,
          title: modelName,
          kind: 'mobile_pk',
          date: today,
          detail: `${availLabel} · ${priceLabel}`,
          url: primaryUrl
        });
      }
    }

    const statusText = isLaunchedPk
      ? `${po?.availability === 'PreOrder' ? 'Pre-Order' : 'Available'} in Pakistan · ${priceLabel}`
      : announcedLaunchDate
      ? `PK Launch Announced (${announcedLaunchDate}) · ${priceLabel}`
      : wm
      ? `Coming Soon in Pakistan · ${priceLabel}`
      : 'Tracking Pakistan Market (WhatMobile / PriceOye)';

    console.log(`Mobile #${idx + 1} (${modelName} [PK]): ${statusText}`);
    tracked.push({
      title: modelName,
      kind: 'mobile',
      tmdbId: null,
      upcomingCount: announcedLaunchDate || isLaunchedPk ? 1 : 0,
      latestDate: announcedLaunchDate || (isLaunchedPk ? today : null),
      status: statusText,
      market: 'PK',
      pakistanStatus: mobile.pakistanStatus,
      expectedPricePkr,
      officialPricePkr,
      url: primaryUrl
    });
  }

  await writeJson('config.json', config);

  const upcoming = [...new Map(found.filter(r => r.date >= today).map(r => [r.id, r])).values()]
    .sort((a, b) => a.date.localeCompare(b.date) || a.title.localeCompare(b.title));

  const previousByBase = new Map<string, Release>();
  for (const prev of state.releases || []) {
    previousByBase.set(releaseBaseKey(prev.id), prev);
  }

  const already = new Set(state.notified || []);
  for (const release of upcoming) if (already.has(release.id)) already.add(`${release.id}:d7`);

  const stageKey = (id: string, stage: ReminderStage) =>
    stage === 'announced' ? `${id}:announced` : `${id}:d${stage}`;

  const due = upcoming
    .map(r => ({ release: r, stage: getReminderStage(r.date, today) }))
    .filter((item): item is { release: Release; stage: ReminderStage } => item.stage !== null)
    .filter(({ release, stage }) => !already.has(stageKey(release.id, stage)));

  const ntfyTopic = (config.ntfy?.topic || process.env.NTFY_TOPIC || '').trim();
  const ntfyServer = (config.ntfy?.server || process.env.NTFY_SERVER || 'https://ntfy.sh').replace(/\/$/, '');

  let alertsSent = 0;
  if (process.env.SEND_NOTIFICATIONS !== 'false') {
    if (!ntfyTopic) {
      console.warn('ntfy notifications skipped: configure ntfy.topic in B2 config.json or NTFY_TOPIC env var.');
    } else {
      for (const mAlert of immediateMobileAlerts) {
        if (already.has(mAlert.key)) continue;
        const response = await fetch(`${ntfyServer}/${encodeURIComponent(ntfyTopic)}`, {
          method: 'POST',
          headers: {
            Title: sanitizeHeader(mAlert.title),
            Tags: mAlert.tags,
            Click: mAlert.url,
            Priority: mAlert.priority
          },
          body: mAlert.body
        });
        if (!response.ok) throw new Error(`ntfy notification failed (${response.status})`);
        already.add(mAlert.key);
        alertsSent++;
      }

      for (const { release: r, stage } of due) {
        const prev = previousByBase.get(releaseBaseKey(r.id));
        const isDateUpdated = Boolean(prev && prev.date !== r.date);
        const daysUntil = Math.round((Date.parse(`${r.date}T00:00:00Z`) - Date.parse(`${today}T00:00:00Z`)) / 86_400_000);
        const isMobile = r.kind === 'mobile_pk';

        const title =
          isDateUpdated
            ? `${r.title} - ${isMobile ? 'Pakistan ' : ''}Release Date Updated!`
            : stage === 'announced'
            ? `${r.title} - ${isMobile ? 'Pakistan ' : ''}Release Date Announced!`
            : stage === 0
            ? `${r.title} - ${isMobile ? 'Launching in Pakistan Today!' : 'Releasing Today!'}`
            : `${r.title} - ${stage}-day reminder`;

        const body =
          isDateUpdated
            ? `${r.detail}\nPrevious date: ${prev!.date}\nNew release date: ${r.date} (in ${daysUntil} days)`
            : stage === 'announced'
            ? `${r.detail}\nAnnounced release date: ${r.date} (in ${daysUntil} days)\nYou will also receive reminders at 30, 7, and 3 days, plus on release day.`
            : stage === 0
            ? `${r.detail}\nRelease date: ${r.date} (Today!)`
            : `${r.detail}\nRelease date: ${r.date}\nReminder stage: ${stage} days`;

        const tags =
          stage === 0
            ? (isMobile ? 'iphone,tada' : 'popcorn,tada,clapper')
            : isDateUpdated || stage === 'announced'
            ? 'loudspeaker,calendar'
            : isMobile
            ? 'iphone,calendar'
            : 'movie_camera,calendar';

        const response = await fetch(`${ntfyServer}/${encodeURIComponent(ntfyTopic)}`, {
          method: 'POST',
          headers: {
            Title: sanitizeHeader(title),
            Tags: tags,
            Click: r.url,
            Priority: stage === 0 ? 'high' : 'default'
          },
          body
        });
        if (!response.ok) throw new Error(`ntfy notification failed (${response.status})`);
        already.add(stageKey(r.id, stage));
        alertsSent++;
      }
    }
  }

  const checkedAt = new Date().toISOString();
  const next: State = { checkedAt, releases: upcoming, notified: [...already].slice(-5000), tracked };
  await writeJson('state.json', next);
  await syncMoviesJsonIfPresent(upcoming, already, tracked, checkedAt);
  console.log(`Checked ${config.movies?.length || 0} movies, ${config.shows?.length || 0} shows, and ${config.mobiles?.length || 0} PK mobiles; ${upcoming.length} upcoming releases, ${alertsSent} alerts sent.`);
  return next;
}
