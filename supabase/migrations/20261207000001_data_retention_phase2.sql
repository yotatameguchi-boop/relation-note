-- データ管理の改善（第2弾・無料プランの範囲）
--   1. 要配慮個人情報の項目：値を別の表に分け、権限「要配慮情報の閲覧」を持つ人だけが読み書きできる
--   2. 本人1人分のデータの出力（開示請求への対応）
--   3. 人物の保存期間：最後の接点から一定期間たった人物を自動で完全削除（組織が設定した場合だけ）
--   4. 停止中の組織の自動削除：停止から90日。30日前・7日前に予告（画面とメール）してから削除する

-- ------------------------------------------------------------
-- 1. 要配慮個人情報の項目
-- ------------------------------------------------------------
alter table public.memberships drop constraint memberships_permissions_check;
alter table public.memberships add constraint memberships_permissions_check check (
  permissions <@ array['bulk_export', 'bulk_delete', 'merge_people', 'manage_permissions', 'manage_sharing', 'view_shared', 'bulk_email', 'view_sensitive']::text[]
);
create or replace function public.default_permissions(r public.org_role) returns text[]
language sql immutable as $$
  select case r
    when 'owner' then array['bulk_export', 'bulk_delete', 'merge_people', 'manage_permissions', 'manage_sharing', 'view_shared', 'bulk_email', 'view_sensitive']
    when 'admin' then array['bulk_export', 'merge_people']
    else array[]::text[]
  end
$$;

-- 要配慮の項目は人物のみ。作成時に要配慮にできる（値がまだないため）。あとからの切り替えは set_custom_field_sensitive で値ごと移す
alter table public.custom_field_definitions add column sensitive boolean not null default false;
alter table public.custom_field_definitions add constraint custom_field_definitions_sensitive_person check (not sensitive or entity = 'person');

create table public.person_sensitive_fields (
  organization_id uuid not null,
  person_id uuid not null,
  vals jsonb not null default '{}',
  updated_at timestamptz not null default now(),
  primary key (organization_id, person_id),
  foreign key (organization_id, person_id) references public.people(organization_id, id) on delete cascade
);
alter table public.person_sensitive_fields enable row level security;
create policy person_sensitive_read on public.person_sensitive_fields for select to authenticated
  using (public.has_perm(organization_id, 'view_sensitive'));
revoke all on public.person_sensitive_fields from public, anon, authenticated;
grant select on public.person_sensitive_fields to authenticated;

-- jsonb のうち、要配慮の項目だけを取り出す
create or replace function public.sensitive_part(org uuid, vals jsonb) returns jsonb
language sql stable security definer set search_path = public, extensions as $$
  select coalesce(jsonb_object_agg(e.key, e.value), '{}') from jsonb_each(coalesce(vals, '{}')) e
  where exists (select 1 from public.custom_field_definitions d
                where d.organization_id = org and d.entity = 'person' and d.key = e.key and d.sensitive)
$$;
revoke execute on function public.sensitive_part(uuid, jsonb) from public, anon, authenticated;

create or replace function public.set_custom_fields(p_entity text, record_id uuid, vals jsonb) returns jsonb
language plpgsql security definer set search_path = public, extensions as $$
declare
  org uuid;
  cur jsonb;
  nxt jsonb;
  sens jsonb;
  scur jsonb;
begin
  if p_entity = 'person' then
    select organization_id, custom_fields into org, cur from public.people where id = record_id;
  elsif p_entity = 'company' then
    select organization_id, custom_fields into org, cur from public.companies where id = record_id;
  else
    raise exception 'invalid_entity';
  end if;
  if org is null then raise exception 'not_found'; end if;
  perform public.require_role(org, 'editor');
  if p_entity = 'person' then
    sens := public.sensitive_part(org, vals);
    if sens <> '{}'::jsonb then
      perform public.require_perm(org, 'view_sensitive');
      select s.vals into scur from public.person_sensitive_fields s where s.organization_id = org and s.person_id = record_id;
      insert into public.person_sensitive_fields (organization_id, person_id, vals, updated_at)
        values (org, record_id, public.validate_custom_fields(org, 'person', sens, coalesce(scur, '{}')), now())
        on conflict (organization_id, person_id) do update set vals = excluded.vals, updated_at = now();
      vals := vals - array(select jsonb_object_keys(sens));
    end if;
  end if;
  nxt := public.validate_custom_fields(org, p_entity, vals, cur);
  if p_entity = 'person' then
    update public.people set custom_fields = nxt where id = record_id;
  else
    update public.companies set custom_fields = nxt where id = record_id;
  end if;
  return nxt;
end $$;

-- フォームの回答から項目に入れるとき、要配慮の項目は別の表へ（既にある値は上書きしない）
create or replace function public.trg_apply_custom_from_submission() returns trigger
language plpgsql security definer set search_path = public, extensions as $$
declare
  c public.form_connections;
  m jsonb;
  cur jsonb;
  add jsonb := '{}';
  sadd jsonb;
  k text;
