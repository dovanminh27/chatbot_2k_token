-- Run in Supabase SQL Editor. New tables; does not modify the local SQLite DB.
begin;

create table if not exists public.olpai_sessions (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  title text not null default 'Cuộc trò chuyện mới',
  model text not null default 'gemini-3.5-flash-lite' check (model = 'gemini-3.5-flash-lite'),
  prompt_version text not null default 'olpai-exam-2026-10-31',
  actual_model text,
  status text not null default 'active' check (status in ('active','busy','exhausted','locked')),
  input_tokens integer not null default 0 check (input_tokens >= 0),
  output_tokens integer not null default 0 check (output_tokens >= 0),
  thinking_tokens integer not null default 0 check (thinking_tokens >= 0),
  used_tokens integer generated always as (input_tokens + output_tokens) stored check (used_tokens <= 2000),
  busy_turn uuid,
  started_at timestamptz,
  lock_reason text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists olpai_sessions_user on public.olpai_sessions(user_id, updated_at desc);

create table if not exists public.olpai_turns (
  id uuid primary key,
  session_id uuid not null references public.olpai_sessions(id) on delete cascade,
  state text not null check (state in ('reserved','pending','completed','rejected','unknown')),
  input_tokens integer not null default 0 check (input_tokens >= 0),
  created_at timestamptz not null default now()
);
create index if not exists olpai_turns_session on public.olpai_turns(session_id);

create table if not exists public.olpai_messages (
  id bigint generated always as identity primary key,
  session_id uuid not null references public.olpai_sessions(id) on delete cascade,
  turn_id uuid not null references public.olpai_turns(id) on delete cascade,
  role text not null check (role in ('user','assistant')),
  content text not null,
  token_count integer not null check (token_count >= 0),
  thinking_tokens integer not null default 0 check (thinking_tokens >= 0),
  finish_reason text,
  created_at timestamptz not null default now(),
  unique(turn_id, role)
);
create index if not exists olpai_messages_session on public.olpai_messages(session_id, id);

alter table public.olpai_sessions enable row level security;
alter table public.olpai_turns enable row level security;
alter table public.olpai_messages enable row level security;

drop policy if exists olpai_own_sessions on public.olpai_sessions;
create policy olpai_own_sessions on public.olpai_sessions for select to authenticated
  using ((select auth.uid()) = user_id);
drop policy if exists olpai_own_turns on public.olpai_turns;
create policy olpai_own_turns on public.olpai_turns for select to authenticated
  using (exists (select 1 from public.olpai_sessions s where s.id = session_id and s.user_id = (select auth.uid())));
drop policy if exists olpai_own_messages on public.olpai_messages;
create policy olpai_own_messages on public.olpai_messages for select to authenticated
  using (exists (select 1 from public.olpai_sessions s where s.id = session_id and s.user_id = (select auth.uid())));

-- Browser tokens may read their own records, but cannot forge usage/messages.
revoke all on public.olpai_sessions, public.olpai_turns, public.olpai_messages from anon, authenticated;
grant select on public.olpai_sessions, public.olpai_turns, public.olpai_messages to authenticated;
grant all on public.olpai_sessions, public.olpai_turns, public.olpai_messages to service_role;
grant usage, select on sequence public.olpai_messages_id_seq to service_role;

create or replace function public.olpai_create(p_user uuid) returns uuid
language plpgsql security definer set search_path = '' as $$
declare v_id uuid;
begin
  -- Serializes creation for this account, including multiple tabs.
  perform pg_advisory_xact_lock(hashtextextended(p_user::text, 0));
  if (select count(*) from public.olpai_sessions where user_id = p_user) >= 200 then
    raise exception 'SESSION_LIMIT';
  end if;
  insert into public.olpai_sessions(user_id) values(p_user) returning id into v_id;
  return v_id;
end;
$$;

create or replace function public.olpai_recover(p_user uuid, p_session uuid) returns void
language plpgsql security definer set search_path = '' as $$
declare s public.olpai_sessions; t public.olpai_turns;
begin
  select * into s from public.olpai_sessions where id = p_session and user_id = p_user for update;
  if not found then raise exception 'CHAT_NOT_FOUND'; end if;
  -- shortcut: no scheduled job; stale requests are reconciled on next access.
  if s.status = 'busy' and s.started_at < now() - interval '6 minutes' then
    select * into t from public.olpai_turns where id = s.busy_turn;
    if t.state = 'reserved' then
      update public.olpai_turns set state = 'rejected' where id = t.id;
      update public.olpai_sessions set status = 'active', busy_turn = null, started_at = null
        where id = s.id;
    else
      update public.olpai_turns set state = 'unknown' where id = t.id;
      update public.olpai_sessions set status = 'locked', busy_turn = null, started_at = null,
        lock_reason = 'Lượt gửi bị gián đoạn. Chưa xác định được token đầu ra; lịch sử vẫn được giữ.'
        where id = s.id;
    end if;
  end if;
end;
$$;

create or replace function public.olpai_open(p_user uuid, p_session uuid) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare v_session jsonb; v_messages jsonb;
begin
  perform public.olpai_recover(p_user, p_session);
  select to_jsonb(s) - 'user_id' - 'busy_turn' - 'started_at' into v_session
    from public.olpai_sessions s where id = p_session and user_id = p_user;
  select coalesce(jsonb_agg(to_jsonb(m) - 'session_id' - 'turn_id' order by m.id), '[]'::jsonb)
    into v_messages from public.olpai_messages m where session_id = p_session;
  return jsonb_build_object('session', v_session, 'messages', v_messages);
end;
$$;

create or replace function public.olpai_claim(p_user uuid, p_session uuid, p_request uuid) returns text
language plpgsql security definer set search_path = '' as $$
declare s public.olpai_sessions; t public.olpai_turns;
begin
  perform public.olpai_recover(p_user, p_session);
  select * into s from public.olpai_sessions where id = p_session and user_id = p_user for update;
  if not found then raise exception 'CHAT_NOT_FOUND'; end if;
  select * into t from public.olpai_turns where id = p_request;
  if found then
    if t.session_id <> p_session then raise exception 'REQUEST_CONFLICT'; end if;
    if t.state = 'completed' then return 'completed'; end if;
    raise exception 'REQUEST_CONFLICT';
  end if;
  if s.status <> 'active' then
    if s.status = 'busy' then raise exception 'CHAT_BUSY'; end if;
    if s.status = 'locked' then raise exception 'CHAT_LOCKED'; end if;
    raise exception 'CHAT_EXHAUSTED';
  end if;
  insert into public.olpai_turns(id, session_id, state) values (p_request, p_session, 'reserved');
  update public.olpai_sessions set status = 'busy', busy_turn = p_request, started_at = now()
    where id = p_session;
  return 'reserved';
end;
$$;

create or replace function public.olpai_input(p_user uuid, p_session uuid, p_request uuid, p_text text, p_count integer)
returns integer language plpgsql security definer set search_path = '' as $$
declare s public.olpai_sessions;
begin
  select * into s from public.olpai_sessions where id = p_session and user_id = p_user for update;
  if not found then raise exception 'CHAT_NOT_FOUND'; end if;
  if s.status <> 'busy' or s.busy_turn is distinct from p_request or
    not exists (select 1 from public.olpai_turns where id = p_request and state = 'reserved') then
    raise exception 'REQUEST_CONFLICT';
  end if;
  if p_count is null or p_count < 0 or p_text is null or length(trim(p_text)) = 0 or length(p_text) > 100000 then
    raise exception 'INVALID_INPUT';
  end if;
  if s.used_tokens + p_count > 2000 then raise exception 'INPUT_TOO_LONG'; end if;
  update public.olpai_turns set state = 'pending', input_tokens = p_count where id = p_request;
  if not exists (select 1 from public.olpai_messages where session_id = p_session) then
    update public.olpai_sessions set title = left(regexp_replace(p_text, '\s+', ' ', 'g'), 60) where id = p_session;
  end if;
  insert into public.olpai_messages(session_id, turn_id, role, content, token_count)
    values (p_session, p_request, 'user', p_text, p_count);
  update public.olpai_sessions set input_tokens = input_tokens + p_count, updated_at = now() where id = p_session;
  return 2000 - s.used_tokens - p_count;
end;
$$;

create or replace function public.olpai_finish(p_user uuid, p_session uuid, p_request uuid,
  p_text text, p_output integer, p_thinking integer, p_finish text, p_model text) returns void
language plpgsql security definer set search_path = '' as $$
declare s public.olpai_sessions; t public.olpai_turns;
begin
  select * into s from public.olpai_sessions where id = p_session and user_id = p_user for update;
  if not found then raise exception 'CHAT_NOT_FOUND'; end if;
  select * into t from public.olpai_turns where id = p_request and session_id = p_session;
  if t.state = 'completed' then return; end if;
  if s.status <> 'busy' or s.busy_turn is distinct from p_request or t.state is distinct from 'pending' then
    raise exception 'REQUEST_CONFLICT';
  end if;
  if p_text is null or p_output is null or p_thinking is null or p_output < 0 or p_thinking < 0
    or s.used_tokens + p_output > 2000 or (p_text <> '' and p_output = 0) then
    raise exception 'INVALID_RESULT';
  end if;
  insert into public.olpai_messages(session_id, turn_id, role, content, token_count, thinking_tokens, finish_reason)
    values (p_session, p_request, 'assistant', p_text, p_output, p_thinking, p_finish);
  update public.olpai_turns set state = 'completed' where id = p_request;
  update public.olpai_sessions set
    status = case when used_tokens + p_output = 2000 then 'exhausted' else 'active' end,
    output_tokens = output_tokens + p_output, thinking_tokens = thinking_tokens + p_thinking,
    actual_model = coalesce(p_model, actual_model), busy_turn = null, started_at = null, updated_at = now()
    where id = p_session;
end;
$$;

create or replace function public.olpai_fail(p_user uuid, p_session uuid, p_request uuid, p_rejected boolean, p_reason text)
returns void language plpgsql security definer set search_path = '' as $$
declare s public.olpai_sessions; t public.olpai_turns;
begin
  select * into s from public.olpai_sessions where id = p_session and user_id = p_user for update;
  if not found then raise exception 'CHAT_NOT_FOUND'; end if;
  select * into t from public.olpai_turns where id = p_request and session_id = p_session;
  if t.state not in ('reserved', 'pending') or t.state is null or s.busy_turn is distinct from p_request then return; end if;
  if p_rejected or t.state = 'reserved' then
    delete from public.olpai_messages where turn_id = p_request;
    update public.olpai_turns set state = 'rejected' where id = p_request;
    update public.olpai_sessions set status = 'active', input_tokens = input_tokens - t.input_tokens,
      busy_turn = null, started_at = null, updated_at = now(), title = coalesce(
        (select left(regexp_replace(content, '\s+', ' ', 'g'), 60) from public.olpai_messages
         where session_id = p_session and role = 'user' order by id limit 1), 'Cuộc trò chuyện mới')
      where id = p_session;
  else
    update public.olpai_turns set state = 'unknown' where id = p_request;
    update public.olpai_sessions set status = 'locked', lock_reason = left(p_reason, 500),
      busy_turn = null, started_at = null, updated_at = now() where id = p_session;
  end if;
end;
$$;

create or replace function public.olpai_delete(p_user uuid, p_session uuid) returns void
language plpgsql security definer set search_path = '' as $$
declare s public.olpai_sessions;
begin
  perform public.olpai_recover(p_user, p_session);
  select * into s from public.olpai_sessions where id = p_session and user_id = p_user for update;
  if not found then raise exception 'CHAT_NOT_FOUND'; end if;
  if s.status = 'busy' then raise exception 'CHAT_BUSY'; end if;
  delete from public.olpai_sessions where id = p_session;
end;
$$;

-- All writes use the authenticated server endpoint. Browser cannot call these
-- functions with invented token counts or another user's id.
revoke all on function public.olpai_create(uuid) from public, anon, authenticated;
revoke all on function public.olpai_recover(uuid,uuid) from public, anon, authenticated;
revoke all on function public.olpai_open(uuid,uuid) from public, anon, authenticated;
revoke all on function public.olpai_claim(uuid,uuid,uuid) from public, anon, authenticated;
revoke all on function public.olpai_input(uuid,uuid,uuid,text,integer) from public, anon, authenticated;
revoke all on function public.olpai_finish(uuid,uuid,uuid,text,integer,integer,text,text) from public, anon, authenticated;
revoke all on function public.olpai_fail(uuid,uuid,uuid,boolean,text) from public, anon, authenticated;
revoke all on function public.olpai_delete(uuid,uuid) from public, anon, authenticated;
grant execute on function public.olpai_create(uuid), public.olpai_recover(uuid,uuid),
  public.olpai_open(uuid,uuid), public.olpai_claim(uuid,uuid,uuid),
  public.olpai_input(uuid,uuid,uuid,text,integer),
  public.olpai_finish(uuid,uuid,uuid,text,integer,integer,text,text),
  public.olpai_fail(uuid,uuid,uuid,boolean,text), public.olpai_delete(uuid,uuid) to service_role;
commit;
