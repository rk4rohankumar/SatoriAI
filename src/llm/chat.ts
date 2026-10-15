import { supabase } from '@/src/db/supabase';
import { useMessages } from '@/src/store/messages';
import type { Message } from '@/src/store/messages';
import { cloudProvider } from './cloud';
import { loadConsent } from './consent';
import { windowHistory } from './history';
import { uuidv4 } from './ids';
import { LOCAL_N_CTX, isModelDownloaded, localProvider } from './local';
import { decideRoute } from './router';
import type { ChatMessage, ChatRequest, LLMRoute, StreamEvent, ToolEventRecord } from './types';

/** Local-only. The cloud system prompt lives in the chat-cloud Edge Function. */
const LOCAL_SYSTEM_PROMPT =
  'You are SatoriAI, a concise assistant. Answer directly. Use markdown sparingly.';

// ~3.5 chars/token for English; leave room for the reply + template overhead.
const LOCAL_MAX_CHARS = Math.floor((LOCAL_N_CTX - 1024) * 3.5);
// Server rejects conversations above 120k chars; stay comfortably under.
const CLOUD_MAX_CHARS = 100_000;

export type SendOptions = {
  preferredRoute?: LLMRoute;
  cloudProvider?: 'anthropic' | 'gemini';
  /** Let the server retrieve from the user's library (default on). */
  useLibrary?: boolean;
  signal?: AbortSignal;
};

type NewMessage = Omit<Message, 'id' | 'created_at'>;

/**
 * Insert a message row. When the network is down (offline local chat) the
 * insert fails; the row is still returned with a client-generated id so the
 * conversation keeps working for this session. It is simply not synced.
 */
async function persistMessage(row: NewMessage): Promise<Message> {
  try {
    const { data, error } = await supabase.from('messages').insert(row).select().single();
    if (!error && data) return data as Message;
  } catch {
    /* fall through */
  }
  return { ...row, id: uuidv4(), created_at: new Date().toISOString() } as Message;
}

/**
 * Orchestrates a single user → assistant turn.
 *
 *  1. Persist user message (best-effort)
 *  2. Resolve route (cloud when consented, else local; runtime fallbacks)
 *  3. Stream tokens into messages store (transient `streaming` state)
 *  4. On done, persist assistant message with route/model/tokens
 *     (errors are shown inline and never written as assistant turns)
 */
export async function sendMessage(
  conversationId: string,
  text: string,
  opts: SendOptions = {},
) {
  const ms = useMessages.getState();
  ms.setError(conversationId, null);
  const userId = await requireUserId();

  const userMsg = await persistMessage({
    conversation_id: conversationId,
    user_id: userId,
    role: 'user',
    content: text,
    route: null,
    model: null,
    tokens_in: null,
    tokens_out: null,
    tool_events: null,
  });
  ms.appendLocal(userMsg);

  await generateReply(conversationId, userId, opts);
}

/**
 * Re-run generation for the last user turn already in the store (after a
 * failure or a stop). Does not insert a new user row.
 */
export async function regenerate(conversationId: string, opts: SendOptions = {}) {
  const ms = useMessages.getState();
  const last = (ms.byConv[conversationId] ?? []).at(-1);
  if (!last || last.role !== 'user') return;
  ms.setError(conversationId, null);
  const userId = await requireUserId();
  await generateReply(conversationId, userId, opts);
}

async function requireUserId(): Promise<string> {
  // getSession() is local (no network round-trip), unlike getUser().
  const { data: sessionData } = await supabase.auth.getSession();
  const user = sessionData.session?.user;
  if (!user) throw new Error('Not signed in');
  return user.id;
}

