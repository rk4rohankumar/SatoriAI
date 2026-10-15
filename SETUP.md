# SatoriAI — setup

Mobile RN/Expo app: hybrid local + cloud LLM, Supabase backend, RAG over uploaded PDFs.

## Stack
- **Mobile:** Expo SDK 54, RN 0.81, TypeScript, expo-router
- **Local LLM:** `llama.rn` + Gemma 3 4B (Q4_K_M GGUF, ~2.5 GB, downloaded post-install; offline fallback)
- **Backend:** Supabase (Postgres + pgvector, Auth, Storage, Realtime, Edge Functions)
- **Cloud LLM:** Claude Haiku 5.5 / Sonnet 5.5 + Gemini 2.5 Flash / Pro (tier chosen in `chat-cloud`)
- **Embeddings:** Gemini `gemini-embedding-001` truncated to 768 dims (`text-embedding-004` was retired 2026-01-14)
- **Vector:** pgvector HNSW (cosine)

## One-time setup

### 1) Supabase CLI auth + link
```bash
supabase login                       # interactive (browser)
supabase link --project-ref <your-project-ref>
```

### 2) Push schema to remote
```bash
supabase db push
```

### 3) Set Edge Function secrets
```bash
supabase secrets set ANTHROPIC_API_KEY=sk-ant-...
supabase secrets set GOOGLE_API_KEY=AIza...
supabase secrets set TAVILY_API_KEY=tvly-...   # optional; enables web search tool
# optional overrides:
supabase secrets set SOFT_DAILY_CAP=100            # cloud calls per user per day (default 100)
supabase secrets set DEFAULT_CLOUD_PROVIDER=gemini # when the client sends no provider (default anthropic)
```

> SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY / SUPABASE_ANON_KEY are auto-injected.

### 4) Deploy Edge Functions
```bash
supabase functions deploy chat-cloud
supabase functions deploy ingest-doc
supabase functions deploy retrieve
```

### 4b) Auth redirect for email confirmation
Dashboard → Authentication → URL Configuration → **Redirect URLs**: add `satoriai://callback`. The sign-up screen passes it as `emailRedirectTo`; `app/(auth)/callback.tsx` exchanges the tokens and the app lands on the chat list.

### 5) Local env (mobile)
Copy `.env.example` to `.env` and fill in your Supabase URL + publishable anon key:
```
EXPO_PUBLIC_SUPABASE_URL=https://<your-project-ref>.supabase.co
EXPO_PUBLIC_SUPABASE_ANON_KEY=sb_publishable_...
EXPO_PUBLIC_MODEL_URL=https://huggingface.co/.../gemma-3-4b-it-Q4_K_M.gguf
EXPO_PUBLIC_MODEL_FILENAME=gemma-3-4b-it-Q4_K_M.gguf
```

### 6) Build dev client (required — `llama.rn` is a native module, Expo Go won't work)
```bash
npm i -g eas-cli
eas login
eas build:configure
eas build --profile development --platform ios       # or android
```
Install the resulting build on a physical device, then run:
```bash
npm run start
```

### 7) (later) Optional: rehost the GGUF
HuggingFace is fine for dev. For production, mirror to Supabase Storage or Cloudflare R2 and update `EXPO_PUBLIC_MODEL_URL`.

## Daily dev loop
```bash
npm run start                   # metro
# scan QR with the dev-client app you installed
```

## Generate up-to-date DB types after migrations
```bash
supabase gen types typescript --linked > src/db/types.ts
```

## Project layout
```
app/                          # expo-router screens
  (auth)/                     # sign-in, sign-up
  (tabs)/                     # chats list, library, settings
  chat/[id].tsx               # chat detail w/ streaming
src/
  db/                         # supabase client + types
  llm/                        # local, cloud, router, chat orchestrator
  rag/                        # (future) client-side retrieve helpers
  store/                      # zustand stores
  components/                 # MessageBubble, Composer
supabase/
  migrations/                 # SQL schema
  functions/
    chat-cloud/               # Anthropic/Gemini SSE relay
    ingest-doc/               # PDF → chunks → embeddings
    retrieve/                 # query → top-k chunks
    _shared/                  # cors, auth, chunk, embed helpers
```

## Re-indexing documents
Migration `20261015120000` wipes old `text-embedding-004` vectors and flags every document `error: Re-index required`. In the Library tab, tap a document → **Re-index**. `ingest-doc` is idempotent (clears old chunks first).

## Routing logic (v2)
`src/llm/router.ts` decides local vs cloud, cloud-first:
- explicit user choice wins
- cloud consent given → cloud
- otherwise → local Gemma
- runtime fallbacks in `chat.ts`: cloud failure → local (if model downloaded), local failure → cloud (if consented)
- the server (`chat-cloud`) owns the system prompt, the Haiku/Sonnet (Flash/Pro) tier choice and retrieval; the client only sends user/assistant turns + `use_library`
- history is windowed client-side (`src/llm/history.ts`) so the local 4k context never overflows

## Security notes
- **Never** commit the **service role key** or postgres password. Only the publishable anon key goes in `.env`.
- Service role only used inside Edge Functions (auto-injected via Supabase platform secret).
- RLS policies enforce per-user data isolation.
- Storage `documents` bucket is private; per-user folder prefix.

## Known follow-ups
- Apple / Google OAuth (currently email-only)
- Voice (Whisper.rn STT + native TTS)
- Local-first message store (op-sqlite) with sync — today offline turns live only in memory
- Resumable / background model download
- Chunk page metadata so citations can point to a page
- Auto-router v2 (small classifier model)
- Streaming via `eventsource-parser` library if RN fetch streaming flakes
- Replace hand-written `src/db/types.ts` with `supabase gen types` (kept in sync by hand for now)
