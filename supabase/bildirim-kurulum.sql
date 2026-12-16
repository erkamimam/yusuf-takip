-- Yusuf Takip: uygulama kapaliyken uyku bildirimi
-- Supabase > SQL Editor'de bir kez calistirin. Tekrar calistirmak zarar vermez.
-- Mevcut kayitlara dokunmaz; yalnizca iki yeni tablo ve bir zamanlayici ekler.

create extension if not exists pg_cron;
create extension if not exists pg_net;

-- Bildirim anahtarlari: yalnizca sunucu okuyabilir
create table if not exists public.yusuf_push_config (
  id int primary key default 1 check (id = 1),
  public_key text,
  private_jwk jsonb,
  cron_secret text not null default replace(gen_random_uuid()::text || gen_random_uuid()::text, '-', '')
);
insert into public.yusuf_push_config (id) values (1) on conflict do nothing;

-- Bildirimi acan telefonlar
create table if not exists public.yusuf_push_subs (
  endpoint text primary key,
  p256dh text not null,
  auth text not null,
  user_id uuid not null references auth.users (id) on delete cascade,
  last_wake_ts bigint,
  created_at timestamptz not null default now()
);

alter table public.yusuf_push_config enable row level security;
alter table public.yusuf_push_subs enable row level security;
revoke all on public.yusuf_push_config, public.yusuf_push_subs from public, anon, authenticated;
grant select, insert, update, delete on public.yusuf_push_config, public.yusuf_push_subs to service_role;
grant select on public.yusuf_state to service_role;

-- Dakikada bir denetle (bildirimi acan telefon yoksa istek gonderilmez)
select cron.schedule('yusuf-uyku-bildirimi', '* * * * *', $$
  select net.http_post(
    url := 'https://mgkplqxwmnvhikymvcrn.supabase.co/functions/v1/yusuf-push',
    headers := jsonb_build_object('Content-Type', 'application/json', 'x-cron-secret', cron_secret),
    body := '{}'::jsonb,
    timeout_milliseconds := 20000
  )
  from public.yusuf_push_config
  where exists (select 1 from public.yusuf_push_subs);
$$);

-- Zamanlayici gunlugu birikmesin
select cron.schedule('yusuf-bildirim-temizlik', '15 3 * * *', $$
  delete from cron.job_run_details
  where end_time < now() - interval '3 days'
    and jobid in (select jobid from cron.job where jobname like 'yusuf-%');
$$);

select 'Kurulum tamam' as sonuc, count(*) as zamanlayici_sayisi from cron.job where jobname like 'yusuf-%';
