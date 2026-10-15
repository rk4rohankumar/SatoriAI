// deno-lint-ignore-file no-explicit-any
import { authenticate } from '../_shared/auth.ts';
import { corsHeaders } from '../_shared/cors.ts';
import { ToolRegistry } from '../_shared/tools/registry.ts';
import { createWebSearchTool } from '../_shared/tools/tavily.ts';
import { runAnthropic, type Effort } from '../_shared/anthropic.ts';
import { runGemini } from '../_shared/gemini.ts';
import { embedQuery } from '../_shared/embed.ts';
import {
  type Body,
  MODELS,
  RAG_MIN_SIMILARITY,
  RAG_TOP_K,
  buildSystem,
  formatRagContext,
  isHardRequest,
  parseBody,
  toAnthropicMessages,
  toGeminiContents,
} from './lib.ts';

const ANTHROPIC_KEY = Deno.env.get('ANTHROPIC_API_KEY');
const GOOGLE_KEY = Deno.env.get('GOOGLE_API_KEY');
const TAVILY_KEY = Deno.env.get('TAVILY_API_KEY');
const SOFT_DAILY_CAP = parseInt(Deno.env.get('SOFT_DAILY_CAP') ?? '100', 10);

const registry = new ToolRegistry();
if (TAVILY_KEY) registry.register(createWebSearchTool(TAVILY_KEY));

function sseEncode(obj: unknown): Uint8Array {
  return new TextEncoder().encode(`data: ${JSON.stringify(obj)}\n\n`);
}

function jsonResponse(status: number, obj: unknown): Response {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { ...corsHeaders, 'Content-Type': 'application/json' },
  });
}

// ─────────────────────────────── retrieval ─────────────────────────────────
/**
 * Server-side RAG: embed the latest user message, pull the caller's top
 * chunks via match_chunks. Emits tool_call/tool_result so the client can show
 * a "Searched library" chip. Failures degrade to "no context" rather than
 * failing the whole chat.
 */
async function retrieveContext(
  adminClient: any,
  userId: string,
  query: string,
  emit: (e: Record<string, unknown>) => void,
): Promise<string | null> {
  const { count } = await adminClient
    .from('documents')
    .select('id', { count: 'exact', head: true })
    .eq('user_id', userId)
    .eq('status', 'ready');
  if (!count) return null;

  const id = 'lib_1';
  emit({ type: 'tool_call', id, name: 'library_search', query });
  try {
    const embedding = await embedQuery(query);
    const { data, error } = await adminClient.rpc('match_chunks', {
      query_embedding: embedding,
      match_user_id: userId,
      match_count: RAG_TOP_K,
      filter_document_ids: null,
    });
    if (error) throw new Error(error.message);
    const rows = ((data ?? []) as any[]).filter((r) => (r.similarity ?? 0) >= RAG_MIN_SIMILARITY);
    const files = [...new Set(rows.map((r) => String(r.filename)))];
    emit({
      type: 'tool_result', id, count: rows.length, domains: files,
      results: rows.map((r) => ({ title: String(r.filename), url: `library://${r.document_id}#${r.idx}` })),
    });
    return rows.length ? formatRagContext(rows) : null;
  } catch (e) {
    emit({
      type: 'tool_result', id, count: 0, domains: [], results: [],
      error: e instanceof Error ? e.message : String(e),
    });
    return null;
  }
}

// ─────────────────────────────── handler ───────────────────────────────────
Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders });

  let caller: Awaited<ReturnType<typeof authenticate>>;
  try {
    caller = await authenticate(req);
  } catch (e) {
    return jsonResponse(401, { error: String(e) });
  }

  let body: Body;
  try {
    body = parseBody(await req.json());
  } catch (e) {
    return jsonResponse(400, { error: e instanceof Error ? e.message : String(e) });
  }

  if (body.provider === 'anthropic' && !ANTHROPIC_KEY) return jsonResponse(503, { error: 'ANTHROPIC_API_KEY not set' });
  if (body.provider === 'gemini' && !GOOGLE_KEY) return jsonResponse(503, { error: 'GOOGLE_API_KEY not set' });

  // ── daily cap: one atomic increment-if-under-cap ─────────────────────────
  const { data: allowed, error: capErr } = await caller.adminClient.rpc('reserve_cloud_call', {
    p_user: caller.userId,
    p_cap: SOFT_DAILY_CAP,
  });
  if (capErr) return jsonResponse(500, { error: `usage check failed: ${capErr.message}` });
  if (allowed === false) return jsonResponse(429, { error: `daily cloud cap reached (${SOFT_DAILY_CAP})` });

  const stream = new ReadableStream({
    async start(controller) {
      let tokensIn = 0;
      let tokensOut = 0;
      let model = '';
      const emit = (event: Record<string, unknown>) => controller.enqueue(sseEncode(event));
      const deadlineMs = Date.now() + 100_000;

      try {
        const lastUser = body.messages[body.messages.length - 1].content;
        const ragContext = body.use_library
          ? await retrieveContext(caller.adminClient, caller.userId, lastUser, emit)
          : null;
        const hard = isHardRequest(body.messages, ragContext);
        const system = buildSystem(ragContext, registry.size > 0);
        const effort: Effort = hard ? 'medium' : 'low';

        if (body.provider === 'anthropic') {
          ({ tokensIn, tokensOut, model } = await runAnthropic({
            apiKey: ANTHROPIC_KEY!,
            model: hard ? MODELS.anthropic.hard : MODELS.anthropic.easy,
            system,
            messages: toAnthropicMessages(body.messages),
            registry,
            emit,
            deadlineMs,
            effort,
          }));
        } else {
          ({ tokensIn, tokensOut, model } = await runGemini({
            apiKey: GOOGLE_KEY!,
            model: hard ? MODELS.gemini.hard : MODELS.gemini.easy,
            system,
            messages: toGeminiContents(body.messages),
            registry,
            emit,
            deadlineMs,
          }));
        }

        emit({ type: 'done', tokensIn, tokensOut, model });

        // bookkeeping (best-effort; the call itself was already reserved)
        await caller.adminClient
          .rpc('record_cloud_usage', { p_user: caller.userId, p_tokens_in: tokensIn, p_tokens_out: tokensOut })
          .then(() => {}, () => {});
      } catch (e) {
        emit({ type: 'error', message: e instanceof Error ? e.message : String(e) });
      } finally {
        controller.close();
      }
    },
  });

  return new Response(stream, {
    headers: {
      ...corsHeaders,
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
    },
  });
});