async function generateReply(conversationId: string, userId: string, opts: SendOptions) {
  const ms = useMessages.getState();

  // history: read the live store (caller may have just appended)
  const stored = useMessages.getState().byConv[conversationId] ?? [];
  const history = stored.map<ChatMessage>((m) => ({ role: m.role, content: m.content }));
  const lastUser = history.at(-1);
  if (!lastUser || lastUser.role !== 'user') throw new Error('Nothing to answer');
  const text = lastUser.content;

  // consent + model status → route
  const [cloudConsent, modelReady] = await Promise.all([loadConsent(userId), isModelDownloaded()]);

  const baseReq: Omit<ChatRequest, 'messages'> = {
    conversationId,
    preferredRoute: opts.preferredRoute,
    cloudProvider: opts.cloudProvider,
    useLibrary: opts.useLibrary ?? true,
    signal: opts.signal,
  };
  const requestFor = (route: LLMRoute): ChatRequest =>
    route === 'cloud'
      ? { ...baseReq, messages: windowHistory(history, CLOUD_MAX_CHARS) }
      : {
          ...baseReq,
          messages: [
            { role: 'system', content: LOCAL_SYSTEM_PROMPT },
            ...windowHistory(history, LOCAL_MAX_CHARS),
          ],
        };

  let route: LLMRoute = decideRoute({ ...baseReq, messages: history }, { cloudConsent });
  if (route === 'local' && !modelReady) {
    route = cloudConsent ? 'cloud' : 'local'; // will surface user-friendly error if not consented
  }

  let acc = '';
  let model: string | undefined;
  let tokensIn: number | undefined;
  let tokensOut: number | undefined;
  let lastError: string | null = null;
  const toolEvents: ToolEventRecord[] = [];

  const onEvent = (e: StreamEvent) => {
    if (e.type === 'token') {
      acc += e.text;
      ms.setStreaming(conversationId, acc);
    } else if (e.type === 'done') {
      model = e.model;
      tokensIn = e.tokensIn;
      tokensOut = e.tokensOut;
    } else if (e.type === 'error') {
      lastError = e.message;
    } else if (e.type === 'status') {
      ms.setStatus(conversationId, e.text);
    } else if (e.type === 'tool_call') {
      const rec: ToolEventRecord = { id: e.id, name: e.name, query: e.query, status: 'running' };
      toolEvents.push(rec);
      ms.setStreamingTool(conversationId, rec);
    } else if (e.type === 'tool_result') {
      const rec = toolEvents.find((t) => t.id === e.id);
      if (rec) {
        rec.status = e.error ? 'error' : 'done';
        rec.count = e.count;
        rec.domains = e.domains;
        rec.results = e.results;
        rec.error = e.error;
        ms.setStreamingTool(conversationId, { ...rec });
      }
    }
  };

  const resetForRetry = () => {
    lastError = null;
    acc = '';
    toolEvents.length = 0;
    ms.setStreamingTool(conversationId, null);
    ms.setStreaming(conversationId, '');
  };
  const aborted = () => !!opts.signal?.aborted;

  await (route === 'cloud' ? cloudProvider : localProvider).chat(requestFor(route), onEvent);

  // If local failed and cloud is allowed, retry once on cloud
  if (lastError && !aborted() && route === 'local' && cloudConsent) {
    resetForRetry();
    route = 'cloud';
    await cloudProvider.chat(requestFor(route), onEvent);
  }

  // If cloud failed (offline, provider error) and the local model is ready,
  // retry once on-device so the app degrades instead of erroring.
  if (lastError && !aborted() && route === 'cloud' && modelReady) {
    resetForRetry();
    route = 'local';
    await localProvider.chat(requestFor(route), onEvent);
  }

  ms.clearStreaming(conversationId);

  // any tool call still "running" at this point never got a result (stream cut short)
  for (const rec of toolEvents) {
    if (rec.status === 'running') rec.status = 'interrupted';
  }

  if (!acc) {
    if (lastError) {
      ms.setError(conversationId, friendlyError(lastError, { route, modelReady, cloudConsent }));
    } else if (!aborted()) {
      ms.setError(conversationId, 'No response. Try again.');
    }
    return;
  }

  // persist assistant message (best-effort; partial text is kept on stop)
  const asstMsg = await persistMessage({
    conversation_id: conversationId,
    user_id: userId,
    role: 'assistant',
    content: acc,
    route,
    model: model ?? null,
    tokens_in: tokensIn ?? null,
    tokens_out: tokensOut ?? null,
    tool_events: toolEvents.length ? toolEvents : null,
  });
  ms.appendLocal(asstMsg);

  // bump conversation updated_at + autotitle if first turn (best-effort)
  try {
    const existing = useMessages.getState().byConv[conversationId] ?? [];
    if (existing.filter((m) => m.role === 'user').length <= 1) {
      await supabase.from('conversations').update({ title: text.slice(0, 50) }).eq('id', conversationId);
    } else {
      await supabase
        .from('conversations')
        .update({ updated_at: new Date().toISOString() })
        .eq('id', conversationId);
    }
  } catch {
    /* offline */
  }
}

function friendlyError(
  msg: string,
  ctx: { route: LLMRoute; modelReady: boolean; cloudConsent: boolean },
): string {
  if (!ctx.modelReady && !ctx.cloudConsent) {
    return "I can't answer yet. Open Settings → download the local model, or turn on cloud answers.";
  }
  if (!ctx.modelReady && ctx.cloudConsent) {
    return `Cloud failed: ${msg}`;
  }
  if (ctx.route === 'cloud') {
    return `Cloud error: ${msg}`;
  }
  return `Local error: ${msg}`;
}
