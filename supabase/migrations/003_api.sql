-- What the Edge Functions and the web app call.
create function private.touch_source(p_key text, p_kind text, p_recv timestamptz, p_data timestamptz) returns void language sql set search_path='' as $$
  insert into public.sources as s (key,kind,last_received_at,last_data_at,first_seen_at) values (p_key,p_kind,p_recv,p_data,p_recv)
  on conflict (key) do update set last_received_at=greatest(s.last_received_at,excluded.last_received_at), last_data_at=greatest(s.last_data_at,excluded.last_data_at) $$;

create function public.srv_auth(p_hash text, p_label text) returns boolean language plpgsql security definer set search_path='' as $$
begin
  update public.ingest_tokens set last_used_at=now() where hash=p_hash and label=p_label and revoked_at is null;
  return found;
end $$;

-- One PulsHealth batch, all or nothing. Readings are keyed on their HealthKit id, so a re-send changes nothing.
create function public.srv_ingest(p jsonb) returns jsonb language plpgsql security definer set search_path='' set statement_timeout='50s' as $$
declare
  tz text := private.cfg('tz'); keep timestamptz := now() - (private.cfg('hr_keep_days')||' days')::interval;
  total int; accepted int := 0; deleted int := 0; naggr int; r record;
begin
  create temp table if not exists b (u uuid, t text, k text, s timestamptz, e timestamptz, v float8, c smallint, src text, w jsonb, fresh boolean) on commit drop;
  truncate b;
  insert into b select distinct on ((x->>'u')::uuid) (x->>'u')::uuid, x->>'t', x->>'k', to_timestamp((x->>'s')::float8/1000), to_timestamp((x->>'e')::float8/1000),
      (x->>'v')::float8, (x->>'c')::smallint, private.clean_source(x->>'src'), nullif(x->'w','null'), false
    from jsonb_array_elements(p->'samples') x;
  total := jsonb_array_length(p->'samples');

  with i as (insert into public.raw_hr select u,s,v,src from b where t='HKQuantityTypeIdentifierHeartRate' and k='quantity' and v is not null and s >= keep on conflict do nothing returning id)
    update b set fresh=true from i where i.id=b.u;
  with i as (insert into public.raw_workouts select u,w->>'type',s,greatest(e,s),(w->>'dur')::float8,(w->>'kcal')::float8,(w->>'dist')::float8,(w->>'avg')::float8,(w->>'max')::float8,false,src,'live'
      from b where k='workout' on conflict do nothing returning id)
    update b set fresh=true from i where i.id=b.u;
  with i as (insert into public.raw_samples select u,t,s,greatest(e,s),v,c,src from b where k<>'workout' and not (t='HKQuantityTypeIdentifierHeartRate' and k='quantity') on conflict do nothing returning id)
    update b set fresh=true from i where i.id=b.u;
  select count(*) into accepted from b where fresh;

  insert into public.dirty_days select distinct d from b, lateral (values ((s at time zone tz)::date),((e at time zone tz)::date),(private.wake_day(s)),(private.wake_day(e))) x(d) where fresh on conflict do nothing;
  insert into public.inventory as i select 'PulsHealth',src,t,count(*),min(s),max(e) from b where fresh group by src,t
    on conflict (channel,source,type) do update set n=i.n+excluded.n, first_at=least(i.first_at,excluded.first_at), last_at=greatest(i.last_at,excluded.last_at);
  for r in select src, max(e) e from b group by src order by src loop perform private.touch_source(r.src,'device',now(),least(r.e,now())); end loop;

  -- Deletions run last, so a reading both sent and deleted in one batch ends up deleted.
  create temp table if not exists gone (id uuid, s timestamptz, e timestamptz) on commit drop; truncate gone;
  with ids as (select distinct value::uuid id from jsonb_array_elements_text(p->'deletions')),
    a as (delete from public.raw_hr h using ids where h.id=ids.id returning h.id,h.t s,h.t e),
    c as (delete from public.raw_samples h using ids where h.id=ids.id returning h.id,h.start_at,h.end_at),
    d as (delete from public.raw_workouts h using ids where h.id=ids.id returning h.id,h.start_at,h.end_at,h.source),
    -- the history file's copy of a deleted workout goes too
    f as (delete from public.raw_workouts h using d where h.origin='export' and h.source=d.source and abs(extract(epoch from h.start_at-d.start_at))<2 returning 1)
    insert into gone select * from a union all select * from c union all select id,start_at,end_at from d;
  get diagnostics deleted = row_count;
  insert into public.dirty_days select distinct d from gone, lateral (values ((s at time zone tz)::date),(private.wake_day(s)),(private.wake_day(e))) x(d) on conflict do nothing;

  -- Daily totals, if one is ever switched on in PulsHealth: Apple Health's own de-duplicated number.
  with g as (select distinct on (x->>'type',x->>'func',x->>'n',x->>'unit',x->>'dev',x->>'s') x from jsonb_array_elements(p->'aggregates') with ordinality q(x,o)
             order by x->>'type',x->>'func',x->>'n',x->>'unit',x->>'dev',x->>'s',o desc),
    day as (select (to_timestamp((x->>'s')::float8/1000) at time zone tz)::date d, t.metric, (x->>'v')::float8*t.scale v
              from g join private.types t on t.type=x->>'type'
             where x->>'unit'='day' and x->>'n'='1' and x->>'dev'='all' and ((t.agg='sum' and x->>'func'='sum') or (t.agg<>'sum' and x->>'func'='average'))),
    up as (insert into public.candidates as c (day,metric,source,origin,value) select d,metric,'Apple Health','puls-daily',v from day where v is not null
             on conflict (day,metric,source,origin) do update set value=excluded.value, updated_at=now() where c.value<>excluded.value returning day),
    rm as (delete from public.candidates c using day where day.v is null and c.day=day.d and c.metric=day.metric and c.origin='puls-daily' returning c.day),
    dd as (insert into public.dirty_days select day from up union select day from rm on conflict do nothing)
    select count(*) into naggr from g;

  if not (p->>'probe')::boolean then perform private.touch_source('PulsHealth','channel',now(),(select least(max(e),now()) from b)); end if;
  return jsonb_build_object('accepted',accepted,'deleted',deleted,'duplicates',total-accepted,'routePoints',0,'seriesPoints',0,'aggregateSamples',naggr,
    'activitySummaries',(p->>'summaries')::int);
