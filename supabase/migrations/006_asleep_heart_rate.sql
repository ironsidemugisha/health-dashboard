-- Real Hume data showed naps: heart rate between a night and a nap was counted as sleeping heart rate.
create or replace function private.recompute_daily(days date[], p_now timestamptz) returns void language plpgsql set search_path='' as $$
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

  -- Heart rate only while asleep, so the hours between a night and a nap are left out.
  insert into public.candidates (day, metric, source, origin, value, n)
  select a.d, 'sleep_hr', h.source, 'live', avg(h.bpm), count(*)
  from (select private.wake_day(end_at) d, source, range_agg(tstzrange(start_at,end_at)) r from public.raw_samples
        where type='HKCategoryTypeIdentifierSleepAnalysis' and category in (1,3,4,5) and end_at > start_at and end_at >= lo and end_at < hi
          and private.wake_day(end_at) = any(hr_days) group by 1,2) a
  join public.raw_hr h on h.source = a.source and h.t between lower(a.r) and upper(a.r) and h.t <@ a.r
  group by a.d, h.source having count(*) >= 10;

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

-- Rebuild the days already loaded.
insert into public.dirty_days (day) select distinct day from public.daily where metric='sleep_hr' on conflict do nothing;
