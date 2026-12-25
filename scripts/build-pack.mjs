// Daily: official feeds -> 2-pass verified MCQs -> packs/YYYY-MM-DD.json + manifest.json + state.json + rejected.json.
// Zero npm dependencies (Node 22+).
import { readFile, writeFile, readdir } from 'node:fs/promises';
import {
  DEFAULT_ALLOWED_HOSTS,
  hashId,
  isAllowedUrl,
  parseRssOldestFirst,
  runPipeline,
  safeFetchText,
  stripHtml,
} from './lib.mjs';

const KEY = process.env.GEMINI_API_KEY;
const MODEL = process.env.GEMINI_MODEL || 'gemini-3.8-flash';
const VERIFIER_MODEL = process.env.VERIFIER_MODEL || MODEL;
const API = process.env.GEMINI_BASE || 'https://generativelanguage.googleapis.com/v1beta';
if (!KEY) throw new Error('GEMINI_API_KEY is not set');

const readJson = async (p, fallback = null) => {
  try {
    return JSON.parse(await readFile(p, 'utf8'));
  } catch (e) {
    if (fallback !== null && e?.code === 'ENOENT') return fallback;
    throw e;
  }
};

const cfg = await readJson('config.json');
const allowedHosts = cfg.allowedHosts ?? DEFAULT_ALLOWED_HOSTS;
const maxRedirects = cfg.maxRedirects ?? 5;
const dedupeDays = cfg.dedupeWindowDays ?? 90;
const maxPerRun = cfg.maxArticlesPerRun ?? 6;
const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date());

const state = await readJson('state.json', { processedUrls: {} });
const retracted = await readJson('retracted.json', []);
const retractedSet = new Set(retracted);
const existingRejected = await readJson('rejected.json', []);

const dayFiles = (await readdir('packs'))
  .filter((f) => /^\d{4}-\d{2}-\d{2}\.json$/.test(f))
  .sort();

const cutoffMs = Date.now() - dedupeDays * 86_400_000;
const seenUrls = new Set(Object.keys(state.processedUrls ?? {}));
const recentQuestions = [];
let todayItems = [];

for (const f of dayFiles) {
  const p = await readJson(`packs/${f}`);
  const dayMs = Date.parse(`${p.date}T00:00:00Z`);
  for (const item of p.items ?? []) {
    if (item.sourceUrl) seenUrls.add(item.sourceUrl);
    if (!retractedSet.has(item.id) && Number.isFinite(dayMs) && dayMs >= cutoffMs) {
      recentQuestions.push(item.question);
    }
  }
  if (p.date === today) todayItems = (p.items ?? []).filter((i) => !retractedSet.has(i.id));
}

const articles = [];
const fetchErrors = [];

// Manual inbox markdown files: first line MUST be an allowlisted URL.
const inboxFiles = (await readdir('inbox')).filter((f) => f.endsWith('.md')).sort();
for (const f of inboxFiles) {
  if (articles.length >= maxPerRun) break;
  const raw = await readFile(`inbox/${f}`, 'utf8');
  const [firstLine, ...rest] = raw.split(/\r?\n/);
  const url = firstLine.trim();
  if (!isAllowedUrl(url, allowedHosts)) {
    fetchErrors.push(`inbox/${f}: disallowed host (${url})`);
    continue;
  }
  if (seenUrls.has(url)) continue;
  articles.push({ url, title: f.replace(/\.md$/, ''), text: rest.join(' ').trim() });
  seenUrls.add(url);
}

// Official RSS feeds — oldest unprocessed items first so throttled runs never starve backlog.
for (const feed of cfg.feeds ?? []) {
  try {
    const { text: xml } = await safeFetchText(feed.rss, { allowedHosts, maxRedirects });
    const entries = parseRssOldestFirst(xml);
    if (!entries.length) throw new Error('no <item> entries (feed URL changed?)');
    for (const entry of entries) {
      if (articles.length >= maxPerRun) break;
      if (seenUrls.has(entry.url)) continue;
      if (!isAllowedUrl(entry.url, allowedHosts)) {
        fetchErrors.push(`${feed.name}: disallowed article host (${entry.url})`);
        continue;
      }
      try {
        const { url: finalUrl, text: html } = await safeFetchText(entry.url, {
          allowedHosts,
          maxRedirects,
        });
        if (seenUrls.has(finalUrl)) continue;
        const page = stripHtml(html);
        const at = page.indexOf(entry.title);
        articles.push({
          url: finalUrl,
          title: entry.title,
          text: page.slice(Math.max(at, 0)),
        });
        seenUrls.add(entry.url);
        seenUrls.add(finalUrl);
      } catch (e) {
        fetchErrors.push(e.message);
      }
    }
  } catch (e) {
    fetchErrors.push(`${feed.name}: ${e.message}`);
  }
}

const result = await runPipeline({
  cfg,
  today,
  state,
  recentQuestions,
  articles,
  apiBase: API,
  apiKey: KEY,
  generatorModel: MODEL,
  verifierModel: VERIFIER_MODEL,
});

const allErrors = [...fetchErrors, ...result.errors];
await writeFile('state.json', JSON.stringify(result.nextState, null, 2) + '\n');
await writeFile(
  'rejected.json',
  JSON.stringify([...existingRejected, ...result.rejected].slice(-1000), null, 2) + '\n',
);

const items = [...todayItems, ...result.fresh];
if (items.length) {
  await writeFile(
    `packs/${today}.json`,
    JSON.stringify({ schema: 2, date: today, items }, null, 2) + '\n',
  );
  if (!dayFiles.includes(`${today}.json`)) dayFiles.push(`${today}.json`);
}

const packs = [];
for (const f of dayFiles.sort().slice(-dedupeDays)) {
  const raw = await readFile(`packs/${f}`, 'utf8');
  packs.push({ id: f.replace('.json', ''), path: `packs/${f}`, hash: hashId(raw) });
}

await writeFile(
  'manifest.json',
  JSON.stringify(
    {
      schema: 2,
      generatedAt: new Date().toISOString(),
      lastContentDate: packs.at(-1)?.id ?? null,
      packs,
      retracted,
      exams: await readJson('exams.json', []),
    },
    null,
    2,
  ) + '\n',
);

console.log(
  `articles=${articles.length} added=${result.fresh.length} rejected=${result.rejected.length} errors=${allErrors.length}`,
);
allErrors.forEach((e) => console.log('  !', e));

if ((!articles.length && allErrors.length) || (articles.length && result.modelFailures === articles.length)) {
  process.exit(1);
}