begin
  if new.person_id is null or new.status not in ('linked', 'created') or (old.person_id is not distinct from new.person_id and old.status = new.status) then
    return null;
  end if;
  select * into c from public.form_connections where id = new.connection_id;
  m := public.map_submission(new.raw, c.field_mapping) -> 'custom';
  if m is null or m = '{}'::jsonb then return null; end if;
  select custom_fields into cur from public.people where id = new.person_id;
  for k in select jsonb_object_keys(m) loop
    if not (cur ? k) then
      begin
        add := add || public.validate_custom_fields(new.organization_id, 'person', jsonb_build_object(k, m -> k), '{}');
      exception when others then
        null;
      end;
    end if;
  end loop;
  sadd := public.sensitive_part(new.organization_id, add);
  if sadd <> '{}'::jsonb then
    insert into public.person_sensitive_fields (organization_id, person_id, vals, updated_at)
      values (new.organization_id, new.person_id, sadd, now())
      on conflict (organization_id, person_id) do update set vals = excluded.vals || public.person_sensitive_fields.vals, updated_at = now();
    add := add - array(select jsonb_object_keys(sadd));
  end if;
  if add <> '{}'::jsonb then
    update public.people set custom_fields = add || custom_fields where id = new.person_id;
  end if;
  return null;
end $$;

-- 統合：統合で消える人物の要配慮の値を、残る人物へ（残る人物の値を優先）
create or replace function public.trg_merge_sensitive() returns trigger
language plpgsql security definer set search_path = public, extensions as $$
begin
  insert into public.person_sensitive_fields (organization_id, person_id, vals, updated_at)
    select new.organization_id, new.kept_person_id, s.vals, now() from public.person_sensitive_fields s
    where s.organization_id = new.organization_id and s.person_id = new.merged_person_id
    on conflict (organization_id, person_id) do update set vals = excluded.vals || public.person_sensitive_fields.vals, updated_at = now();
  return null;
end $$;
create trigger person_merge_history_sensitive after insert on public.person_merge_history
  for each row execute function public.trg_merge_sensitive();

-- 項目を要配慮にする／戻す。値をまとめて移す。どちらの向きも管理者かつ「要配慮情報の閲覧」の権限が必要
create or replace function public.set_custom_field_sensitive(def uuid, on_off boolean) returns void
language plpgsql security definer set search_path = public, extensions as $$
declare
  d public.custom_field_definitions;
  n int;