end $$;

-- Daily values from the Apple Shortcut.
create function public.srv_shortcut(p jsonb) returns jsonb language plpgsql security definer set search_path='' as $$
declare t date := private.today(); n int; changed int;
begin
  create temp table if not exists sc (day date, metric text, v float8, type text) on commit drop; truncate sc;
  insert into sc select distinct on ((x->>'day')::date, x->>'metric') (x->>'day')::date, x->>'metric', (x->>'v')::float8, x->>'type'
    from jsonb_array_elements(p->'rows') with ordinality q(x,o)
    -- the oldest day in the window can be cut off part-way, so it is not used
    where (x->>'day')::date between t-3 and t and (x->>'v')::float8 > 0 order by 1,2,o desc;
  select count(*) into n from sc;
  if n = 0 then return jsonb_build_object('ok',true,'days_read',0,'note','No readings in the last 4 days. Check Health access for Shortcuts.'); end if;
  with up as (insert into public.candidates as c (day,metric,source,origin,value) select day,metric,'Apple Health','shortcut',v from sc
      on conflict (day,metric,source,origin) do update set value=excluded.value, updated_at=now() where c.value<>excluded.value returning day),
    dd as (insert into public.dirty_days select distinct day from up on conflict do nothing)
  select count(*) into changed from up;
  insert into public.inventory as i select 'Shortcut','Apple Health',type,count(*),min(day)::timestamptz,max(day)::timestamptz from sc group by type
    on conflict (channel,source,type) do update set n=greatest(i.n, extract(day from excluded.last_at-i.first_at)::int+1), last_at=greatest(i.last_at,excluded.last_at);
  perform private.touch_source('Shortcut','channel',now(),now());
  return jsonb_build_object('ok',true,'values_read',n,'values_changed',changed);
end $$;

create function public.srv_process(lim int) returns int language sql security definer set search_path='' set statement_timeout='50s' as $$ select private.process_dirty(lim) $$;

