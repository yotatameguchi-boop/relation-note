-- データ管理の改善（無料プランの範囲）
--   1. 運営者のアクセス記録（operator_access_logs）。組織の管理者が自分の組織分を読める
--   2. 人物の「完全に削除」（purge_person）。回答原文・メール送信記録・操作履歴の氏名まで消す
--   3. CSV出力ファイルを24時間で自動削除（ワーカーが消す）
--   4. バックアップの実行記録（backup_runs）と、監視（ops_health）での鮮度確認

-- ------------------------------------------------------------
-- 1. 運営者のアクセス記録
-- ------------------------------------------------------------
-- 運営者（当社）がサービスロールの鍵や Supabase の管理画面で組織のデータに触れたときの記録。
-- 書き込みは log_operator_access() だけ。サービスロールからも更新・削除はできない（追記のみ）。
create table public.operator_access_logs (
  id bigint generated always as identity primary key,
  organization_id uuid references public.organizations(id) on delete cascade,  -- null は組織をまたぐ作業（バックアップなど）
  operator text not null check (char_length(operator) between 1 and 100),
  action text not null check (action in ('view', 'change', 'mfa_reset', 'feature', 'backup', 'restore_test', 'other')),
  reason text not null check (char_length(btrim(reason)) between 5 and 500),
  ticket text check (char_length(ticket) <= 200),
  detail jsonb not null default '{}',
  created_at timestamptz not null default now()
);
create index operator_access_logs_org_idx on public.operator_access_logs(organization_id, created_at desc);

alter table public.operator_access_logs enable row level security;
create policy operator_access_read on public.operator_access_logs for select to authenticated
  using (organization_id is not null and public.has_role(organization_id, 'admin'));
revoke all on public.operator_access_logs from public, anon, authenticated, service_role;
grant select on public.operator_access_logs to authenticated;

create or replace function public.log_operator_access(
  p_org uuid, p_operator text, p_action text, p_reason text, p_ticket text default null, p_detail jsonb default '{}'
) returns bigint
language plpgsql security definer set search_path = public, extensions as $$
declare new_id bigint;
begin
  if p_org is not null and not exists (select 1 from public.organizations where id = p_org) then
    raise exception 'not_found' using errcode = 'P0002';
  end if;
  insert into public.operator_access_logs (organization_id, operator, action, reason, ticket, detail)
    values (p_org, btrim(p_operator), p_action, btrim(p_reason), nullif(btrim(coalesce(p_ticket, '')), ''), coalesce(p_detail, '{}'))
    returning id into new_id;
  return new_id;
end $$;
revoke execute on function public.log_operator_access(uuid, text, text, text, text, jsonb) from public, anon, authenticated;
grant execute on function public.log_operator_access(uuid, text, text, text, text, jsonb) to service_role;

-- ------------------------------------------------------------
-- 2. 人物の「完全に削除」
-- ------------------------------------------------------------
-- 通常の削除（people の行を消す）に加えて、次も消す・匿名化する。
--   ・回答原文（form_submissions）：この人物（と統合で取り込んだ人物）に紐づくもの、
--     および紐づけ前・確認待ちの回答のうち、メールの項目がこの人物のアドレスと完全に一致するもの
--     （本人と特定できない回答は自動では消さない）
--   ・確認待ち回答の候補からこの人物を外す
--   ・メール送信記録（email_recipients）：宛先と名前を匿名化（送信件数の集計は残す）
--   ・操作履歴（audit_logs）：この人物に関する記録から氏名を消す（操作の事実は残す）
-- 統合前の記録・連絡先・メモ・参加履歴・共有の版は、人物の削除と一緒に消える（外部キーの cascade）。
-- 配信停止リスト（email_optouts）のアドレスは、再登録されたときに誤って送らないために残す。
-- 回答ごとに「受付時にメールとして扱っていた項目名」を残す。対応づけは後から変えられるので、未紐付けの回答が誰のものかは
-- 今の対応づけではなくこの記録で判断する（項目の用途を入れ替えたあとに、別人の回答を消さないため）。
--   null：受付時の対応づけが分からない（この記録を始める前の回答、対応づけが未設定のまま保留中の回答）。自動では削除しない
--   {}  ：対応づけはあったが、メールの項目はなかった
alter table public.form_submissions add column email_fields text[];

