-- Apply to an existing OLPAI installation. Existing permissions are preserved.
create or replace function public.olpai_create(p_user uuid) returns uuid
language plpgsql security definer set search_path = '' as $$
declare v_id uuid;
begin
  insert into public.olpai_sessions(user_id) values(p_user) returning id into v_id;
  return v_id;
end;
$$;