-- Setup, keys and push, for the `app` function only.
create function public.srv_check_code(p_hash text) returns boolean language sql stable security definer set search_path='' as
$$ select exists (select 1 from private.config where k='setup_code_hash' and v=p_hash) and not exists (select 1 from private.config where k='owner') $$;
create function public.srv_set_owner(p_id uuid) returns void language sql security definer set search_path='' as $$
  insert into private.config values ('owner',p_id::text); delete from private.config where k='setup_code_hash'; $$;
create function public.srv_is_owner(p_id uuid) returns boolean language sql stable security definer set search_path='' as
$$ select exists (select 1 from private.config where k='owner' and v=p_id::text) $$;
create function public.srv_vapid(p_pub text default null, p_priv text default null) returns jsonb language plpgsql security definer set search_path='' as $$
begin
  if p_pub is not null then
    insert into private.config values ('vapid',jsonb_build_object('pub',p_pub,'priv',p_priv)::text) on conflict do nothing;
  end if;
  return (select v::jsonb from private.config where k='vapid');
end $$;
create function public.srv_push_queue(p_secret text) returns jsonb language plpgsql security definer set search_path='' as $$
declare j jsonb;
begin
  if not exists (select 1 from private.config where k='cron_secret' and v=p_secret) then return null; end if;
  with a as (update public.alerts set tries=tries+1 where sent_at is null and tries<4 and created_at>now()-interval '3 hours' returning id,kind,key,title,body)
  select coalesce(jsonb_agg(a),'[]') into j from a;
  return jsonb_build_object('alerts',j,'subs',(select coalesce(jsonb_agg(jsonb_build_object('endpoint',endpoint,'p256dh',p256dh,'auth',auth)),'[]') from public.push_subs));
end $$;
create function public.srv_push_done(p_id bigint, p_ok int, p_err text, p_dead text[], p_live text[]) returns void language plpgsql security definer set search_path='' as $$
begin
  update public.alerts set sent_to=p_ok, error=p_err, sent_at=case when p_ok>0 then now() end where id=p_id;
  delete from public.push_subs where endpoint=any(p_dead);
  update public.push_subs set last_ok_at=now() where endpoint=any(p_live);
end $$;
create function public.srv_subs() returns jsonb language sql stable security definer set search_path='' as
$$ select coalesce(jsonb_agg(jsonb_build_object('endpoint',endpoint,'p256dh',p256dh,'auth',auth)),'[]') from public.push_subs $$;

do $$ declare f text; begin
  foreach f in array array['srv_auth(text,text)','srv_ingest(jsonb)','srv_shortcut(jsonb)','srv_process(int)','srv_check_code(text)','srv_set_owner(uuid)','srv_is_owner(uuid)',
      'srv_vapid(text,text)','srv_push_queue(text)','srv_push_done(bigint,int,text,text[],text[])','srv_subs()'] loop
    execute 'revoke all on function public.'||f||' from public, anon, authenticated';
    execute 'grant execute on function public.'||f||' to service_role';
  end loop;
end $$;

-- Alerts --------------------------------------------------------------------
create function private.queue_alert(p_kind text, p_key text, p_title text, p_body text, p_now timestamptz) returns void language sql set search_path='' as
$$ insert into public.alerts (kind,key,title,body,created_at) values (p_kind,p_key,p_title,p_body,p_now) on conflict (kind,key) do nothing $$;

create function private.alert_body(j jsonb) returns text language sql stable set search_path='' as $$
  select case when j->>'cap_why' is not null then 'Held down because '||private.lc(j->>'cap_why')||': ' else 'Main reason: ' end
    || private.explain((select e from jsonb_array_elements(j->'signals') e where e->>'key'=j->>'main')) || '.' $$;

create function private.make_alerts(p_now timestamptz) returns void language plpgsql set search_path='' as $$
declare
  l timestamp := p_now at time zone private.cfg('tz'); t date := l::date; h time := l::time; s record; sl record; r record; fix text;
