-- Turning raw readings into daily values, merged workouts and scores.
create function private.today(p_now timestamptz default now()) returns date language sql stable set search_path='' as
$$ select (p_now at time zone private.cfg('tz'))::date $$;

-- Sleep counts toward the day you wake up: 6 PM to 6 PM.
create function private.wake_day(ts timestamptz) returns date language sql stable set search_path='' as
$$ select ((ts at time zone private.cfg('tz')) + interval '6 hours')::date $$;

create function private.clean_source(s text) returns text language sql immutable set search_path='' as $$
  select case when s ilike '%hume%' then 'Hume' when s ilike '%strava%' then 'Strava'
              when s ilike '%iphone%' then 'iPhone' when coalesce(s,'')='' then 'Unknown' else left(s,60) end $$;

-- 1 is best. Apple Health's own de-duplicated daily total wins, then the band.
create function private.rank_source(s text) returns int language sql immutable set search_path='' as
$$ select case s when 'Apple Health' then 0 when 'Hume' then 1 when 'iPhone' then 2 when 'Strava' then 3 else 4 end $$;

create table private.types (type text primary key, metric text not null, agg text not null, scale double precision not null default 1);
insert into private.types values
 ('HKQuantityTypeIdentifierRestingHeartRate','resting_hr','avg',1),
 ('HKQuantityTypeIdentifierHeartRateVariabilitySDNN','hrv','night',1),
 ('HKQuantityTypeIdentifierHeartRateVariabilityRMSSD','hrv_rmssd','night',1),
 ('HKQuantityTypeIdentifierStepCount','steps','sum',1),
 ('HKQuantityTypeIdentifierDistanceWalkingRunning','distance','sum',0.001),
 ('HKQuantityTypeIdentifierActiveEnergyBurned','active_kcal','sum',1),
 ('HKQuantityTypeIdentifierRespiratoryRate','resp_rate','avg',1),
 ('HKQuantityTypeIdentifierOxygenSaturation','spo2','avg',100),
 ('HKQuantityTypeIdentifierBodyTemperature','body_temp','avg',1),
 ('HKQuantityTypeIdentifierBodyMass','weight','avg',1),
 ('HKQuantityTypeIdentifierVO2Max','vo2max','avg',1),
 ('HKQuantityTypeIdentifierBodyFatPercentage','body_fat','avg',100),
 ('HKQuantityTypeIdentifierLeanBodyMass','lean_mass','avg',1);
alter table private.types enable row level security;

-- Daily values from raw readings for a set of days.
create function private.recompute_daily(days date[], p_now timestamptz) returns void language plpgsql set search_path='' as $$
declare
  tz text := private.cfg('tz');
  hr_days date[] := array(select d from unnest(days) d where d > private.today(p_now) - private.cfg('hr_keep_days')::int + 1);
  lo timestamptz := (((select min(d) from unnest(days) d) - 1)::timestamp) at time zone tz;
  hi timestamptz := (((select max(d) from unnest(days) d) + 1)::timestamp) at time zone tz;
