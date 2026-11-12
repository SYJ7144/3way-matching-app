-- Supabase → SQL Editor 에 붙여 넣고 Run 한 번 실행하세요.

-- 1) 건 테이블: status 는 동시 처리 잠금용으로 따로, 나머지는 data(jsonb)에
create table if not exists public.cases (
  id          text primary key,
  status      text not null default 'draft',
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now(),
  data        jsonb not null default '{}'::jsonb,
  raw         jsonb
);
create index if not exists cases_status_idx on public.cases (status);
create index if not exists cases_created_idx on public.cases (created_at desc);

-- 브라우저(anon 키)로는 못 읽게 RLS 를 켜고 정책은 두지 않습니다. 서버는 service_role 키로 접근합니다.
alter table public.cases enable row level security;

-- 2) 서류 저장 버킷 (비공개, 파일당 30MB)
insert into storage.buckets (id, name, public, file_size_limit)
values ('wembanyama', 'wembanyama', false, 31457280)
on conflict (id) do nothing;