begin
  if h >= '21:00' and h < '23:00' and exists (select 1 from public.daily) then
    perform private.save_score(t+1,'forecast',p_now);
    select * into s from public.scores where day=t+1 and kind='forecast';
    if s.status='ok' then
      perform private.queue_alert('evening',t::text,'Tomorrow: about '||s.score||'. '||private.band(s.score),
        private.alert_body(s.detail)||' Assumes a usual night; the morning score replaces this.',p_now);
    else
      perform private.queue_alert('evening',t::text,'Tomorrow: still learning',
        case when s.status='learning' then coalesce(s.detail->>'learn_days','0')||' of 14 days collected, so there is no expected score yet.' else 'Not enough recent sleep data for an expected score.' end,p_now);
    end if;
  end if;

  if h >= '04:00' and h < '18:00' then
    select * into sl from public.daily where day=t and metric='sleep';
    select * into s from public.scores where day=t and kind='final';
    if sl.day is not null and s.day is not null and (sl.value >= 3 or h >= '07:00')
       -- give HRV and resting heart rate up to 20 minutes to follow the sleep data
       and (sl.first_at <= p_now - interval '20 minutes' or s.detail->'missing' = 'null'::jsonb) then
      if s.status='ok' then
        perform private.queue_alert('morning',t::text,'Today: '||s.score||'. '||private.band(s.score),private.alert_body(s.detail),p_now);
      elsif s.status='learning' then
        perform private.queue_alert('morning',t::text,'Today: still learning',coalesce(s.detail->>'learn_days','0')||' of 14 days collected. Slept '||round(sl.value::numeric,1)||' h.',p_now);
      else
        perform private.queue_alert('morning',t::text,'Today: no score','Sleep arrived, but HRV and heart rate have no data.',p_now);
      end if;
    end if;
    if h >= '10:00' and h < '12:00' and sl.day is null and exists (select 1 from public.daily where metric='sleep') then
      perform private.queue_alert('no_sleep',t::text,'No sleep data for last night','No score yet today. Open the Hume app so the band syncs, then open PulsHealth.',p_now);
    end if;
  end if;

  if h >= '05:30' and h < '22:00' then
    for r in select src.*, case kind when 'channel' then last_received_at else last_data_at end seen from public.sources src
             where kind='channel' or key='Hume' loop
      continue when r.seen is null or r.seen > p_now - interval '24 hours';
      -- Hume can only be judged while PulsHealth is delivering.
      continue when r.key='Hume' and coalesce((select last_received_at from public.sources where key='PulsHealth'),'-infinity') <= p_now - interval '24 hours';
      fix := case r.key when 'PulsHealth' then 'Open PulsHealth and tap Sync now. If it fails, check that it still has your server connection.'
        when 'Shortcut' then 'Open Shortcuts, run Health Dashboard Sync once, and check its automation is set to Run Immediately.'
        else 'Open the Hume app with the band nearby, then check Apple Health is still on under Profile, Connected Apps.' end;
      perform private.queue_alert('silent',r.key||'|'||r.seen,r.key||' has sent nothing for 24 hours',fix,p_now);
    end loop;
  end if;
end $$;

create function private.tick(p_now timestamptz default now()) returns void language plpgsql security definer set search_path='' as $$
begin
  perform private.process_dirty(120, p_now);
  perform private.make_alerts(p_now);
  if exists (select 1 from public.alerts where sent_at is null and tries<4 and created_at > now()-interval '3 hours') and exists (select 1 from public.push_subs) then
    perform net.http_post(url := (select v from private.config where k='app_url')||'/push', body := '{}'::jsonb,
      headers := jsonb_build_object('Content-Type','application/json','x-cron-secret',(select v from private.config where k='cron_secret')), timeout_milliseconds := 30000);
  end if;
end $$;

create function private.nightly() returns void language plpgsql security definer set search_path='' as $$
begin
  delete from public.raw_hr where t < now() - (private.cfg('hr_keep_days')||' days')::interval;
  delete from cron.job_run_details where end_time < now() - interval '2 days';
  delete from public.alerts where created_at < now() - interval '180 days';
end $$;
revoke all on all functions in schema private from public, anon, authenticated;
grant execute on function private.is_owner(), private.cfg(text), private.today(timestamptz) to authenticated;