begin
  -- Raw heart rate is deleted after 90 days, so older heart-rate days are never rebuilt.
  delete from public.candidates where day = any(days) and origin = 'live' and metric not in ('hr','sleep_hr');
  delete from public.candidates where day = any(hr_days) and origin = 'live' and metric in ('hr','sleep_hr');

  insert into public.candidates (day, metric, source, origin, value, n, detail)
  with seg as (
    select private.wake_day(end_at) d, source, category, start_at, end_at from public.raw_samples
    where type='HKCategoryTypeIdentifierSleepAnalysis' and end_at > start_at and end_at >= lo and end_at < hi
  ), asleep as (
    select d, source, range_agg(tstzrange(start_at,end_at)) r, count(*) n from seg where category in (1,3,4,5) and d = any(days) group by 1,2
  ), stage as (
    select d, source, category, range_agg(tstzrange(start_at,end_at)) r from seg where d = any(days) group by 1,2,3
  ), mins as (
    select d, source, category, (select sum(extract(epoch from upper(x)-lower(x)))/60 from unnest(r) x) m from stage
  )
  select a.d, 'sleep', a.source, 'live',
         (select sum(extract(epoch from upper(x)-lower(x)))/3600 from unnest(a.r) x), a.n,
         jsonb_build_object('start', lower(a.r), 'end', upper(a.r),
           'stages', (select jsonb_object_agg(case category when 0 then 'in_bed' when 1 then 'asleep' when 2 then 'awake'
                       when 3 then 'core' when 4 then 'deep' when 5 then 'rem' else 'other' end, round(m)) from mins where mins.d=a.d and mins.source=a.source))
  from asleep a;

  insert into public.candidates (day, metric, source, origin, value, n, detail)
  with s as (
    select r.*, coalesce(t.metric, 'x_'||regexp_replace(r.type,'^HKQuantityTypeIdentifier','')) metric,
           coalesce(t.agg,'avg') agg, coalesce(t.scale,1) scale,
           (r.start_at at time zone tz)::date cal, private.wake_day(r.start_at) wake,
           extract(hour from r.start_at at time zone tz) h
    from public.raw_samples r left join private.types t using (type)
    where r.value is not null and r.end_at >= lo and r.start_at < hi
  )
  select cal, metric, source, 'live', (case when agg='sum' then sum(value) else avg(value) end)*scale, count(*), null::jsonb
    from s where agg <> 'night' and cal = any(days) group by cal, metric, source, agg, scale
  union all
  -- HRV uses overnight readings (6 PM to noon); daytime readings only when there are none overnight.
  select d, metric, source, 'live', coalesce(avg(value) filter (where night), avg(value) filter (where not night)),
         count(*) filter (where night), case when bool_or(night) then null else '{"daytime":true}'::jsonb end
    from (select wake d, metric, source, value, true night from s where agg='night' and (h>=18 or h<12) and wake = any(days)
          union all select cal, metric, source, value, false from s where agg='night' and h>=12 and h<18 and cal = any(days)) q
    group by d, metric, source;

  insert into public.candidates (day, metric, source, origin, value, n, detail)
  select (t at time zone tz)::date d, 'hr', source, 'live', avg(bpm), count(*), jsonb_build_object('min',min(bpm),'max',max(bpm))
  from public.raw_hr where t >= lo and t < hi and (t at time zone tz)::date = any(hr_days) group by 1, source;

  insert into public.candidates (day, metric, source, origin, value, n)
  select c.day, 'sleep_hr', h.source, 'live', avg(h.bpm), count(*)
  from public.candidates c join public.raw_hr h
    on h.source = c.source and h.t between (c.detail->>'start')::timestamptz and (c.detail->>'end')::timestamptz
  where c.metric='sleep' and c.origin='live' and c.day = any(hr_days) group by 1, h.source having count(*) >= 10;

  -- One source per metric per day.
  with pick as (
    select distinct on (day, metric) day, metric, value, source, origin, detail from public.candidates
    where day = any(days) order by day, metric, private.rank_source(source), n desc,
      case origin when 'live' then 0 when 'shortcut' then 1 else 2 end
  ), full_pick as (
    select p.day, p.metric, p.value, p.source, nullif(jsonb_strip_nulls(coalesce(p.detail,'{}') || jsonb_build_object('others',
      (select jsonb_object_agg(c.source, round(c.value::numeric,2)) from public.candidates c
        where c.day=p.day and c.metric=p.metric and c.source<>p.source))), '{}') detail from pick p
  )
  insert into public.daily as d (day, metric, value, source, detail, first_at, updated_at)
  select day, metric, value, source, detail, p_now, p_now from full_pick
  on conflict (metric, day) do update set value=excluded.value, source=excluded.source, detail=excluded.detail, updated_at=excluded.updated_at
    where (d.value, d.source, d.detail) is distinct from (excluded.value, excluded.source, excluded.detail);
  delete from public.daily d where d.day = any(days)
    and not exists (select 1 from public.candidates c where c.day=d.day and c.metric=d.metric);
end $$;

-- Overlapping workouts become one. Strava's copy leads, gaps are filled from the others.
create function private.recompute_workouts(d_lo date, d_hi date, p_now timestamptz) returns void language plpgsql set search_path='' as $$
declare
  tz text := private.cfg('tz'); w record; hit uuid; rhr double precision; eff double precision; d date;
  hrmax double precision := private.cfg('hr_max')::float8;
  lo timestamptz := ((d_lo-1)::timestamp) at time zone tz; hi timestamptz := ((d_hi+2)::timestamp) at time zone tz;
