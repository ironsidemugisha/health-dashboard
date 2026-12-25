-- The login service saves a new user first and adds app_metadata afterwards, so the insert
-- trigger never saw the old "claimed" mark. The setup call now reserves a random user ID and
-- only a user inserted with that ID gets through. Public sign-ups cannot choose their ID.
create function public.srv_reserve_owner(p_hash text) returns uuid language plpgsql security definer set search_path='' as $$
declare id uuid := gen_random_uuid();
begin
  if not public.srv_check_code(p_hash) then return null; end if;
  insert into private.config values ('pending_owner',id::text) on conflict (k) do update set v=excluded.v;
  return id;
end $$;
revoke all on function public.srv_reserve_owner(text) from public, anon, authenticated;
grant execute on function public.srv_reserve_owner(text) to service_role;

create or replace function private.block_signups() returns trigger language plpgsql security definer set search_path='' as $$
begin
  if not exists (select 1 from private.config where k='pending_owner' and v=new.id::text)
     or exists (select 1 from private.config where k='owner') then
    raise exception 'sign-ups are closed';
  end if;
  return new;
end $$;
