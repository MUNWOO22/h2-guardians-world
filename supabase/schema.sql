-- H2 가디언즈 3D 월드 - Supabase 스키마
-- ※ h2-guardians-world 프로젝트에는 이미 적용되어 있습니다. 새 프로젝트를 만들 때만 SQL Editor로 1회 실행하세요.
-- 저장 구조
--   players/{uid}            공개 캐릭터 카드(닉네임·히어로·안전모·조끼·점수·미션)  : 본인만 쓰기, 관리자 초기화 가능
--   chat/{uid}               본인 최근 채팅 30개                                    : 본인만 쓰기, 관리자 정리 가능
--   admin/settings           공지·채팅 제한 목록                                   : 관리자만 쓰기
--   data/users/{uid}/...     개인 진행 기록(배지·방문 구역)                         : 본인만 읽기·쓰기

create table if not exists public.app_admins (
  user_id uuid primary key references auth.users(id) on delete cascade,
  created_at timestamptz not null default now()
);

create table if not exists public.docs (
  path text primary key check (path ~ '^[A-Za-z0-9_\-.~:@+]+(/[A-Za-z0-9_\-.~:@+]+)+$' and length(path) <= 300),
  data jsonb not null check (octet_length(data::text) <= 20000),
  owner uuid default auth.uid(),
  updated_at timestamptz not null default now()
);

alter table public.app_admins enable row level security;
alter table public.docs enable row level security;

-- 권한 확인 함수는 API에 노출되지 않는 private 스키마에 둡니다
create schema if not exists private;
revoke all on schema private from public, anon;
grant usage on schema private to authenticated;
create or replace function private.is_admin() returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from public.app_admins where user_id = auth.uid());
$$;
revoke all on function private.is_admin() from public, anon;
grant execute on function private.is_admin() to authenticated;

-- 관리자 목록: 본인 행만 조회 (등록은 SQL Editor에서만)
drop policy if exists "admins read self" on public.app_admins;
create policy "admins read self" on public.app_admins for select to authenticated using (user_id = auth.uid());

-- 읽기: 개인 기록(data/users/...)은 본인만, 나머지는 로그인(익명 포함)한 사람 모두
drop policy if exists "docs read" on public.docs;
create policy "docs read" on public.docs for select to authenticated using (
  path not like 'data/users/%'
  or path like 'data/users/' || auth.uid()::text || '/%'
);

-- 쓰기 허용 경로
create or replace function private.can_write_doc(p text) returns boolean
language sql stable security definer set search_path = public as $$
  select
    p = 'players/' || auth.uid()::text
    or p = 'chat/' || auth.uid()::text
    or p like 'data/users/' || auth.uid()::text || '/%'
    or (private.is_admin() and (p like 'players/%' or p like 'chat/%' or p like 'admin/%'));
$$;
revoke all on function private.can_write_doc(text) from public, anon;
grant execute on function private.can_write_doc(text) to authenticated;

drop policy if exists "docs insert" on public.docs;
create policy "docs insert" on public.docs for insert to authenticated with check (private.can_write_doc(path));
drop policy if exists "docs update" on public.docs;
create policy "docs update" on public.docs for update to authenticated using (private.can_write_doc(path)) with check (private.can_write_doc(path));
drop policy if exists "docs delete" on public.docs;
create policy "docs delete" on public.docs for delete to authenticated using (private.can_write_doc(path));

revoke all on public.app_admins from anon;
grant select, insert, update, delete on public.docs to authenticated;
grant select on public.app_admins to authenticated;

-- 실시간 알림 보완: 새로고침 직후 실시간 연결이 공개(anon) 키로 붙어도 공유 문서 변경 알림을 받도록
-- 공유 문서(캐릭터 카드·채팅·공지)만 anon 읽기 허용. 개인 기록(data/users/...)은 계속 본인만.
grant select on public.docs to anon;
drop policy if exists "docs read shared (anon)" on public.docs;
create policy "docs read shared (anon)" on public.docs for select to anon using (path not like 'data/users/%');

-- 실시간 변경 알림
alter publication supabase_realtime add table public.docs;