begin
  update public.raw_workouts r set avg_hr=x.a, max_hr=x.m, hr_derived=true
  from (select r2.id, h.a, h.m from public.raw_workouts r2 cross join lateral (
          select avg(bpm) a, max(bpm) m, count(*) c from public.raw_hr where t between r2.start_at and r2.end_at
          group by source order by private.rank_source(source) limit 1) h
        where r2.start_at >= lo and r2.start_at < hi and (r2.avg_hr is null or r2.hr_derived) and h.c >= 3) x
  where r.id = x.id and (r.avg_hr, r.max_hr) is distinct from (x.a, x.m);

  select greatest(hrmax, max(max_hr)) into hrmax from public.raw_workouts where start_at > p_now - interval '365 days' and max_hr < 215;

  create temp table if not exists wk (id uuid primary key, r tstzrange, srcs text[], kcal float8, dist float8, hr float8, copies int) on commit drop;
  truncate wk;
  for w in select * from public.raw_workouts where start_at >= lo and start_at < hi and end_at > start_at
           order by case source when 'Strava' then 0 when 'Hume' then 1 else 2 end, (origin='live') desc, duration_s desc, id loop
    select wk.id into hit from wk where wk.r && tstzrange(w.start_at,w.end_at)
       and extract(epoch from upper(wk.r * tstzrange(w.start_at,w.end_at)) - lower(wk.r * tstzrange(w.start_at,w.end_at))) > 60
     order by upper(wk.r * tstzrange(w.start_at,w.end_at)) - lower(wk.r * tstzrange(w.start_at,w.end_at)) desc limit 1;
    if hit is null then
      insert into wk values (w.id, tstzrange(w.start_at,w.end_at), array[w.source], w.kcal, w.distance_m, w.avg_hr, 1);
    else
      update wk set srcs = case when w.source = any(srcs) then srcs else srcs||w.source end, copies = copies+1,
        kcal = coalesce(wk.kcal, w.kcal), dist = coalesce(wk.dist, w.distance_m), hr = coalesce(wk.hr, w.avg_hr) where wk.id = hit;
    end if;
  end loop;

  delete from public.workouts x where x.day between d_lo and d_hi and not exists (select 1 from wk where wk.id = x.id);
  for w in select wk.*, x.type, x.start_at, x.end_at, x.duration_s, (x.start_at at time zone tz)::date as dday from wk join public.raw_workouts x using (id) loop
    d := w.dday; continue when d < d_lo or d > d_hi;
    select avg(value) into rhr from (select value from public.daily where metric in ('resting_hr','sleep_hr') and day between d-30 and d
      order by (metric='resting_hr') desc, day desc limit 30) q;
    if w.hr is not null and rhr is not null then
      eff := least(10, greatest(1, 10*(w.hr-rhr)/(hrmax-rhr)));
    else
      eff := case when w.type ~ 'run' then 7 when w.type ~ 'hik' then 5 when w.type ~ 'walk' then 3
                  when w.type ~ 'strength|core|cross' then 5 when w.type ~ 'hiit|interval' then 8 when w.type ~ 'cycl' then 6 else 5 end;
    end if;
    insert into public.workouts as t values (w.id, d, w.start_at, w.end_at, w.type, w.duration_s, w.kcal, w.dist, w.hr,
      eff, w.duration_s/60*eff, w.srcs, w.copies)
    on conflict (id) do update set day=excluded.day, start_at=excluded.start_at, end_at=excluded.end_at, type=excluded.type, duration_s=excluded.duration_s,
      kcal=excluded.kcal, distance_m=excluded.distance_m, avg_hr=excluded.avg_hr, effort=excluded.effort, load=excluded.load, sources=excluded.sources, copies=excluded.copies
      where to_jsonb(t) is distinct from to_jsonb(excluded);
  end loop;
end $$;

-- One signal against your own previous 30 days. dir=1: higher is better, -1: lower is better.
create function private.signal(p_key text, p_label text, p_metric text, p_day date, p_val double precision, p_dir int,
                               p_floor_abs double precision, p_floor_pct double precision, p_weight double precision, p_unit text)
