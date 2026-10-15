// deno-lint-ignore-file no-explicit-any
import { authenticate } from '../_shared/auth.ts';
import { corsHeaders } from '../_shared/cors.ts';
import { chunkText } from '../_shared/chunk.ts';
import { embedTexts } from '../_shared/embed.ts';
// PDF text extraction
import { extractText, getDocumentProxy } from 'https://esm.sh/unpdf@0.12.1';

type Body = { document_id: string };

// ~2000 chars/chunk → 1500 chunks ≈ 3 MB of text. Beyond that the embed +
// insert loop risks the edge-function wall clock.
const MAX_CHUNKS = 1500;
const INSERT_BATCH = 50;

function json(status: number, obj: unknown): Response {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { ...corsHeaders, 'Content-Type': 'application/json' },
  });
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders });

  let caller: Awaited<ReturnType<typeof authenticate>>;
  try {
    caller = await authenticate(req);
  } catch (e) {
    return json(401, { error: String(e) });
  }

  const { document_id } = (await req.json()) as Body;
  if (typeof document_id !== 'string' || !document_id) return json(400, { error: 'document_id required' });
  const { adminClient, userId } = caller;

  // 1) load doc row (ownership enforced here; RLS is bypassed by service role)
  const { data: doc, error } = await adminClient
    .from('documents')
    .select('*')
    .eq('id', document_id)
    .eq('user_id', userId)
    .single();
  if (error || !doc) return json(404, { error: 'doc not found' });

  await adminClient.from('documents').update({ status: 'processing', error: null }).eq('id', doc.id);

  try {
    // 2) download from storage
    const { data: blob, error: dlErr } = await adminClient.storage
      .from('documents')
      .download(doc.storage_path);
    if (dlErr || !blob) throw new Error(dlErr?.message ?? 'download failed');

    // 3) extract text
    let fullText = '';
    if ((doc.mime ?? '').includes('pdf')) {
      const buf = new Uint8Array(await blob.arrayBuffer());
      const pdf = await getDocumentProxy(buf);
      const out = await extractText(pdf, { mergePages: true });
      fullText = typeof out.text === 'string' ? out.text : (out.text as string[]).join('\n');
    } else {
      fullText = await blob.text();
    }
    if (!fullText.trim()) throw new Error('no text extracted');

    // 4) chunk
    const chunks = chunkText(fullText);
    if (chunks.length > MAX_CHUNKS) {
      throw new Error(`document too large (${chunks.length} chunks, max ${MAX_CHUNKS})`);
    }

    // 5) re-index is idempotent: drop any previous chunks for this doc first
    const { error: delErr } = await adminClient.from('chunks').delete().eq('document_id', doc.id);
    if (delErr) throw new Error(`clearing old chunks failed: ${delErr.message}`);

    // 6) embed in batches, insert in batches
    const embeddings = await embedTexts(chunks, 'RETRIEVAL_DOCUMENT');
    for (let i = 0; i < chunks.length; i += INSERT_BATCH) {
      const rows = chunks.slice(i, i + INSERT_BATCH).map((content, j) => ({
        document_id: doc.id,
        user_id: userId,
        idx: i + j,
        content,
        embedding: embeddings[i + j],
      }));
      const { error: insErr } = await adminClient.from('chunks').insert(rows);
      if (insErr) throw new Error(`insert failed: ${insErr.message}`);
    }

    await adminClient.from('documents').update({ status: 'ready', error: null }).eq('id', doc.id);
    return json(200, { ok: true, chunks: chunks.length });
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    await adminClient.from('documents').update({ status: 'error', error: msg }).eq('id', doc.id);
    return json(500, { error: msg });
  }
});
