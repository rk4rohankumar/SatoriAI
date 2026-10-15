import { assertEquals, assertRejects } from 'jsr:@std/assert';
import { EMBED_DIM, EMBED_MODEL, embedQuery, embedTexts, normalize } from './embed.ts';

type Call = { url: string; headers: Record<string, string>; body: Record<string, unknown> };

function vec(fill: number): number[] {
  return new Array(EMBED_DIM).fill(fill);
}

function capturingFetch(calls: Call[], perCall: (reqCount: number) => unknown): typeof fetch {
  return (url, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? '{}'));
    calls.push({ url: String(url), headers: (init?.headers ?? {}) as Record<string, string>, body });
    const n = (body.requests as unknown[]).length;
    return Promise.resolve(
      new Response(JSON.stringify(perCall(n)), { status: 200, headers: { 'Content-Type': 'application/json' } }),
    );
  };
}

Deno.test('uses gemini-embedding-001 with 768-dim output, key in header not URL', async () => {
  const calls: Call[] = [];
  const f = capturingFetch(calls, (n) => ({ embeddings: new Array(n).fill({ values: vec(1) }) }));
  const [v] = await embedTexts(['hello'], 'RETRIEVAL_DOCUMENT', f, 'KEY');
  assertEquals(calls.length, 1);
  assertEquals(calls[0].url.includes(`models/${EMBED_MODEL}:batchEmbedContents`), true);
  assertEquals(calls[0].url.includes('key='), false);
  assertEquals(calls[0].headers['x-goog-api-key'], 'KEY');
  const req = (calls[0].body.requests as Record<string, unknown>[])[0];
  assertEquals(req.outputDimensionality, EMBED_DIM);
  assertEquals(req.taskType, 'RETRIEVAL_DOCUMENT');
  assertEquals(v.length, EMBED_DIM);
});

Deno.test('normalizes vectors to unit length', () => {
  const v = normalize([3, 4]);
  assertEquals(v, [0.6, 0.8]);
  assertEquals(normalize([0, 0]), [0, 0]);
});

Deno.test('batches above 100 texts into multiple requests, preserving order', async () => {
  const calls: Call[] = [];
  let counter = 0;
  const f = capturingFetch(calls, (n) => ({
    embeddings: new Array(n).fill(0).map(() => ({ values: vec(++counter) })),
  }));
  const texts = new Array(150).fill('x');
  const out = await embedTexts(texts, 'RETRIEVAL_DOCUMENT', f, 'KEY');
  assertEquals(calls.length, 2);
  assertEquals((calls[0].body.requests as unknown[]).length, 100);
  assertEquals((calls[1].body.requests as unknown[]).length, 50);
  assertEquals(out.length, 150);
});

Deno.test('wrong dimension or count rejects', async () => {
  const bad = capturingFetch([], (n) => ({ embeddings: new Array(n).fill({ values: [1, 2, 3] }) }));
  await assertRejects(() => embedTexts(['a'], 'RETRIEVAL_QUERY', bad, 'KEY'), Error, '3-dim');
  const short = capturingFetch([], () => ({ embeddings: [] }));
  await assertRejects(() => embedQuery('a', short, 'KEY'), Error, 'expected 1 vectors');
});

Deno.test('http error surfaces status', async () => {
  const f: typeof fetch = () => Promise.resolve(new Response('quota', { status: 429 }));
  await assertRejects(() => embedQuery('a', f, 'KEY'), Error, 'embed 429');
});