returns jsonb language plpgsql stable set search_path='' as $$
declare m double precision; sd double precision; cnt int; z double precision; sub double precision;
begin
  select avg(value), stddev_samp(value), count(*) into m, sd, cnt from public.daily where metric=p_metric and day between p_day-30 and p_day-1;
  sd := greatest(coalesce(sd,0), p_floor_abs, p_floor_pct*coalesce(m,0));
  if p_val is not null and cnt >= 14 then
    z := p_dir*(p_val-m)/sd;
    sub := least(100, greatest(5, 75 + (case when z>0 then 15 else 20 end)*z));
  end if;
  return jsonb_build_object('key',p_key,'label',p_label,'metric',p_metric,'value',p_val,'normal',m,'spread',case when cnt>=2 then sd end,'days',cnt,
    'z',round(z::numeric,2),'points',round(sub::numeric,1),'weight',p_weight,'unit',p_unit,
    'bad', coalesce(z <= -1.5, false) or (p_key='sleep' and coalesce(p_val < 5, false)));
end $$;

create function private.compute_score(d date, forecast boolean) returns jsonb language plpgsql stable set search_path='' as $$
declare
  sl double precision; hv double precision; hr double precision; hm text := 'resting_hr'; hvm text := 'hrv';
  c jsonb[]; x jsonb; ld jsonb; acute double precision; chronic double precision; cover int; ratio double precision; sub double precision;
  wsum double precision := 0; tot double precision := 0; bads int; raw int; sc int; cap int; cap_why text; ready int; st text; have int; best jsonb; missing text[];
begin
  if (select count(*) from public.daily where metric='hrv' and day between d-30 and d-1) < (select count(*) from public.daily where metric='hrv_rmssd' and day between d-30 and d-1) then hvm := 'hrv_rmssd'; end if;
  -- Resting heart rate if it arrives, otherwise the measured average heart rate during sleep.
  if (select count(*) from public.daily where metric='resting_hr' and day between d-30 and d-1) < 14
     and (select count(*) from public.daily where metric='sleep_hr' and day between d-30 and d-1)
       > (select count(*) from public.daily where metric='resting_hr' and day between d-30 and d-1) then hm := 'sleep_hr'; end if;
  if forecast then
    select case when count(*)>=3 then avg(value) end into sl from public.daily where metric='sleep' and day between d-7 and d-1;
    select avg(value) into hv from public.daily where metric=hvm and day between d-3 and d-1;
    select avg(value) into hr from public.daily where metric=hm and day between d-3 and d-1;
  else
    select value into sl from public.daily where metric='sleep' and day=d;
    select value into hv from public.daily where metric=hvm and day=d;
    select value into hr from public.daily where metric=hm and day=d;
  end if;
  c := array[
    private.signal('sleep','Sleep','sleep',d,sl,1,0.5,0,0.30,'h'),
    private.signal('hrv','HRV',hvm,d,hv,1,2,0.08,0.30,'ms'),
    private.signal('heart',case hm when 'resting_hr' then 'Resting heart rate' else 'Sleeping heart rate' end,hm,d,hr,-1,2,0,0.20,'bpm')];

  -- Training load: average per day over the last 7 days against the last 28, both ending yesterday.
  select d - min(day) into cover from (select min(day) as day from public.daily union all select min(day) from public.workouts) q;
  cover := least(28, coalesce(cover,0));
  select sum(load) filter (where day >= d-7)/7, sum(load)/nullif(cover,0) into acute, chronic from public.workouts where day between d-28 and d-1;
  if cover >= 14 and chronic > 0 then
    acute := coalesce(acute,0);
    ratio := acute/greatest(chronic,40);
    sub := case when ratio<=0.8 then 90 when ratio<=1.3 then 90-(ratio-0.8)*30 when ratio<=1.5 then 75-(ratio-1.3)*125
                when ratio<2 then 50-(ratio-1.5)*60 else 20 end;
  end if;
  ld := jsonb_build_object('key','load','label','Training load','value',round(ratio::numeric,2),'acute',round(acute::numeric),'chronic',round(chronic::numeric),
    'days',cover,'points',round(sub::numeric,1),'weight',0.20,'unit','x','bad',coalesce(ratio>=1.5,false));
  c := c || ld;

  select count(*) filter (where (e->>'days')::int >= 14), count(*) filter (where e->>'points' is not null),
         array_agg(e->>'label') filter (where (e->>'days')::int >= 14 and e->>'value' is null)
    into ready, have, missing from unnest(c[1:3]) e;
  foreach x in array c loop
    if x->>'points' is not null then wsum := wsum + (x->>'weight')::float8; tot := tot + (x->>'weight')::float8*(x->>'points')::float8; end if;
  end loop;
  select count(*) into bads from unnest(c) e where (e->>'bad')::boolean and e->>'points' is not null;
  -- What each signal adds or takes away, measured from the neutral 75.
  c := array(select case when e->>'points' is null then e else e || jsonb_build_object('effect',
         round(((e->>'weight')::float8/wsum*((e->>'points')::float8-75))::numeric,1)) end from unnest(c) with ordinality u(e,o) order by o);

  if ready < 2 then st := 'learning';
  elsif sl is null then st := 'no_sleep';
  elsif have < 2 then st := 'no_data';
  else
    st := 'ok'; raw := round(tot/wsum); sc := raw;
    if bads >= 2 then cap := 30; cap_why := bads||' signals are clearly bad';
    elsif bads = 1 then cap := 45; select (e->>'label')||' is clearly bad' into cap_why from unnest(c) e where (e->>'bad')::boolean and e->>'points' is not null;
    elsif missing is not null then cap := 75; cap_why := array_to_string(missing,' and ')||' has no data'; end if;
    if cap is not null and raw > cap then sc := cap; else cap := null; cap_why := null; end if;
  end if;
  select e into best from unnest(c) e where e->>'effect' is not null order by (e->>'bad')::boolean desc, abs((e->>'effect')::float8) desc limit 1;
  return jsonb_build_object('status',st,'score',sc,'raw',raw,'cap',cap,'cap_why',cap_why,'signals',to_jsonb(c),'missing',to_jsonb(missing),
    'main',best->>'key','learn_days',least(14,(select (e->>'days')::int from unnest(c[1:3]) e order by (e->>'days')::int desc offset 1 limit 1)));
