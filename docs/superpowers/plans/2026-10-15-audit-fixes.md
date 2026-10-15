# Audit Fixes Implementation Plan (2026-10-15)

> **For agentic workers:** Executed natively in-session (superpowers:executing-plans). Steps use checkbox syntax.

**Goal:** Make the shipped features actually work (RAG, offline-ish local chat, cloud routing on current models), close the cost/security holes in `chat-cloud`, and clean the repo.

**Architecture:** Retrieval moves server-side into `chat-cloud` (client sends `use_library`, never `rag_context`). System prompt and model tier are server-owned. Usage accounting becomes two atomic SQL functions. Client gets abort/stop, history windowing, non-persisted error state, best-effort persistence so the local route survives no-network.

**Tech Stack:** Expo SDK 54 / RN 0.81 / expo-router, Supabase (Postgres + pgvector + Edge Functions on Deno 2), Anthropic Messages API (streaming), Gemini generateContent + embeddings, llama.rn.

**Spec:** Audit in chat 2026-10-14 (this plan is the spec).

## Global Constraints
- Claude models: `claude-haiku-5-5` (chat, effort low), `claude-sonnet-5-5` (hard, effort medium). No `temperature`/`top_p`. Replay `thinking` blocks unchanged in tool rounds.
- Gemini: `gemini-2.5-flash` thinkingBudget 0; `gemini-2.5-pro` thinkingBudget 1024 (cannot disable). API key in `x-goog-api-key` header, never query string.
- Embeddings: `gemini-embedding-001`, `outputDimensionality: 768` (keeps `vector(768)` + HNSW index). Existing chunks must be re-indexed.
- Client never controls system prompt, model tier via unbounded input, or RAG context.
- No new runtime deps on the mobile side.

## Review Focus
1. Offline + local model present: send must stream a local answer even though Postgres inserts fail. (chat.ts test: persistence failure non-fatal.)
2. Thinking block with empty text must be echoed back in the tool round. (anthropic_test: replay.)
3. `reserve_cloud_call` under concurrent requests never exceeds cap. (SQL is single-statement upsert with predicate.)
4. Re-ingest of an existing doc must not duplicate chunks. (ingest deletes first.)
5. Long conversations must not overflow local n_ctx. (windowHistory test.)

---

### Task 1: SQL — usage RPCs, match_chunks with filename, embedding reset
- Create `supabase/migrations/20261015120000_usage_rpc_match_v2_reindex.sql`
- Update `src/db/types.ts` Functions block.

### Task 2: Edge shared — embed (gemini-embedding-001, batch), gemini thinking/header, tavily bearer, registry timer type, deno.json
- Modify `_shared/embed.ts`, `_shared/gemini.ts`, `_shared/tools/tavily.ts`, `_shared/tools/registry.ts`; create `supabase/functions/deno.json`; tests.

### Task 3: Edge anthropic — Haiku/Sonnet 5.5, thinking replay, effort, max_tokens, refusal/max_tokens stop
- Modify `_shared/anthropic.ts`, `anthropic_test.ts`.

### Task 4: chat-cloud — validation, server prompt, server retrieval, atomic usage
- Modify `chat-cloud/index.ts`; `ingest-doc/index.ts` (idempotent, batch embed).

### Task 5: Client llm — types, cloud (use_library), chat (session, windowing, abort, best-effort persistence, consent cache, error state), local (GPU, stop, status, resumable download)
- Modify `src/llm/*`, `src/store/messages.ts`; tests for `windowHistory`.

### Task 6: Screens — stop button, status/error lines, settings error handling, library upload via uploadAsync + re-index, ToolChip library label, email-confirm deep link
- Modify `app/chat/[id].tsx`, `src/components/Composer.tsx`, `src/components/ToolChip.tsx`, `app/(tabs)/settings.tsx`, `app/(tabs)/library.tsx`, `app/(auth)/sign-up.tsx`, `app/_layout.tsx`, `components/ui/icon-symbol*.tsx`.

### Task 7: Cleanup + CI + docs
- Remove unused deps and template files; add `.github/workflows/ci.yml`; update README/SETUP.

### Out of scope (deferred)
- Full local-first message store with sync (op-sqlite). Local route now works offline for the session; history syncs only when online at send time.
- Chunk page metadata / semantic chunking.
- DESIGN.md rewrite, branch merges (`infra/keepalive`, `release/v1.1.0`).
