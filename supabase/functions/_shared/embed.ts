/**
 * Gemini embeddings → 768-dim vectors (matches `chunks.embedding vector(768)`).
 *
 * text-embedding-004 was retired on 2026-01-14. gemini-embedding-001 defaults
 * to 3072 dims; we request 768 via outputDimensionality (Matryoshka
 * truncation) and L2-normalize, as Google recommends for sub-3072 sizes.
 */
export const EMBED_MODEL = 'gemini-embedding-001';
export const EMBED_DIM = 768;
const BASE = 'https://generativelanguage.googleapis.com/v1beta';
const BATCH_LIMIT = 100; // batchEmbedContents max requests per call

export type EmbedTaskType = 'RETRIEVAL_DOCUMENT' | 'RETRIEVAL_QUERY';

function apiKey(): string {
  const k = Deno.env.get('GOOGLE_API_KEY');
  if (!k) throw new Error('GOOGLE_API_KEY not set');
  return k;
}

export function normalize(v: number[]): number[] {
  let sum = 0;
  for (const x of v) sum += x * x;
  const norm = Math.sqrt(sum);
  return norm > 0 ? v.map((x) => x / norm) : v;
}

export async function embedTexts(
  texts: string[],
  taskType: EmbedTaskType,
  fetchFn: typeof fetch = fetch,
  key: string = apiKey(),
): Promise<number[][]> {
  if (texts.length === 0) return [];
  const out: number[][] = [];
  for (let i = 0; i < texts.length; i += BATCH_LIMIT) {
    const batch = texts.slice(i, i + BATCH_LIMIT);
    const res = await fetchFn(`${BASE}/models/${EMBED_MODEL}:batchEmbedContents`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': key },
      body: JSON.stringify({
        requests: batch.map((text) => ({
          model: `models/${EMBED_MODEL}`,
          content: { parts: [{ text }] },
          taskType,
          outputDimensionality: EMBED_DIM,
        })),
      }),
    });
    if (!res.ok) {
      const t = await res.text().catch(() => '');
      throw new Error(`embed ${res.status}: ${t}`);
    }
    const j = await res.json();
    const vectors: number[][] = (j.embeddings ?? []).map((e: { values: number[] }) => e.values);
    if (vectors.length !== batch.length) {
      throw new Error(`embed: expected ${batch.length} vectors, got ${vectors.length}`);
    }
    for (const v of vectors) {
      if (!Array.isArray(v) || v.length !== EMBED_DIM) {
        throw new Error(`embed: got ${v?.length ?? 0}-dim vector, expected ${EMBED_DIM}`);
      }
      out.push(normalize(v));
    }
  }
  return out;
}

export async function embedText(text: string, fetchFn?: typeof fetch, key?: string): Promise<number[]> {
  const [v] = await embedTexts([text], 'RETRIEVAL_DOCUMENT', fetchFn, key);
  return v;
}

export async function embedQuery(text: string, fetchFn?: typeof fetch, key?: string): Promise<number[]> {
  const [v] = await embedTexts([text], 'RETRIEVAL_QUERY', fetchFn, key);
  return v;
}