end $$;

create function private.lc(t text) returns text language sql immutable set search_path='' as
$$ select case when t like 'HRV%' then t else lower(left(t,1))||substr(t,2) end $$;

create function private.explain(x jsonb) returns text language sql immutable set search_path='' as $$
  select case when x is null then 'not enough data to name a reason'
    when x->>'key'='load' then case when (x->>'value')::float8>=1.3 then 'training load is up, ' when (x->>'value')::float8<=0.8 then 'training load is light, ' else 'training load is steady, ' end
      || (x->>'value')||'x your 28-day usual'
    else private.lc(x->>'label')||' '||round((x->>'value')::numeric,case x->>'key' when 'sleep' then 1 else 0 end)||' '||(x->>'unit')
      ||' vs your normal '||round((x->>'normal')::numeric,case x->>'key' when 'sleep' then 1 else 0 end) end $$;

create function private.band(s int) returns text language sql immutable set search_path='' as
$$ select case when s>=80 then 'Go hard' when s>=60 then 'Train moderately' when s>=40 then 'Keep it easy' else 'Rest or very light' end $$;

create function private.save_score(d date, k text, p_now timestamptz) returns void language plpgsql set search_path='' as $$
declare j jsonb := private.compute_score(d, k='forecast');
begin
  insert into public.scores as s values (d,k,j->>'status',(j->>'score')::int,j,p_now)
  on conflict (kind,day) do update set status=excluded.status, score=excluded.score, detail=excluded.detail, updated_at=excluded.updated_at
    where (s.status,s.score,s.detail) is distinct from (excluded.status,excluded.score,excluded.detail);
end $$;

-- Rebuilds everything touched by new readings. Returns days handled, or -1 if another run holds the lock.
create function private.process_dirty(lim int, p_now timestamptz default now()) returns int language plpgsql set search_path='' as $$
declare days date[]; lo date; hi date; t date := private.today(p_now); d date;
begin
  if not pg_try_advisory_xact_lock(814201) then return -1; end if;
  with del as (delete from public.dirty_days where day in (select day from public.dirty_days order by day desc limit lim) returning day)
  select array_agg(day), min(day), max(day) into days, lo, hi from del;
  if days is null then return 0; end if;
  perform private.recompute_daily(days, p_now);
  perform private.recompute_workouts(lo, hi, p_now);
  foreach d in array array(select distinct g::date from unnest(days) x, generate_series(x, least(x+30, t), interval '1 day') g) loop
    if exists (select 1 from public.daily where day = d) then perform private.save_score(d,'final',p_now); end if;
  end loop;
  perform private.save_score(t+1,'forecast',p_now);
  return cardinality(days);
end $$;