begin
  select * into d from public.custom_field_definitions where id = def;
  if d.id is null or d.entity <> 'person' then raise exception 'not_found' using errcode = 'P0002'; end if;
  perform public.require_role(d.organization_id, 'admin');
  perform public.require_perm(d.organization_id, 'view_sensitive');
  if d.sensitive = on_off then return; end if;
  if on_off then
    insert into public.person_sensitive_fields (organization_id, person_id, vals, updated_at)
      select p.organization_id, p.id, jsonb_build_object(d.key, p.custom_fields -> d.key), now()
      from public.people p where p.organization_id = d.organization_id and p.custom_fields ? d.key
      on conflict (organization_id, person_id) do update set vals = public.person_sensitive_fields.vals || excluded.vals, updated_at = now();
    get diagnostics n = row_count;
    update public.people set custom_fields = custom_fields - d.key where organization_id = d.organization_id and custom_fields ? d.key;
    -- 統合前の記録の写し（組織の全員が読める）からも消す
    update public.person_merge_history
      set merged_snapshot = jsonb_set(merged_snapshot, '{person,custom_fields}', (merged_snapshot #> '{person,custom_fields}') - d.key)
      where organization_id = d.organization_id and (merged_snapshot #> '{person,custom_fields}') ? d.key;
  else
    update public.people p set custom_fields = p.custom_fields || jsonb_build_object(d.key, s.vals -> d.key)
      from public.person_sensitive_fields s
      where s.organization_id = d.organization_id and s.person_id = p.id and p.organization_id = d.organization_id and s.vals ? d.key;
    get diagnostics n = row_count;
    update public.person_sensitive_fields set vals = vals - d.key, updated_at = now()
      where organization_id = d.organization_id and vals ? d.key;
  end if;
  update public.custom_field_definitions set sensitive = on_off where id = def;
  perform public.audit(d.organization_id, 'custom_field.sensitive', 'custom_field', def::text,
    jsonb_build_object('label', d.label, 'sensitive', on_off, 'moved', n));
end $$;
revoke execute on function public.set_custom_field_sensitive(uuid, boolean) from public, anon;
grant execute on function public.set_custom_field_sensitive(uuid, boolean) to authenticated;

-- 一括出力：要配慮の列は、依頼した人に権限があるときだけ入れる（依頼の時点で判定してジョブに残す）
create or replace function public.request_people_export(org uuid, filters jsonb default '{}') returns uuid
language plpgsql security definer set search_path = public, extensions as $$
declare
  jid uuid;
  sens boolean;
begin
  perform public.require_role(org, 'viewer');
  perform public.require_perm(org, 'bulk_export');
  sens := public.has_perm(org, 'view_sensitive');
  jid := public.enqueue_job(org, 'export_people', null, jsonb_build_object('filters', coalesce(filters, '{}'), 'include_sensitive', sens));
  insert into public.usage_records (organization_id, metric, period, quantity, status, idempotency_key, committed_at)
    values (org, 'export', public.current_period(), 1, 'committed', 'export:' || jid, now());
  perform public.audit(org, 'people.export', 'job', jid::text, jsonb_build_object('filters', filters, 'include_sensitive', sens));
  return jid;
end $$;

-- ------------------------------------------------------------
-- 完全な削除の中身を内部用に分ける（保存期間による自動削除と共用）
-- ------------------------------------------------------------
create or replace function public.purge_person_internal(org uuid, person uuid) returns jsonb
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
  if not exists (select 1 from public.people where organization_id = org and id = person) then
    raise exception 'not_found' using errcode = 'P0002';
  end if;
  select coalesce(array_agg(merged_person_id), '{}') into merged
    from public.person_merge_history where organization_id = org and kept_person_id = person;
  ids := array[person::text] || merged::text[];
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
  update public.audit_logs
    set detail = detail - 'name' - 'merged_name'
    where organization_id = org
      and (target_id = any(ids) or detail->>'merged_person_id' = any(ids))
      and (detail ? 'name' or detail ? 'merged_name');
  get diagnostics n_audit = row_count;
  return jsonb_build_object('submissions', n_sub, 'email_records', n_mail, 'merged_people', cardinality(merged), 'audit_scrubbed', n_audit, 'unconfirmed_submissions', n_unc);
end $$;
revoke execute on function public.purge_person_internal(uuid, uuid) from public, anon, authenticated;

create or replace function public.purge_person(org uuid, person uuid) returns jsonb
language plpgsql security definer set search_path = public, extensions as $$
declare r jsonb;
begin
  perform public.require_role(org, 'admin');
  r := public.purge_person_internal(org, person);
  perform public.audit(org, 'person.purge', 'person', person::text, r);
  return r;
end $$;

-- ------------------------------------------------------------
-- 2. 本人1人分のデータの出力（開示請求）
-- ------------------------------------------------------------
-- 管理者のみ。要配慮の項目は「要配慮情報の閲覧」の権限があるときだけ含める。出力したことを操作履歴に残す（氏名は残さない）
create or replace function public.export_person_data(org uuid, person uuid) returns jsonb
language plpgsql security definer set search_path = public, extensions as $$
declare
  p public.people;
  sens boolean;
  emails text[];
  r jsonb;
begin
  perform public.require_role(org, 'admin');
  select * into p from public.people where organization_id = org and id = person;
  if p.id is null then raise exception 'not_found' using errcode = 'P0002'; end if;
  sens := public.has_perm(org, 'view_sensitive');
  select coalesce(array_agg(lower(btrim(value))), '{}') into emails from public.person_contacts
    where organization_id = org and person_id = person and kind = 'email';

  r := jsonb_build_object(
    'exported_at', now(),
    'organization', (select name from public.organizations where id = org),
    'person', jsonb_build_object('氏名', p.full_name, 'ふりがな', p.full_name_kana, '地域', p.region,
      '表示名', p.display_name, '関心', p.interests, 'スキル', p.skills, 'その他の回答項目', p.attributes,
      '参加回数', p.attendance_count, '最終参加日', p.last_attended_at, '初回登録', p.first_seen_at, '更新', p.updated_at),
    'contacts', (select coalesce(jsonb_agg(jsonb_build_object('種類', kind, '値', value, 'ラベル', label, '登録', created_at) order by created_at), '[]')
                 from public.person_contacts where organization_id = org and person_id = person),
    'tags', (select coalesce(jsonb_agg(t.name order by t.name), '[]') from public.person_tags pt
             join public.tags t on t.organization_id = org and t.id = pt.tag_id
             where pt.organization_id = org and pt.person_id = person),
    'custom_fields', (select coalesce(jsonb_object_agg(d.label, p.custom_fields -> d.key), '{}') from public.custom_field_definitions d
                      where d.organization_id = org and d.entity = 'person' and p.custom_fields ? d.key),
    'sensitive_fields', case when sens then
        (select coalesce(jsonb_object_agg(d.label, s.vals -> d.key), '{}') from public.custom_field_definitions d
         join public.person_sensitive_fields s on s.organization_id = org and s.person_id = person
         where d.organization_id = org and d.entity = 'person' and s.vals ? d.key)
      else to_jsonb('（要配慮情報の閲覧の権限がないため含めていません）'::text) end,
    'notes', (select coalesce(jsonb_agg(jsonb_build_object('内容', body, '日時', created_at) order by created_at), '[]')
              from public.person_notes where organization_id = org and person_id = person),
    'participations', (select coalesce(jsonb_agg(jsonb_build_object('イベント', e.title, '開始', e.starts_at, '状態', ep.status, 'メモ', ep.note) order by e.starts_at), '[]')
                       from public.event_participations ep join public.events e on e.organization_id = org and e.id = ep.event_id
                       where ep.organization_id = org and ep.person_id = person),
    'interactions', (select coalesce(jsonb_agg(jsonb_build_object('種類', kind, '方向', direction, '日時', occurred_at, '件名', subject, '内容', body) order by occurred_at), '[]')
                     from public.interactions where organization_id = org and person_id = person),
    'tasks', (select coalesce(jsonb_agg(jsonb_build_object('件名', title, '内容', description, '期限', due_date, '状態', status) order by created_at), '[]')
              from public.tasks where organization_id = org and person_id = person),
    'companies', (select coalesce(jsonb_agg(jsonb_build_object('企業', c.name, '役職', l.title, '部署', l.department)), '[]')
                  from public.person_company_links l join public.companies c on c.organization_id = org and c.id = l.company_id
                  where l.organization_id = org and l.person_id = person),
    'form_submissions', (select coalesce(jsonb_agg(jsonb_build_object('フォーム', fc.name, '受付', s.received_at, '回答', to_jsonb('（回答の内容は書類に含めていません。必要な場合は、管理者が確認して個別にお渡しします）'::text)) order by s.received_at), '[]')
                         from public.form_submissions s join public.form_connections fc on fc.organization_id = org and fc.id = s.connection_id
                         where s.organization_id = org and s.person_id = person),
    'emails', (select coalesce(jsonb_agg(jsonb_build_object('配信', ec.name, '件名', ec.subject, '宛先', r2.email, '状態', r2.status, '送信', r2.sent_at, '開封', r2.opened_at) order by r2.sent_at), '[]')
               from public.email_recipients r2 join public.email_campaigns ec on ec.organization_id = org and ec.id = r2.campaign_id
               where r2.organization_id = org and r2.person_id = person),
    'email_optout', exists (select 1 from public.email_optouts o where o.organization_id = org and o.email = any(emails)),
    'sharing', (select coalesce(jsonb_agg(jsonb_build_object('共有先', o2.name, '目的', a.purpose, '項目', a.allowed_fields, '状態', a.status, '確認日', a.confirmed_at, '期限', a.valid_until)), '[]')
                from public.sharing_authorizations a join public.organizations o2 on o2.id = a.target_organization_id
                where a.organization_id = org and a.person_id = person),
    'merged_records', (select coalesce(jsonb_agg(jsonb_build_object('統合日', h.created_at, '氏名', h.merged_snapshot #>> '{person,full_name}',
                         '連絡先', (select coalesce(jsonb_agg(c->>'value'), '[]') from jsonb_array_elements(coalesce(h.merged_snapshot->'contacts', '[]')) c)) order by h.created_at), '[]')
                       from public.person_merge_history h where h.organization_id = org and h.kept_person_id = person)
  );
  perform public.audit(org, 'person.export_one', 'person', person::text, jsonb_build_object('include_sensitive', sens));
  return r;
end $$;
revoke execute on function public.export_person_data(uuid, uuid) from public, anon;
grant execute on function public.export_person_data(uuid, uuid) to authenticated;

-- ------------------------------------------------------------
-- 3. 人物の保存期間（最後の接点から N 日。組織が設定したときだけ）
-- ------------------------------------------------------------
alter table public.organizations add column people_retention_days integer
  check (people_retention_days is null or people_retention_days between 365 and 3650);

-- 保存期間の変更はオーナーだけ。変更は操作履歴に残す
create or replace function public.set_people_retention(org uuid, days int) returns void
language plpgsql security definer set search_path = public, extensions as $$
declare
  prev int;
begin
  perform public.require_role(org, 'owner');
  if days is not null and days not between 365 and 3650 then raise exception 'invalid_retention_days' using errcode = '22023'; end if;
  select people_retention_days into prev from public.organizations where id = org;
  if prev is not distinct from days then return; end if;
  update public.organizations set people_retention_days = days where id = org;
  perform public.audit(org, 'org.people_retention', 'organization', org::text, jsonb_build_object('from', prev, 'to', days));
end $$;
revoke execute on function public.set_people_retention(uuid, int) from public, anon;
grant execute on function public.set_people_retention(uuid, int) to authenticated;

-- 最後の接点：登録・更新・参加・やりとり・フォームの回答のうち最も新しい日時（メールを送っただけでは接点にしない）
create or replace function public.inactive_people(org uuid, days int, max_rows int default 500) returns setof uuid
language sql stable security definer set search_path = public, extensions as $$
  select p.id from public.people p
  where p.organization_id = org
    and greatest(p.created_at, p.updated_at, coalesce(p.last_attended_at, '-infinity'),
          coalesce((select max(i.occurred_at) from public.interactions i where i.organization_id = org and i.person_id = p.id), '-infinity'),
          coalesce((select max(s.received_at) from public.form_submissions s where s.organization_id = org and s.person_id = p.id), '-infinity'))
        < now() - make_interval(days => days)
  order by p.id
  limit greatest(1, least(max_rows, 100000))
$$;
revoke execute on function public.inactive_people(uuid, int, int) from public, anon, authenticated;

-- 設定画面の確認用：その日数にしたら何人が対象になるか（オーナー・管理者）
create or replace function public.people_retention_preview(org uuid, days int) returns int
language plpgsql stable security definer set search_path = public, extensions as $$
begin
  perform public.require_role(org, 'admin');
  if days is null or days not between 365 and 3650 then return 0; end if;
  return (select count(*) from public.inactive_people(org, days, 100000));
end $$;
revoke execute on function public.people_retention_preview(uuid, int) from public, anon;
grant execute on function public.people_retention_preview(uuid, int) to authenticated;

create or replace function public.purge_inactive_people(per_org int default 500) returns jsonb
language plpgsql security definer set search_path = public, extensions as $$
declare
  o record;
  pid uuid;
  n int;
  unc int;
  total int := 0;
begin
  for o in select id, people_retention_days from public.organizations where people_retention_days is not null and status <> 'cancelled' loop
    n := 0;
    unc := 0;
    for pid in select * from public.inactive_people(o.id, o.people_retention_days, per_org) loop
      unc := unc + (public.purge_person_internal(o.id, pid)->>'unconfirmed_submissions')::int;
      n := n + 1;
    end loop;
    if n > 0 then
      perform public.audit(o.id, 'person.retention_purge', 'person', null, jsonb_build_object('count', n, 'days', o.people_retention_days, 'unconfirmed_submissions', unc));
      total := total + n;
    end if;
  end loop;
  return jsonb_build_object('purged', total);
end $$;
revoke execute on function public.purge_inactive_people(int) from public, anon, authenticated;

-- ------------------------------------------------------------
-- 4. 停止中の組織の自動削除（規約 第8条：停止後90日）
-- ------------------------------------------------------------
alter table public.organizations add column suspended_at timestamptz;
-- 削除を始めた日時。入ったら再開できない（ストレージを消し始めた組織を残さないため）
alter table public.organizations add column purge_started_at timestamptz;
-- Stripe の決済画面を発行してから、結果が確定するまでの保留期限。この間は削除を始めない
alter table public.organizations add column checkout_hold_until timestamptz;

-- 発行した決済画面（Checkout セッション）。完了・失効の通知で閉じる
create table public.org_checkout_sessions (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  session_id text unique,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null,
  closed_at timestamptz,
  outcome text
);
alter table public.org_checkout_sessions enable row level security;
revoke all on public.org_checkout_sessions from public, anon, authenticated;

-- 決済画面を発行する前に呼ぶ（サーバーのみ）。削除を始めた組織には発行させない。
-- 組織の行を更新して保留期限を入れるので、削除の開始（worker_org_purge_begin の UPDATE）とは必ずどちらかが先になる。
-- 保留は「決済画面の期限 + Stripe が通知を再送する最大3日」。完了・失効の通知が来れば早めに解く。
create or replace function public.begin_checkout(org uuid, session_expires timestamptz) returns uuid
language plpgsql security definer set search_path = public, extensions as $$
declare
  rid uuid;
  hold timestamptz := session_expires + interval '3 days';
begin
  update public.organizations set checkout_hold_until = greatest(coalesce(checkout_hold_until, hold), hold)
    where id = org and purge_started_at is null;
  if not found then return null; end if;
  insert into public.org_checkout_sessions (organization_id, expires_at) values (org, session_expires) returning id into rid;
  return rid;
end $$;

-- 発行できた決済画面のIDを記録する。発行に失敗したときは session_id なしで閉じる
create or replace function public.attach_checkout_session(rid uuid, sid text) returns void
language plpgsql security definer set search_path = public, extensions as $$
begin
  if sid is null then
    perform public.close_checkout_session_row(rid, 'create_failed');
  else
    update public.org_checkout_sessions set session_id = sid where id = rid;
  end if;
end $$;

create or replace function public.close_checkout_session_row(rid uuid, p_outcome text) returns void
language plpgsql security definer set search_path = public, extensions as $$
declare org uuid;
begin
  update public.org_checkout_sessions set closed_at = now(), outcome = p_outcome
    where id = rid and closed_at is null returning organization_id into org;
  if org is null then return; end if;
  -- 開いている決済画面が残っていれば、その保留期限まで。なければ保留を解く
  update public.organizations set checkout_hold_until =
    (select max(expires_at) + interval '3 days' from public.org_checkout_sessions where organization_id = org and closed_at is null)
    where id = org and purge_started_at is null;
end $$;

-- Stripe の通知（checkout.session.completed / expired）から呼ぶ
create or replace function public.close_checkout_session(sid text, p_outcome text) returns void
language sql security definer set search_path = public, extensions as $$
  select public.close_checkout_session_row(id, p_outcome) from public.org_checkout_sessions where session_id = sid
$$;

-- Stripe の通知1件分を1つのトランザクションで処理する：イベントの重複判定と記録・契約の反映・決済画面の保留の解除。
-- 途中で失敗すれば記録も残らないので、Stripe の再送でやり直せる。
-- 削除を始めた組織（purge_started_at）は、行が残っていても削除済みと同じ扱いにする。通常の記録にすると、組織の行が消えたときに
-- 組織IDも空になり、返金の確認で見つからなくなるため。契約は反映しない（もう再開できない）
-- 戻り値：'duplicate'（処理済み）／'deleted_organization'（組織がない・削除中。組織なしで記録）／反映後の契約の状態
create or replace function public.apply_stripe_event(event_id text, event_type text, det jsonb, org uuid, customer text,
                                                     subscription text, sub_status text, cycle text, period_end timestamptz,
                                                     cancel_at_end boolean, checkout_session text)
returns text language plpgsql security definer set search_path = public, extensions as $$
declare
  r text;
  purging timestamptz;
begin
  -- 組織の行を押さえる（処理が終わるまで、削除の開始も組織の削除も待たせる）
  select purge_started_at into purging from public.organizations where id = org for no key update;
  if not found or purging is not null then
    insert into public.billing_events (id, organization_id, type, detail)
      values (event_id, null, event_type, coalesce(det, '{}') || jsonb_build_object(
        'deleted_organization_id', org, 'customer', customer, 'subscription', subscription))
      on conflict (id) do nothing;
    return case when found then 'deleted_organization' else 'duplicate' end;
  end if;
  insert into public.billing_events (id, organization_id, type, detail)
    values (event_id, org, event_type, coalesce(det, '{}')) on conflict (id) do nothing;
  if not found then return 'duplicate'; end if;
  r := public.apply_stripe_subscription(org, customer, subscription, sub_status, cycle, period_end, cancel_at_end);
  if checkout_session is not null then
    perform public.close_checkout_session(checkout_session, 'completed');
  end if;
  return r;
end $$;

do $$
declare f text;
begin
  foreach f in array array['begin_checkout(uuid, timestamptz)', 'attach_checkout_session(uuid, text)',
                           'close_checkout_session_row(uuid, text)', 'close_checkout_session(text, text)',
                           'apply_stripe_event(text, text, jsonb, uuid, text, text, text, text, timestamptz, boolean, text)'] loop
    execute format('revoke execute on function public.%s from public, anon, authenticated', f);
    execute format('grant execute on function public.%s to service_role', f);
  end loop;
end $$;
-- 既に停止中の組織は、この変更の反映日から数える（さかのぼって消さない）
update public.organizations set suspended_at = now() where status = 'suspended';

create table public.org_retention_notices (
  organization_id uuid not null references public.organizations(id) on delete cascade,
  stage text not null check (stage in ('30d', '7d')),
  due_at timestamptz not null,               -- 予告に書いた削除日（送信時に確定）
  created_at timestamptz not null default now(),
  notified_at timestamptz,                   -- 予告メールの送信に成功した日時。未送信・失敗の間は null
  primary key (organization_id, stage)
);
alter table public.org_retention_notices enable row level security;
create policy org_retention_notices_read on public.org_retention_notices for select to authenticated
  using (public.is_member(organization_id));
revoke all on public.org_retention_notices from public, anon, authenticated;
grant select on public.org_retention_notices to authenticated;

-- 削除した組織の記録（組織と一緒に消えないよう外部キーなし。運営者だけが見る。個人情報は含めない）
create table public.org_deletion_log (
  id bigint generated always as identity primary key,
  organization_id uuid not null,
  reason text not null,
  suspended_at timestamptz,
  files integer not null default 0,
  deleted_at timestamptz not null default now()
);
alter table public.org_deletion_log enable row level security;
revoke all on public.org_deletion_log from public, anon, authenticated;

create or replace function public.trg_org_suspended_at() returns trigger
language plpgsql security definer set search_path = public, extensions as $$
begin
  if new.status = 'suspended' and old.status is distinct from 'suspended' then
    new.suspended_at := now();
  elsif new.status <> 'suspended' then
    new.suspended_at := null;
    delete from public.org_retention_notices where organization_id = new.id;
  end if;
  return new;
end $$;
create trigger organizations_suspended_at before update of status on public.organizations
  for each row execute function public.trg_org_suspended_at();

-- 削除を始めた組織は、停止中のまま変えられない
create or replace function public.trg_org_purge_lock() returns trigger
language plpgsql security definer set search_path = public, extensions as $$
begin
  if old.purge_started_at is not null
     and (new.purge_started_at is null or new.status <> 'suspended' or not new.billing_suspended) then
    raise exception 'org_being_deleted' using errcode = 'P0001';
  end if;
  return new;
end $$;
create trigger organizations_purge_lock before update on public.organizations
  for each row execute function public.trg_org_purge_lock();

-- 契約の状態からの再開・停止：削除を始めた組織は触らない（行ロックで削除の開始と順番に処理される）
create or replace function public.refresh_org_access(org uuid) returns text
language plpgsql security definer set search_path = public, extensions as $$
declare
  o public.organizations;
  usable boolean;
begin
  select * into o from public.organizations where id = org for update;
  if o.id is null or o.status = 'cancelled' then return null; end if;
  if o.purge_started_at is not null then return 'deleting'; end if;
  usable := case o.subscription_status
    when 'active' then true
    when 'complimentary' then true
    when 'trialing' then o.trial_ends_at > now()
    -- 支払いの失敗は、Stripe の再請求期間中は使えるままにする
    when 'past_due' then coalesce(o.current_period_end, now()) + interval '14 days' > now()
    when 'canceled' then coalesce(o.current_period_end, now()) > now()
    else false
  end;
  if usable and o.status = 'suspended' and o.billing_suspended then
    update public.organizations set status = 'active', billing_suspended = false where id = org;
    return 'active';
  elsif not usable and o.status = 'active' then
    update public.organizations set status = 'suspended', billing_suspended = true where id = org;
    return 'suspended';
  end if;
  return o.status;
end $$;

alter table public.jobs drop constraint jobs_kind_check;
alter table public.jobs add constraint jobs_kind_check
  check (kind in ('process_submissions', 'photo_analysis', 'export_people', 'send_campaign', 'send_test_email', 'task_digest',
                  'sync_connector', 'retention_notice', 'org_purge'));

-- 自動削除の対象：契約・無料期間の終了で停止中になった組織だけ（運営者が手で止めた組織は対象外）
create or replace function public.org_deletion_due(org uuid) returns timestamptz
language sql stable security definer set search_path = public, extensions as $$
  select suspended_at + interval '90 days' from public.organizations
  where id = org and status = 'suspended' and billing_suspended and suspended_at is not null
$$;
revoke execute on function public.org_deletion_due(uuid) from public, anon, authenticated;   -- 画面は organizations.suspended_at から計算する

-- 毎日：予告の登録（30日前・7日前）と、削除ジョブの登録
-- 削除するのは、期限を過ぎ、2回の予告メールの送信に成功し、7日前の予告の送信から7日以上たったものだけ
-- （メールが届いていない組織は消さない）
create or replace function public.process_suspended_orgs() returns jsonb
language plpgsql security definer set search_path = public, extensions as $$
declare
  o record;
  due timestamptz;
  n_notice int := 0;
  n_purge int := 0;
  st text;
begin
  for o in select id, suspended_at from public.organizations
           where status = 'suspended' and billing_suspended and suspended_at is not null loop
    due := o.suspended_at + interval '90 days';
    foreach st in array array['30d', '7d'] loop
      if due - now() <= (case st when '30d' then interval '30 days' else interval '7 days' end)
         and not exists (select 1 from public.org_retention_notices where organization_id = o.id and stage = st) then
        -- 予告に書く日付：本来の期限。予告が遅れた（期限間近・期限切れで始まった）ときは、予告から7日後
        insert into public.org_retention_notices (organization_id, stage, due_at) values (o.id, st, greatest(due, now() + interval '7 days'));
      end if;
      -- 未送信の予告は、送信待ちのジョブがなければ登録する（メール未設定・失敗のときは翌日に送り直す）
      if exists (select 1 from public.org_retention_notices where organization_id = o.id and stage = st and notified_at is null)
         and not exists (select 1 from public.jobs where organization_id = o.id and kind = 'retention_notice'
                         and payload->>'stage' = st and status in ('queued', 'running')) then
        perform public.enqueue_job(o.id, 'retention_notice', null, jsonb_build_object('stage', st));
        n_notice := n_notice + 1;
      end if;
    end loop;
    if now() >= due
       and exists (select 1 from public.org_retention_notices where organization_id = o.id and stage = '30d' and notified_at is not null)
       and exists (select 1 from public.org_retention_notices where organization_id = o.id and stage = '7d' and notified_at <= now() - interval '7 days')
       and not exists (select 1 from public.jobs where organization_id = o.id and kind = 'org_purge' and status in ('queued', 'running')) then
      perform public.enqueue_job(o.id, 'org_purge', null, jsonb_build_object('due_at', due));
      n_purge := n_purge + 1;
    end if;
  end loop;
  return jsonb_build_object('notices', n_notice, 'purges', n_purge);
end $$;
revoke execute on function public.process_suspended_orgs() from public, anon, authenticated;

-- 予告メールの宛先（オーナーと管理者）
create or replace function public.worker_retention_notice(job uuid) returns jsonb
language sql stable security definer set search_path = public, extensions as $$
  select jsonb_build_object(
    'org_id', o.id, 'org_name', o.name, 'stage', j.payload->>'stage',
    -- 削除は送信から7日以上あとになるので、それより早い日付は書かない
    'due_at', greatest(public.org_deletion_due(o.id), now() + interval '7 days'),
    'still_due', public.org_deletion_due(o.id) is not null
                 and exists (select 1 from public.org_retention_notices n where n.organization_id = o.id
                             and n.stage = j.payload->>'stage' and n.notified_at is null),
    'recipients', coalesce((select jsonb_agg(jsonb_build_object('email', u.email, 'name', u.display_name))
                            from public.memberships m join public.users u on u.id = m.user_id
                            where m.organization_id = o.id and m.role in ('owner', 'admin')), '[]'))
  from public.jobs j join public.organizations o on o.id = j.organization_id
  where j.id = job and j.kind = 'retention_notice'
$$;

-- 予告メールの送信に成功したことを記録する（少なくとも1人に届いたとき、ワーカーが呼ぶ）
create or replace function public.worker_mark_notice_sent(job uuid, p_due timestamptz) returns void
language sql security definer set search_path = public, extensions as $$
  update public.org_retention_notices n set notified_at = now(), due_at = p_due
  from public.jobs j
  where j.id = job and j.kind = 'retention_notice'
    and n.organization_id = j.organization_id and n.stage = j.payload->>'stage' and n.notified_at is null
$$;

-- 削除の開始（ファイルを消す前に呼ぶ）。まだ削除の条件を満たしていれば「削除中」にして true を返す。
-- 1つの UPDATE で確認と遷移を行うので、契約の再開（refresh_org_access の行ロック）とは必ずどちらかが先になる。
-- 再開が先なら条件を満たさず false。削除が先なら、以後の再開は拒否される。再試行のときは true のまま。
create or replace function public.worker_org_purge_begin(job uuid) returns boolean
language plpgsql security definer set search_path = public, extensions as $$
declare
  org uuid;
  n int;
begin
  select j.organization_id into org from public.jobs j where j.id = job and j.kind = 'org_purge';
  if org is null then return false; end if;
  -- 決済の手続き中（保留期限内）は始めない。保留期限は組織の行にあるので、発行（begin_checkout）とは順番に処理される
  update public.organizations set purge_started_at = coalesce(purge_started_at, now())
    where id = org and status = 'suspended' and billing_suspended and suspended_at is not null
      and (purge_started_at is not null
           or (suspended_at + interval '90 days' <= now() and (checkout_hold_until is null or checkout_hold_until <= now())));
  get diagnostics n = row_count;
  return n > 0;
end $$;

-- 組織を削除する。ジョブの行も組織と一緒に消えるので、キューのメッセージを先に片付ける
create or replace function public.worker_purge_org(job uuid, msg bigint, p_files int) returns text
language plpgsql security definer set search_path = public, extensions as $$
declare
  org uuid;
  sus timestamptz;
begin
  select j.organization_id into org from public.jobs j where j.id = job and j.kind = 'org_purge';
  if org is null then return 'missing'; end if;
  -- 削除を始めた（worker_org_purge_begin が true を返した）組織だけを消す
  if not exists (select 1 from public.organizations where id = org and purge_started_at is not null) then
    perform public.worker_complete(job, msg, jsonb_build_object('skipped', 'not_started'));
    return 'skipped';
  end if;
  select suspended_at into sus from public.organizations where id = org;
  insert into public.org_deletion_log (organization_id, reason, suspended_at, files) values (org, 'suspended_90_days', sus, coalesce(p_files, 0));
  perform pgmq.archive('jobs', msg);
  delete from public.organizations where id = org;
  return 'deleted';
end $$;

do $$
declare f text;
begin
  foreach f in array array['worker_retention_notice(uuid)', 'worker_mark_notice_sent(uuid, timestamptz)', 'worker_org_purge_begin(uuid)', 'worker_purge_org(uuid, bigint, int)'] loop
    execute format('revoke execute on function public.%s from public, anon, authenticated', f);
    execute format('grant execute on function public.%s to service_role', f);
  end loop;
end $$;

-- 毎日 3:10（日本時間）に停止中の組織を、3:40 に保存期間を過ぎた人物を処理する
select cron.schedule('npo-crm-suspended-orgs', '10 18 * * *', 'select public.process_suspended_orgs()');
select cron.schedule('npo-crm-people-retention', '40 18 * * *', 'select public.purge_inactive_people()');