-- 回答原文のうち、その対応づけで「メール」になる項目名
create or replace function public.raw_email_fields(raw jsonb, mapping jsonb) returns text[]
language sql immutable set search_path = public, extensions as $$
  select coalesce(array_agg(k order by k), '{}')
  from jsonb_object_keys(case when jsonb_typeof(raw) = 'object' then raw else '{}'::jsonb end) k
  where mapping ->> k = 'email'
$$;

create or replace function public.trg_submission_email_fields() returns trigger
language plpgsql security definer set search_path = public, extensions as $$
declare m jsonb;
begin
  if tg_op = 'UPDATE' then
    if old.status <> 'pending' and new.status = 'pending' then
      -- 「項目対応を直した後に再処理する」：今の対応づけで処理し直すので、記録も取り直す
      new.email_fields := null;
    end if;
    -- 保留中だった回答は、処理に使った対応づけを記録する。記録済み・処理済みのものは変えない
    if not (old.status = 'pending' and new.status <> 'pending' and new.email_fields is null) then return new; end if;
  end if;
  select field_mapping into m from public.form_connections where id = new.connection_id;
  new.email_fields := case
    when exists (select 1 from jsonb_each_text(coalesce(m, '{}')) x where x.value in ('email', 'full_name'))
      then public.raw_email_fields(new.raw, m) end;
  return new;
end $$;
create trigger form_submissions_email_fields before insert or update of status on public.form_submissions
  for each row execute function public.trg_submission_email_fields();

-- 過去の対応づけが誤りだったときの訂正（管理者が画面で明示したときだけ）。未紐付けの過去の回答を、今の対応づけで扱うようにする。
-- 今の対応づけに項目名がないもの（質問名の変更など）は、受付時の記録を残す。dry_run なら変わる件数だけを返す
create or replace function public.correct_past_email_fields(conn uuid, dry_run boolean default false) returns integer
language plpgsql security definer set search_path = public, extensions as $$
declare
  c public.form_connections;
  ids uuid[];
begin
  select * into c from public.form_connections where id = conn;
  if c.id is null then raise exception 'not_found' using errcode = 'P0002'; end if;
  perform public.require_role(c.organization_id, 'admin');
  with t as (
    select s.id, s.email_fields, (
      select coalesce(array_agg(k order by k), '{}') from (
        select unnest(public.raw_email_fields(s.raw, c.field_mapping)) k
        union
        select f from unnest(s.email_fields) f where not c.field_mapping ? f) x) as fixed
    from public.form_submissions s
    where s.connection_id = conn and s.person_id is null and s.status <> 'pending'
  ), changed as (
    select id, fixed from t where coalesce(email_fields, '{}') <> fixed
  ), upd as (
    update public.form_submissions s set email_fields = changed.fixed from changed where s.id = changed.id and not dry_run returning s.id
  )
  select coalesce(array_agg(id), '{}') into ids from changed;
  if not dry_run then
    perform public.audit(c.organization_id, 'form.correct_email_fields', 'form_connection', conn::text, jsonb_build_object('submissions', cardinality(ids)));
  end if;
  return cardinality(ids);
end $$;
revoke execute on function public.correct_past_email_fields(uuid, boolean) from public, anon;
grant execute on function public.correct_past_email_fields(uuid, boolean) to authenticated;

-- 未紐付けの回答が、指定したメールアドレスのどれかの本人のものか。受付時にメールとして扱っていた項目（fields）だけを、
-- 小文字・前後の空白なしで完全一致させる。自由記述などに書かれたアドレスや部分一致（ann@ と joann@）では本人とみなさない。
-- fields に null（受付時の対応づけが分からない）を渡すと false
create or replace function public.submission_has_email(raw jsonb, fields text[], emails text[]) returns boolean
language sql immutable set search_path = public, extensions as $$
  select fields is not null and exists (select 1 from unnest(fields) f where lower(btrim(raw ->> f)) = any(emails))
$$;

-- 完全な削除のあとに残る未紐付けの回答のうち、どれかの項目が本人のアドレスと一致するものの件数。
-- 本人のものと判断できないため自動では消さず、件数だけを知らせる
create or replace function public.count_unconfirmed_submissions(org uuid, emails text[]) returns integer
language sql stable security definer set search_path = public, extensions as $$
  select count(*)::int from public.form_submissions s
  where cardinality(emails) > 0 and s.organization_id = org and s.person_id is null and exists (
    select 1 from jsonb_each_text(case when jsonb_typeof(s.raw) = 'object' then s.raw else '{}'::jsonb end) f
    where lower(btrim(f.value)) = any(emails))
