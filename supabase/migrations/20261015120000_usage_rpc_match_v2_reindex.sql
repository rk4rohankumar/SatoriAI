-- 1) Atomic cloud-usage accounting. Replaces the read-then-write in chat-cloud,
--    which raced under concurrent requests and overwrote token totals.
--    Both run as SECURITY DEFINER and are only callable by the service role
--    (edge functions); clients keep read-only access to usage_daily via RLS.

create or replace function public.reserve_cloud_call(p_user uuid, p_cap int)
returns boolean
language plpgsql security definer set search_path = public as $$
declare
  v_count int;
begin
  insert into public.usage_daily (user_id, day, cloud_msgs)
  values (p_user, current_date, 1)
  on conflict (user_id, day) do update
    set cloud_msgs = coalesce(public.usage_daily.cloud_msgs, 0) + 1
    where coalesce(public.usage_daily.cloud_msgs, 0) < p_cap
  returning cloud_msgs into v_count;
  -- NULL means the WHERE predicate rejected the increment: cap reached.
  return v_count is not null;
end $$;

create or replace function public.record_cloud_usage(p_user uuid, p_tokens_in int, p_tokens_out int)
returns void
language sql security definer set search_path = public as $$
  insert into public.usage_daily (user_id, day, cloud_msgs, tokens_in, tokens_out)
  values (p_user, current_date, 0, p_tokens_in, p_tokens_out)
  on conflict (user_id, day) do update
    set tokens_in  = coalesce(public.usage_daily.tokens_in, 0)  + excluded.tokens_in,
        tokens_out = coalesce(public.usage_daily.tokens_out, 0) + excluded.tokens_out;
$$;

revoke execute on function public.reserve_cloud_call(uuid, int) from public, anon, authenticated;
revoke execute on function public.record_cloud_usage(uuid, int, int) from public, anon, authenticated;
grant  execute on function public.reserve_cloud_call(uuid, int) to service_role;
grant  execute on function public.record_cloud_usage(uuid, int, int) to service_role;

-- 2) match_chunks v2: also return the source filename so the model can cite it.
--    Return type changes, so drop + recreate. Service-role only (chat-cloud).

drop function if exists public.match_chunks(vector(768), uuid, int, uuid[]);

create function public.match_chunks(
  query_embedding vector(768),
  match_user_id uuid,
  match_count int default 6,
  filter_document_ids uuid[] default null
)
returns table (
  id uuid,
  document_id uuid,
  filename text,
  content text,
  idx int,
  similarity float
)
language sql stable security definer set search_path = public as $$
  select c.id, c.document_id, d.filename, c.content, c.idx,
         1 - (c.embedding <=> query_embedding) as similarity
  from public.chunks c
  join public.documents d on d.id = c.document_id
  where c.user_id = match_user_id
    and (filter_document_ids is null or c.document_id = any(filter_document_ids))
  order by c.embedding <=> query_embedding
  limit match_count;
$$;

revoke execute on function public.match_chunks(vector(768), uuid, int, uuid[]) from public, anon, authenticated;
grant  execute on function public.match_chunks(vector(768), uuid, int, uuid[]) to service_role;

-- 3) Embedding model changed (text-embedding-004 was retired 2026-01-14;
--    now gemini-embedding-001 @ 768 dims). Old vectors are incompatible:
--    drop them and flag documents for re-index (Library → tap → Re-index).

delete from public.chunks;

update public.documents
set status = 'error',
    error  = 'Re-index required: embedding model upgraded'
where status in ('ready', 'processing');
