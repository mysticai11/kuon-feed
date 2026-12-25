import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import {
  DEFAULT_ALLOWED_HOSTS,
  isAllowedUrl,
  numbersGroundedInArticle,
  parseRssOldestFirst,
  runPipeline,
  safeFetchText,
  shuffleOptions,
  validateCandidate,
} from '../scripts/lib.mjs';

const SAMPLE_ARTICLE = {
  url: 'https://www.pib.gov.in/PressReleasePage.aspx?PRID=12345',
  title: 'RBI Keeps Policy Repo Rate at 6.5 Percent in December 2026',
  text: 'The Monetary Policy Committee of the Reserve Bank of India decided in December 2026 to keep the policy repo rate unchanged at 6.5 percent with a neutral stance. The decision was supported by all six members aiming for durable price stability.',
};

const VALID_CANDIDATE = {
  topic: 'Economy',
  headline: 'RBI MPC December 2026 Repo Rate',
  summary: 'In December 2026, the RBI Monetary Policy Committee kept the repo rate at 6.5 percent with a neutral stance.',
  question: 'What policy repo rate did the RBI Monetary Policy Committee keep in December 2026?',
  options: ['6.5 percent', '5.5 percent', '7.25 percent', '6.0 percent'],
  answerIndex: 0,
  explanation: 'The RBI MPC kept the policy repo rate unchanged at 6.5 percent in December 2026.',
  evidence: 'decided in December 2026 to keep the policy repo rate unchanged at 6.5 percent with a neutral stance.',
};

function startMockServer(handler) {
  return new Promise((resolve) => {
    const server = http.createServer(handler);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({
        base: `http://127.0.0.1:${addr.port}`,
        close: () => new Promise((r) => server.close(r)),
      });
    });
  });
}