$$;
revoke execute on function public.raw_email_fields(jsonb, jsonb), public.submission_has_email(jsonb, text[], text[]),
  public.count_unconfirmed_submissions(uuid, text[]), public.trg_submission_email_fields() from public, anon, authenticated;

create or replace function public.purge_person(org uuid, person uuid) returns jsonb
language plpgsql security definer set search_path = public, extensions as $$
declare
  merged uuid[];
  ids text[];
  emails text[];
  n_sub int;
  n_mail int;
  n_audit int;
  n_unc int;
begin
  perform public.require_role(org, 'admin');
  if not exists (select 1 from public.people where organization_id = org and id = person) then
    raise exception 'not_found' using errcode = 'P0002';
  end if;

  select coalesce(array_agg(merged_person_id), '{}') into merged
    from public.person_merge_history where organization_id = org and kept_person_id = person;
  ids := array[person::text] || merged::text[];

  -- この人物と、統合で取り込んだ人物のメールアドレス（照合用。小文字・前後の空白なし）
  select coalesce(array_agg(distinct e), '{}') into emails from (
    select lower(btrim(value)) e from public.person_contacts
      where organization_id = org and person_id = person and kind = 'email'
    union
    select lower(btrim(c->>'value')) from public.person_merge_history h,
      jsonb_array_elements(coalesce(h.merged_snapshot->'contacts', '[]')) c
      where h.organization_id = org and h.kept_person_id = person and c->>'kind' = 'email'
  ) s where char_length(e) >= 5;

  delete from public.form_submissions s
    where s.organization_id = org
      and (s.person_id = person or s.person_id = any(merged)
           or (s.person_id is null and public.submission_has_email(s.raw, s.email_fields, emails)));
  get diagnostics n_sub = row_count;
  n_unc := public.count_unconfirmed_submissions(org, emails);

  update public.form_submissions set candidate_person_ids = array_remove(candidate_person_ids, person)
    where organization_id = org and person = any(candidate_person_ids);

  update public.email_recipients
    set email = 'deleted-' || id::text || '@invalid.invalid', name = null
    where organization_id = org and (person_id = person or lower(email) = any(emails));
  get diagnostics n_mail = row_count;

  delete from public.people where organization_id = org and id = person;

  -- 削除の記録（trg_audit_person_delete が書いたものを含む）から氏名を消す
  update public.audit_logs
    set detail = detail - 'name' - 'merged_name'
    where organization_id = org
      and (target_id = any(ids) or detail->>'merged_person_id' = any(ids))
      and (detail ? 'name' or detail ? 'merged_name');
  get diagnostics n_audit = row_count;

  perform public.audit(org, 'person.purge', 'person', person::text,
    jsonb_build_object('submissions', n_sub, 'email_records', n_mail, 'merged_people', cardinality(merged), 'audit_scrubbed', n_audit, 'unconfirmed_submissions', n_unc));
  return jsonb_build_object('submissions', n_sub, 'email_records', n_mail, 'merged_people', cardinality(merged), 'audit_scrubbed', n_audit, 'unconfirmed_submissions', n_unc);
end $$;
revoke execute on function public.purge_person(uuid, uuid) from public, anon;
grant execute on function public.purge_person(uuid, uuid) to authenticated;

-- ------------------------------------------------------------
-- 3. CSV出力ファイルの自動削除（24時間）
-- ------------------------------------------------------------
-- ワーカーが一覧を受け取り、ファイルを消してから removed を記録する。
create or replace function public.worker_expired_exports(max_rows int default 100)
returns table (job_id uuid, path text)
language sql stable security definer set search_path = public, extensions as $$
  select id, result->>'path' from public.jobs
  where kind = 'export_people' and status = 'succeeded'
    and result ? 'path' and finished_at < now() - interval '24 hours'
  order by finished_at
  limit greatest(1, least(max_rows, 500))
$$;

create or replace function public.worker_mark_export_removed(job uuid) returns void
language sql security definer set search_path = public, extensions as $$
  update public.jobs set result = (result - 'path') || jsonb_build_object('removed_at', now())
  where id = job and kind = 'export_people';
$$;

do $$
declare f text;
begin
  foreach f in array array['worker_expired_exports(int)', 'worker_mark_export_removed(uuid)'] loop
    execute format('revoke execute on function public.%s from public, anon, authenticated', f);
    execute format('grant execute on function public.%s to service_role', f);
  end loop;