-- One call loads the whole app. Runs as the caller, so row-level security applies.
create function public.dashboard() returns jsonb language sql stable security invoker set search_path='' as $$
  select case when not (select private.is_owner()) then null else jsonb_build_object(
    'now', now(), 'today', t.d,
    'score', (select to_jsonb(s)-'kind' from public.scores s where kind='final' and day=t.d),
    'forecast', (select to_jsonb(s)-'kind' from public.scores s where kind='forecast' and day=t.d+1),
    'scores', (select coalesce(jsonb_agg(jsonb_build_array(day,score) order by day),'[]') from public.scores where kind='final' and day>t.d-90 and score is not null),
    'daily', (select coalesce(jsonb_object_agg(metric,a),'{}') from (select metric, jsonb_agg(jsonb_build_array(day,round(value::numeric,3),source) order by day) a
               from public.daily where day>t.d-90 and day<=t.d group by metric) q),
    'detail', (select coalesce(jsonb_object_agg(metric,detail),'{}') from public.daily where day=t.d and detail is not null),
    'workouts', (select coalesce(jsonb_agg(to_jsonb(w)-'id' order by start_at desc),'[]') from public.workouts w where day>t.d-90),
    'sources', (select coalesce(jsonb_agg(to_jsonb(s) order by kind,key),'[]') from public.sources s),
    'inventory', (select coalesce(jsonb_agg(to_jsonb(i) order by channel,source,type),'[]') from public.inventory i),
    'alerts', (select coalesce(jsonb_agg(to_jsonb(a) order by created_at desc),'[]') from (select kind,title,body,created_at,sent_at,sent_to from public.alerts order by created_at desc limit 12) a),
    'tokens', (select coalesce(jsonb_agg(jsonb_build_object('label',label,'created_at',created_at,'last_used_at',last_used_at)),'[]') from public.ingest_tokens where revoked_at is null),
    'pushes', (select count(*) from public.push_subs), 'pending', (select count(*) from public.dirty_days),
    'first_day', (select min(day) from public.daily), 'db_bytes', pg_database_size(current_database())
  ) end from (select private.today() d) t $$;

-- History from the Apple Health export, already reduced to daily values in the browser.
create function public.import_history(p jsonb) returns int language plpgsql security invoker set search_path='' as $$
declare n int;
begin
  if not private.is_owner() then raise exception 'not allowed'; end if;
  insert into public.candidates as c (day,metric,source,origin,value,n,detail)
    select (x->>0)::date,x->>1,left(x->>2,60),'export',(x->>3)::float8,coalesce((x->>4)::int,1),nullif(x->5,'null') from jsonb_array_elements(coalesce(p->'daily','[]')) x
    on conflict (day,metric,source,origin) do update set value=excluded.value,n=excluded.n,detail=excluded.detail,updated_at=now()
      where (c.value,c.n,c.detail) is distinct from (excluded.value,excluded.n,excluded.detail);
  get diagnostics n = row_count;
  insert into public.raw_workouts (id,type,start_at,end_at,duration_s,kcal,distance_m,avg_hr,max_hr,source,origin)
    select (x->>'id')::uuid,x->>'type',(x->>'s')::timestamptz,(x->>'e')::timestamptz,(x->>'dur')::float8,(x->>'kcal')::float8,(x->>'dist')::float8,(x->>'avg')::float8,(x->>'max')::float8,left(x->>'src',60),'export'
    from jsonb_array_elements(coalesce(p->'workouts','[]')) x on conflict (id) do nothing;
  insert into public.dirty_days select distinct (x->>0)::date from jsonb_array_elements(coalesce(p->'daily','[]')) x
    union select distinct ((x->>'s')::timestamptz at time zone private.cfg('tz'))::date from jsonb_array_elements(coalesce(p->'workouts','[]')) x on conflict do nothing;
  insert into public.inventory as i (channel,source,type,n,first_at,last_at)
    select 'History file',x->>0,x->>1,(x->>2)::bigint,(x->>3)::timestamptz,(x->>4)::timestamptz from jsonb_array_elements(coalesce(p->'inventory','[]')) x
    on conflict (channel,source,type) do update set n=excluded.n,first_at=excluded.first_at,last_at=excluded.last_at;
  return n;
end $$;
revoke all on function public.dashboard(), public.import_history(jsonb) from public, anon;
grant execute on function public.dashboard(), public.import_history(jsonb) to authenticated;
