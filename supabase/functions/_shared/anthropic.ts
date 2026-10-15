import type { ToolRegistry } from './tools/registry.ts';

export type EmitFn = (event: Record<string, unknown>) => void;
export type ProviderResult = { tokensIn: number; tokensOut: number; model: string };
export type Effort = 'low' | 'medium' | 'high';

/**
 * Content blocks of one streamed assistant turn, keyed by stream index so
 * they can be replayed in order. Thinking blocks (even with empty text —
 * `display` defaults to omitted on 5.x models) MUST be echoed back unchanged
 * in the tool round, or the next request is rejected.
 */
type Block =
  | { type: 'thinking'; thinking: string; signature: string }
  | { type: 'redacted_thinking'; data: string }
  | { type: 'text'; text: string }
  | { type: 'tool_use'; id: string; name: string; inputJson: string };

export async function runAnthropic(opts: {
  apiKey: string;
  model: string;
  system: string | undefined;
  messages: { role: string; content: unknown }[];
  registry: ToolRegistry;
  emit: EmitFn;
  fetchFn?: typeof fetch;
  deadlineMs?: number;
  maxRounds?: number;
  effort?: Effort;
  maxTokens?: number;
}): Promise<ProviderResult> {
  const fetchFn = opts.fetchFn ?? fetch;
  const deadline = opts.deadlineMs ?? Date.now() + 100_000;
  const maxRounds = opts.maxRounds ?? 3;
  const tools = opts.registry.size > 0
    ? opts.registry.listDefinitions().map((d) => ({
        name: d.name, description: d.description, input_schema: d.input_schema,
      }))
    : undefined;

  const messages = [...opts.messages];
  let tokensIn = 0;
  let tokensOut = 0;
  let round = 0;

  while (true) {
    const toolsAllowed = !!tools && round < maxRounds && Date.now() < deadline;
    // Once a tool round has happened, prior messages contain tool_use/tool_result
    // blocks. Anthropic requires `tools` to be defined whenever those blocks are
    // present, even on a forced-final (no-more-tools) round — so keep `tools` and
    // explicitly disable further calls via tool_choice: none instead of omitting it.
    const forceFinal = !toolsAllowed && round > 0 && !!tools;
    const res = await fetchFn('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'x-api-key': opts.apiKey,
        'anthropic-version': '2023-06-01',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model: opts.model,
        system: opts.system || undefined,
        messages,
        // Thinking (adaptive, on by default on 5.x) counts toward max_tokens.
        max_tokens: opts.maxTokens ?? 8192,
        stream: true,
        ...(opts.effort ? { output_config: { effort: opts.effort } } : {}),
        ...(toolsAllowed
          ? { tools }
          : forceFinal
          ? { tools, tool_choice: { type: 'none' } }
          : {}),
      }),
    });
    if (!res.ok || !res.body) {
      const t = await res.text().catch(() => '');
      throw new Error(`anthropic ${res.status}: ${t}`);
    }

    // parse one streamed response
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let buf = '';
    let stopReason = '';
    let refusalReason = '';
    const blocks = new Map<number, Block>();
    const blockAt = (idx: number, make: () => Block): Block => {
      let b = blocks.get(idx);
      if (!b) { b = make(); blocks.set(idx, b); }
      return b;
    };

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      // Anthropic emits LF-only SSE framing today, but normalize CRLF here too
      // for symmetry with the Gemini loop and as free insurance against any
      // intermediary that re-frames the stream with \r\n.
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
            const idx: number = typeof p.index === 'number' ? p.index : 0;
            if (p.type === 'message_start' && p.message?.usage) {
              tokensIn += p.message.usage.input_tokens ?? 0;
            } else if (p.type === 'content_block_start' && p.content_block) {
              const cb = p.content_block;
              if (cb.type === 'tool_use') {
                blocks.set(idx, { type: 'tool_use', id: cb.id, name: cb.name, inputJson: '' });
              } else if (cb.type === 'thinking') {
                blocks.set(idx, { type: 'thinking', thinking: cb.thinking ?? '', signature: cb.signature ?? '' });
              } else if (cb.type === 'redacted_thinking') {
                blocks.set(idx, { type: 'redacted_thinking', data: cb.data ?? '' });
              } else if (cb.type === 'text') {
                blocks.set(idx, { type: 'text', text: cb.text ?? '' });
              }
            } else if (p.type === 'content_block_delta' && p.delta) {
              const d = p.delta;
              if (d.type === 'text_delta' && d.text) {
                const b = blockAt(idx, () => ({ type: 'text', text: '' }));
                if (b.type === 'text') b.text += d.text;
                opts.emit({ type: 'token', text: d.text });
              } else if (d.type === 'input_json_delta') {
                const b = blocks.get(idx);
                if (b?.type === 'tool_use') b.inputJson += d.partial_json ?? '';
              } else if (d.type === 'thinking_delta') {
                const b = blockAt(idx, () => ({ type: 'thinking', thinking: '', signature: '' }));
                if (b.type === 'thinking') b.thinking += d.thinking ?? '';
              } else if (d.type === 'signature_delta') {
                const b = blockAt(idx, () => ({ type: 'thinking', thinking: '', signature: '' }));
                if (b.type === 'thinking') b.signature += d.signature ?? '';
              }
            } else if (p.type === 'message_delta') {
              stopReason = p.delta?.stop_reason ?? stopReason;
              if (p.delta?.stop_reason === 'refusal') {
                refusalReason = p.delta?.stop_details?.explanation ?? '';
              }
              if (p.usage) tokensOut += p.usage.output_tokens ?? 0;
            }
          } catch { /* ignore malformed line */ }
        }
      }
    }

    const ordered = [...blocks.entries()].sort((a, b) => a[0] - b[0]).map(([, b]) => b);
    const toolUses = ordered.filter((b): b is Extract<Block, { type: 'tool_use' }> => b.type === 'tool_use');

    if (stopReason === 'refusal') {
      opts.emit({
        type: 'error',
        message: refusalReason
          ? `Declined by safety filter: ${refusalReason}`
          : 'Declined by safety filter. Try rephrasing.',
      });
      return { tokensIn, tokensOut, model: opts.model };
    }
    if (stopReason === 'max_tokens') {
      opts.emit({ type: 'token', text: '\n\n_(Response cut off at length limit.)_' });
      return { tokensIn, tokensOut, model: opts.model };
    }
    if (stopReason !== 'tool_use' || toolUses.length === 0) {
      return { tokensIn, tokensOut, model: opts.model };
    }

    // execute tools, append assistant turn (thinking + text + tool_use, in
    // stream order) + tool results, next round
    round += 1;
    const assistantContent: unknown[] = [];
    const resultBlocks: unknown[] = [];

    for (const b of ordered) {
      if (b.type === 'thinking') {
        assistantContent.push({ type: 'thinking', thinking: b.thinking, signature: b.signature });
      } else if (b.type === 'redacted_thinking') {
        assistantContent.push({ type: 'redacted_thinking', data: b.data });
      } else if (b.type === 'text') {
        if (b.text) assistantContent.push({ type: 'text', text: b.text });
      }
    }

    for (const tu of toolUses) {
      let input: Record<string, unknown> = {};
      try { input = JSON.parse(tu.inputJson || '{}'); } catch { /* keep {} */ }
      assistantContent.push({ type: 'tool_use', id: tu.id, name: tu.name, input });
      opts.emit({ type: 'tool_call', id: tu.id, name: tu.name, query: String(input.query ?? '') });

      const result = await opts.registry.execute(tu.name, input);
      // deno-lint-ignore no-explicit-any
      const results = ((result.metadata?.results as any[]) ?? []).map((r) => ({
        title: r.title, url: r.url,
      }));
      const domains = results.map((r) => {
        try { return new URL(r.url).hostname; } catch { return ''; }
      }).filter(Boolean);
      opts.emit({
        type: 'tool_result', id: tu.id, count: results.length, domains, results,
        ...(result.success ? {} : { error: result.content }),
      });
      resultBlocks.push({
        type: 'tool_result', tool_use_id: tu.id,
        content: result.success ? result.content : `Search failed: ${result.content}. Answer from your own knowledge and mention the search failed.`,
        ...(result.success ? {} : { is_error: true }),
      });
    }

    messages.push({ role: 'assistant', content: assistantContent });
    messages.push({ role: 'user', content: resultBlocks });
  }
}