end $$;

-- ------------------------------------------------------------
-- 4. バックアップの実行記録と監視
-- ------------------------------------------------------------
-- scripts/backup.sh が成功したときに記録する（個人情報は含めない。時刻・大きさ・ハッシュだけ）
create table public.backup_runs (
  id bigint generated always as identity primary key,
  finished_at timestamptz not null default now(),
  size_bytes bigint not null check (size_bytes >= 0),
  sha256 text not null check (sha256 ~ '^[0-9a-f]{64}$'),
  encrypted boolean not null,
  copies integer not null default 1 check (copies between 1 and 10),
  host text check (char_length(host) <= 100)
);
alter table public.backup_runs enable row level security;   -- ポリシーなし：利用者からは見えない
revoke all on public.backup_runs from public, anon, authenticated;

create or replace function public.record_backup(p_size bigint, p_sha256 text, p_encrypted boolean, p_copies int, p_host text)
returns void language sql security definer set search_path = public, extensions as $$
  insert into public.backup_runs (size_bytes, sha256, encrypted, copies, host) values (p_size, p_sha256, p_encrypted, p_copies, left(p_host, 100));
  delete from public.backup_runs where finished_at < now() - interval '1 year';
$$;
revoke execute on function public.record_backup(bigint, text, boolean, int, text) from public, anon, authenticated;
grant execute on function public.record_backup(bigint, text, boolean, int, text) to service_role;

create or replace function public.ops_health() returns jsonb
language plpgsql stable security definer set search_path = public, extensions, pgmq, cron as $$
declare
  last_beat timestamptz;
  q_len bigint;
  q_oldest timestamptz;
  b public.backup_runs;
begin
  select max(ran_at) into last_beat from public.worker_heartbeats;
  select count(*), min(enqueued_at) into q_len, q_oldest from pgmq.q_jobs where vt <= now() + interval '1 hour';
  select * into b from public.backup_runs order by finished_at desc limit 1;
  return jsonb_build_object(
    'checked_at', now(),
    'worker_last_run', last_beat,
    'worker_minutes_since_run', round(extract(epoch from now() - coalesce(last_beat, '-infinity'::timestamptz)) / 60),
    'queue_length', q_len,
    'queue_oldest_minutes', round(coalesce(extract(epoch from now() - q_oldest) / 60, 0)),
    'jobs_dead_24h', (select count(*) from public.jobs where status = 'dead' and finished_at > now() - interval '24 hours'),
    'jobs_running_stuck', (select count(*) from public.jobs where status = 'running' and locked_until < now() - interval '15 minutes'),
    'cron_failures_1h', (select count(*) from cron.job_run_details where status = 'failed' and start_time > now() - interval '1 hour'),
    'emails_failed_24h', (select count(*) from public.email_recipients where status in ('failed', 'unknown') and claimed_at > now() - interval '24 hours'),
    'connectors_in_error', (select count(*) from public.form_connections where last_sync_status in ('error', 'reauth_required')),
    'exports_pending_removal', (select count(*) from public.jobs where kind = 'export_people' and status = 'succeeded'
                                 and result ? 'path' and finished_at < now() - interval '25 hours'),
    'backup_last_at', b.finished_at,
    'backup_hours_since', case when b.id is null then null else round(extract(epoch from now() - b.finished_at) / 3600) end,
    'backup_encrypted', b.encrypted,
    'orgs', jsonb_build_object(
      'active', (select count(*) from public.organizations where status = 'active'),
      'suspended', (select count(*) from public.organizations where status = 'suspended'),
      'past_due', (select count(*) from public.organizations where subscription_status = 'past_due')),
    'db_size_mb', round(pg_database_size(current_database()) / 1024.0 / 1024.0)
  );
end $$;
revoke execute on function public.ops_health() from public, anon, authenticated;
grant execute on function public.ops_health() to service_role;

-- 運営者のアクセス記録も操作履歴と同じく3年で消す
select cron.schedule('npo-crm-purge-history', '30 16 * * *', $$
  delete from pgmq.a_jobs where archived_at < now() - interval '90 days';
  delete from public.job_attempts where started_at < now() - interval '90 days';
  delete from public.audit_logs where created_at < now() - interval '3 years';
  delete from public.operator_access_logs where created_at < now() - interval '3 years';
$$);
