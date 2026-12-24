create extension if not exists pg_cron;
create extension if not exists pg_net;
insert into private.config values ('cron_secret', encode(extensions.gen_random_bytes(32),'hex')) on conflict do nothing;
insert into private.config values ('app_url','https://tgdvnlifhrzsntlrndnt.supabase.co/functions/v1/app') on conflict do nothing;
select cron.schedule('tick','*/2 * * * *','select private.tick()');
select cron.schedule('nightly','17 7 * * *','select private.nightly()');
