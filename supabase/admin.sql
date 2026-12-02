-- 관리자 등록: 배포한 사이트 주소 뒤에 #whoami 를 붙여 열면 화면 아래에 "내 사용자 ID"가 보입니다.
-- 그 값을 아래 따옴표 안에 넣고 SQL Editor에서 실행하세요. (같은 브라우저에서 계속 접속해야 같은 ID가 유지됩니다)
insert into public.app_admins (user_id) values ('여기에-내-사용자-ID') on conflict do nothing;

-- 관리자 해제
-- delete from public.app_admins where user_id = '여기에-사용자-ID';
