import type { ToolRegistry } from './tools/registry.ts';
import type { EmitFn, ProviderResult } from './anthropic.ts';

export type { EmitFn, ProviderResult };

const BASE = 'https://generativelanguage.googleapis.com/v1beta';

/**
 * 2.5 Flash burns its whole output budget on hidden "thinking" unless told
 * not to (returns empty completions for trivial prompts), so Flash gets 0.
 * 2.5 Pro cannot disable thinking at all — its minimum budget is 128 and
 * sending 0 is a 400 — so Pro gets a small fixed budget.
 */
export function thinkingBudgetFor(model: string): number {
  return /pro/i.test(model) ? 1024 : 0;
}

export function maxOutputTokensFor(model: string): number {
  return /pro/i.test(model) ? 8192 : 2048;
}

type GeminiContent = { role: string; parts: unknown[] };
type FunctionCall = { name: string; args: Record<string, unknown> };

export async function runGemini(opts: {
  apiKey: string;
  model: string;
  system: string | undefined;
  messages: GeminiContent[];
  registry: ToolRegistry;
  emit: EmitFn;
  fetchFn?: typeof fetch;
  deadlineMs?: number;
  maxRounds?: number;
}): Promise<ProviderResult> {
  const fetchFn = opts.fetchFn ?? fetch;
  const deadline = opts.deadlineMs ?? Date.now() + 100_000;
  const maxRounds = opts.maxRounds ?? 3;
  const tools = opts.registry.size > 0
    ? [{
        functionDeclarations: opts.registry.listDefinitions().map((d) => ({
          name: d.name, description: d.description, parameters: d.input_schema,
        })),
      }]
    : undefined;

  const contents = [...opts.messages];
  let tokensIn = 0;
  let tokensOut = 0;
  let round = 0;

  while (true) {
    const toolsAllowed = !!tools && round < maxRounds && Date.now() < deadline;
    // Once a tool round has happened, prior contents contain functionCall/
    // functionResponse parts. Gemini requires `tools` to stay defined on a
    // forced-final round too — so keep `tools` and disable further calls via
    // toolConfig mode NONE instead of omitting the field.
    const forceFinal = !toolsAllowed && round > 0 && !!tools;
    // Key goes in a header, never the query string (proxies/logs would see it).
    const url = `${BASE}/models/${opts.model}:streamGenerateContent?alt=sse`;
    const res = await fetchFn(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': opts.apiKey },
      body: JSON.stringify({
        contents,
        systemInstruction: opts.system ? { parts: [{ text: opts.system }] } : undefined,
        generationConfig: {
          maxOutputTokens: maxOutputTokensFor(opts.model),
          thinkingConfig: { thinkingBudget: thinkingBudgetFor(opts.model) },
        },
        ...(toolsAllowed
          ? { tools }
          : forceFinal
          ? { tools, toolConfig: { functionCallingConfig: { mode: 'NONE' } } }
          : {}),
      }),
    });
    if (!res.ok || !res.body) {
      const t = await res.text().catch(() => '');
      throw new Error(`gemini ${res.status}: ${t}`);
    }

    // parse one streamed response
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let buf = '';
    const functionCalls: FunctionCall[] = [];
    let roundTokensIn = 0;
    let roundTokensOut = 0;

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      // Gemini's SSE stream frames events with CRLF (\r\n\r\n). Normalize the
      // retained buffer on every read so a \r ending one chunk and its \n
      // arriving in the next still collapse into a single \n\n split below.
      buf = (buf + dec.decode(value, { stream: true })).replace(/\r\n/g, '\n');
      let nl: number;
      while ((nl = buf.indexOf('\n\n')) !== -1) {
        const ev = buf.slice(0, nl);
        buf = buf.slice(nl + 2);
        for (const line of ev.split('\n')) {
          if (!line.startsWith('data:')) continue;
          const payload = line.slice(5).trim();
          if (!payload) continue;
          try {
            const p = JSON.parse(payload);
            const parts = p?.candidates?.[0]?.content?.parts ?? [];
            for (const part of parts) {
              if (part?.text) {
                opts.emit({ type: 'token', text: part.text });
              } else if (part?.functionCall) {
                functionCalls.push(part.functionCall as FunctionCall);
              }
            }
            if (p?.usageMetadata) {
              roundTokensIn = p.usageMetadata.promptTokenCount ?? roundTokensIn;
              roundTokensOut = p.usageMetadata.candidatesTokenCount ?? roundTokensOut;
            }
          } catch { /* ignore malformed line */ }
        }
      }
    }

    tokensIn += roundTokensIn;
    tokensOut += roundTokensOut;

    if (functionCalls.length === 0) {
      return { tokensIn, tokensOut, model: opts.model };
    }

    // execute tools, append model turn + function responses, next round
    round += 1;
    const results: { success: boolean; content: string }[] = [];

    for (let i = 0; i < functionCalls.length; i++) {
      const fc = functionCalls[i];
      const id = `g_${round}_${i}`;
      opts.emit({ type: 'tool_call', id, name: fc.name, query: String(fc.args?.query ?? '') });

      const result = await opts.registry.execute(fc.name, fc.args ?? {});
      results.push(result);
      // deno-lint-ignore no-explicit-any
      const searchResults = ((result.metadata?.results as any[]) ?? []).map((r) => ({
        title: r.title, url: r.url,
      }));
      const domains = searchResults.map((r) => {
        try { return new URL(r.url).hostname; } catch { return ''; }
      }).filter(Boolean);
      opts.emit({
        type: 'tool_result', id, count: searchResults.length, domains, results: searchResults,
        ...(result.success ? {} : { error: result.content }),
      });
    }

    contents.push({ role: 'model', parts: functionCalls.map((fc) => ({ functionCall: fc })) });
    contents.push({
      role: 'user',
      parts: results.map((r, i) => ({
        functionResponse: {
          name: functionCalls[i].name,
          response: {
            content: r.success
              ? r.content
              : `Search failed: ${r.content}. Answer from your own knowledge and mention the search failed.`,
          },
        },
      })),
    });
  }
}