describe('kuon-feed safety & trust rules (all 11 checklist items)', () => {
  it('1. enforces exact dot-bounded host allowlist and blocks spoofed subdomains', () => {
    assert.equal(isAllowedUrl('https://pib.gov.in/test', DEFAULT_ALLOWED_HOSTS), true);
    assert.equal(isAllowedUrl('https://www.pib.gov.in/PressReleasePage.aspx?PRID=1', DEFAULT_ALLOWED_HOSTS), true);
    assert.equal(isAllowedUrl('https://dipr.jk.gov.in/notice', DEFAULT_ALLOWED_HOSTS), true);
    assert.equal(isAllowedUrl('https://jkssb.nic.in/notices.html', DEFAULT_ALLOWED_HOSTS), true);
    assert.equal(isAllowedUrl('https://rbi.org.in/press', DEFAULT_ALLOWED_HOSTS), true);

    // Spoofs and unsafe protocols MUST be blocked
    assert.equal(isAllowedUrl('https://evil-pib.gov.in/test', DEFAULT_ALLOWED_HOSTS), false);
    assert.equal(isAllowedUrl('https://pib.gov.in.evil.example/test', DEFAULT_ALLOWED_HOSTS), false);
    assert.equal(isAllowedUrl('http://pib.gov.in/test', DEFAULT_ALLOWED_HOSTS), false);
    assert.equal(isAllowedUrl('file:///etc/passwd', DEFAULT_ALLOWED_HOSTS), false);
    assert.equal(isAllowedUrl('not-a-url', DEFAULT_ALLOWED_HOSTS), false);
  });

  it('2. blocks HTTP redirects to disallowed hosts', async () => {
    const srv = await startMockServer((req, res) => {
      if (req.url === '/start') {
        res.writeHead(302, { location: 'https://evil.example/phish' });
        res.end();
        return;
      }
      if (req.url === '/ok') {
        res.writeHead(200, { 'content-type': 'text/plain' });
        res.end('safe body');
        return;
      }
      res.writeHead(404);
      res.end();
    });
    try {
      await assert.rejects(
        () => safeFetchText(`${srv.base}/start`, { allowedHosts: ['127.0.0.1'], allowHttp: true }),
        /Blocked disallowed host/,
      );
      const ok = await safeFetchText(`${srv.base}/ok`, { allowedHosts: ['127.0.0.1'], allowHttp: true });
      assert.equal(ok.text, 'safe body');
    } finally {
      await srv.close();
    }
  });

  it('3. rejects evidence longer than 300 chars, shorter than 25, or missing from article', () => {
    const longEv = 'a'.repeat(301);
    const articleLong = { ...SAMPLE_ARTICLE, text: `${SAMPLE_ARTICLE.text} ${longEv}` };
    assert.equal(validateCandidate({ ...VALID_CANDIDATE, evidence: longEv }, articleLong).reason, 'evidence_too_long');
    assert.equal(validateCandidate({ ...VALID_CANDIDATE, evidence: 'too short text' }, SAMPLE_ARTICLE).reason, 'evidence_too_short');
    assert.equal(
      validateCandidate({ ...VALID_CANDIDATE, evidence: 'This sentence does not appear anywhere in the source text.' }, SAMPLE_ARTICLE).reason,
      'evidence_not_found_in_article',
    );
    assert.equal(validateCandidate(VALID_CANDIDATE, SAMPLE_ARTICLE).ok, true);
  });

  it('4. rejects banned phrases in question or options', () => {
    for (const phrase of ['All of the above', 'None of the above', 'today', 'recently', 'the article', 'the passage']) {
      const badQ = {
        ...VALID_CANDIDATE,
        options: ['6.5 percent', '5.5 percent', phrase, '6.0 percent'],
      };
      const res = validateCandidate(badQ, SAMPLE_ARTICLE);
      assert.equal(res.ok, false);
      assert.match(res.reason, /^banned_phrase:/);
    }
  });

  it('5. rejects numbers or years in the correct option absent from the article', () => {
    const badNum = {
      ...VALID_CANDIDATE,
      options: ['6.5 percent in 2025', '5.5 percent', '7.25 percent', '6.0 percent'],
    };
    const res = validateCandidate(badNum, SAMPLE_ARTICLE);
    assert.equal(res.ok, false);
    assert.equal(res.reason, 'ungrounded_number:2025');
    assert.equal(numbersGroundedInArticle('6.5 percent', SAMPLE_ARTICLE.text).ok, true);
  });

  it('6. rejects near-duplicates of the last 90 days', () => {
    const prev = ['What policy repo rate did the RBI Monetary Policy Committee maintain in December 2026?'];
    const res = validateCandidate(VALID_CANDIDATE, SAMPLE_ARTICLE, prev, { duplicateJaccardThreshold: 0.72 });
    assert.equal(res.ok, false);
    assert.equal(res.reason, 'near_duplicate_90d');
  });

  it('7. shuffles options deterministically and updates answerIndex accurately', () => {
    let seed = 0.9;
    const fakeRand = () => {
      seed = (seed * 0.61 + 0.17) % 1;
      return seed;
    };
    const out = shuffleOptions(['A-correct', 'B', 'C', 'D'], 0, fakeRand);
    assert.equal(out.options.length, 4);
    assert.equal(out.options[out.answerIndex], 'A-correct');
  });

  it('8. runs independent 2nd verifier with NO answer key, keeps evidence+sourceTitle, and writes rejections', async () => {
    const calls = [];
    const srv = await startMockServer((req, res) => {
      let body = '';
      req.on('data', (c) => { body += c; });
      req.on('end', () => {
        const parsed = JSON.parse(body);
        const promptText = parsed.contents[0].parts[0].text;
        calls.push({ url: req.url, promptText });
        res.writeHead(200, { 'content-type': 'application/json' });
        if (req.url.includes('gen-model')) {
          res.end(JSON.stringify({
            candidates: [{
              content: {
                parts: [{
                  text: JSON.stringify([
                    VALID_CANDIDATE,
                    { ...VALID_CANDIDATE, question: 'Which option mentions All of the above?', options: ['6.5 percent', '5.5 percent', 'All of the above', '6.0 percent'] },
                  ]),
                }],
              },
            }],
          }));
          return;
        }
        // Verifier must NOT receive any concrete answerIndex key, explanation, or evidence label!
        assert.equal(/"answerIndex"\s*:\s*\d\s*[,}]/.test(promptText), false);
        assert.equal(promptText.includes(VALID_CANDIDATE.explanation), false);
        assert.equal(promptText.includes('EVIDENCE:'), false);
        assert.equal(promptText.includes('decided in December 2026 to keep the policy repo rate'), true); // inside ARTICLE
        // Pick whichever option index holds "6.5 percent"
        const lines = promptText.split('\n');
        const matchLine = lines.find((l) => /^\d: 6\.5 percent$/.test(l));
        const idx = matchLine ? Number(matchLine[0]) : -1;
        res.end(JSON.stringify({
          candidates: [{
            content: {
              parts: [{ text: JSON.stringify({ answerIndex: idx, unambiguous: true, supported: true }) }],
            },
          }],
        }));
      });
    });

    try {
      const res = await runPipeline({
        cfg: { secondsBetweenCalls: 0, duplicateJaccardThreshold: 0.72 },
        today: '2026-12-25',
        state: { processedUrls: {} },
        recentQuestions: [],
        articles: [SAMPLE_ARTICLE],
        apiBase: srv.base,
        apiKey: 'mock-key',
        generatorModel: 'gen-model',
        verifierModel: 'ver-model',
        rand: () => 0.1,
        sleepFn: async () => {},
      });
      assert.equal(res.fresh.length, 1);
      assert.equal(res.fresh[0].evidence, VALID_CANDIDATE.evidence);
      assert.equal(res.fresh[0].sourceTitle, SAMPLE_ARTICLE.title);
      assert.equal(res.fresh[0].options[res.fresh[0].answerIndex], '6.5 percent');
      assert.equal(res.rejected.length, 1);
      assert.match(res.rejected[0].reason, /^banned_phrase:/);
      assert.ok(res.nextState.processedUrls[SAMPLE_ARTICLE.url]);
      assert.equal(calls.length, 2);
    } finally {
      await srv.close();
    }
  });

  it('9. records empty-array [] URLs in state.json but NOT URLs where the model failed', async () => {
    const srv = await startMockServer((req, res) => {
      let body = '';
      req.on('data', (c) => { body += c; });
      req.on('end', () => {
        if (body.includes('EMPTY_ONE')) {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ candidates: [{ content: { parts: [{ text: '[]' }] } }] }));
          return;
        }
        res.writeHead(500, { 'content-type': 'text/plain' });
        res.end('boom');
      });
    });
    try {
      const aEmpty = { url: 'https://pib.gov.in/empty', title: 'EMPTY_ONE', text: 'Routine notice with no exam fact.' };
      const aFail = { url: 'https://pib.gov.in/fail', title: 'FAIL_ONE', text: 'Temporary outage.' };
      const res = await runPipeline({
        cfg: { secondsBetweenCalls: 0 },
        today: '2026-12-25',
        state: { processedUrls: {} },
        recentQuestions: [],
        articles: [aEmpty, aFail],
        apiBase: srv.base,
        apiKey: 'mock-key',
        generatorModel: 'gen-model',
        verifierModel: 'ver-model',
        sleepFn: async () => {},
      });
      assert.ok(res.nextState.processedUrls[aEmpty.url], 'empty [] article must be recorded');
      assert.equal(res.nextState.processedUrls[aFail.url], undefined, 'failed article must NOT be recorded');
      assert.equal(res.modelFailures, 1);
    } finally {
      await srv.close();
    }
  });

  it('10. orders RSS entries oldest unprocessed first', () => {
    const xml = `
      <rss><channel>
        <item><title>New</title><link>https://pib.gov.in/new</link><pubDate>Fri, 25 Dec 2026 10:00:00 GMT</pubDate></item>
        <item><title>Old</title><link>https://pib.gov.in/old</link><pubDate>Wed, 23 Dec 2026 10:00:00 GMT</pubDate></item>
        <item><title>Mid</title><link>https://pib.gov.in/mid</link><pubDate>Thu, 24 Dec 2026 10:00:00 GMT</pubDate></item>
      </channel></rss>`;
    const entries = parseRssOldestFirst(xml);
    assert.deepEqual(entries.map((e) => e.url), [
      'https://pib.gov.in/old',
      'https://pib.gov.in/mid',
      'https://pib.gov.in/new',
    ]);
  });

  it('11. daily workflow runs 3x/day and runs node --test BEFORE building/publishing', async () => {
    const yml = await readFile(new URL('../.github/workflows/daily.yml', import.meta.url), 'utf8');
    assert.match(yml, /cron:\s*'30 1,7,13 \* \* \*'/);
    const testIdx = yml.indexOf('node --test test/pipeline.test.mjs');
    const buildIdx = yml.indexOf('node scripts/build-pack.mjs');
    assert.ok(testIdx > 0 && buildIdx > testIdx, 'tests must run before build-pack.mjs');
  });
});
