-- 回答を、受付時の項目の対応づけで人物に入れる
-- 対応づけは後から変えられる。確認待ち・処理前の回答を「今の対応づけ」で読むと、項目の用途を入れ替えたあとに
-- 予備欄のアドレスが本人のメールとして登録される（質問名を変えたあとは氏名も読めなくなる）。
-- email_fields（完全削除・自動削除の判断に使う）と同じ時点の対応づけを、回答ごとに残して使う。
--   null で保留中：氏名の対応が未設定のまま受け付けた。対応が決まったあとの対応づけで処理し、それを記録する
--   null で処理済み（確認待ち・エラー）：この記録を始める前の回答。受付時の対応づけが分からないので、紐づけ・新規登録はできない。
--     担当者が今の対応づけを確認して「処理し直す」を選ぶと、今の対応づけで名寄せし直して記録する
alter table public.form_submissions add column field_mapping jsonb;

create or replace function public.trg_submission_email_fields() returns trigger
language plpgsql security definer set search_path = public, extensions as $$
declare m jsonb;
begin
  if tg_op = 'UPDATE' then
    if old.status <> 'pending' and new.status = 'pending' then
      -- 「今の項目対応で処理し直す」：記録も取り直す
      new.email_fields := null;
      new.field_mapping := null;
    end if;
    -- 保留中だった回答は、処理に使った対応づけを記録する。記録済み・処理済みのものは変えない
    if not (old.status = 'pending' and new.status <> 'pending' and new.field_mapping is null) then return new; end if;
  end if;
  select field_mapping into m from public.form_connections where id = new.connection_id;
  new.email_fields := case
    when exists (select 1 from jsonb_each_text(coalesce(m, '{}')) x where x.value in ('email', 'full_name'))
      then public.raw_email_fields(new.raw, m) end;
  -- 氏名の対応がまだない間は設定の途中とみなし、記録しない（対応が決まってから処理する）
  new.field_mapping := case when exists (select 1 from jsonb_each_text(coalesce(m, '{}')) x where x.value = 'full_name') then m end;
  return new;
end $$;

-- 名寄せ（受付時の対応づけを使う以外は、これまでと同じ）
create or replace function public.apply_submission(sub_id uuid) returns text
language plpgsql security definer set search_path = public, extensions as $$
declare
  sub public.form_submissions;
  c public.form_connections;
  m jsonb;
  nkey text;
  emails text[];
  phones text[];
  contact_hits uuid[];
  same_name_hits uuid[];
  name_hits uuid[];
  pid uuid;
  result text;
  err_detail text;
begin
  select * into sub from public.form_submissions where id = sub_id for update;
  if sub.id is null or sub.status <> 'pending' then return coalesce(sub.status, 'missing'); end if;
  select * into c from public.form_connections where id = sub.connection_id;
  m := public.map_submission(sub.raw, coalesce(sub.field_mapping, c.field_mapping));

  begin
    if nullif(m->>'full_name', '') is null then
      raise exception using message = 'missing_name', detail = '氏名の列が空、または対応設定がありません';
    end if;
    if char_length(m->>'full_name') > 200 then
      raise exception using message = 'invalid_name', detail = '氏名が長すぎます';
    end if;
    select coalesce(array_agg(public.normalize_email(e)) filter (where public.normalize_email(e) is not null), '{}')
      into emails from jsonb_array_elements_text(m->'emails') e;
    if exists (select 1 from unnest(emails) e where e !~ '^[^@\s]+@[^@\s]+\.[^@\s]+$') then
      raise exception using message = 'invalid_email', detail = 'メールアドレスの形式が正しくありません';
    end if;
    select coalesce(array_agg(public.normalize_phone(p)) filter (where public.normalize_phone(p) is not null), '{}')
      into phones from jsonb_array_elements_text(m->'phones') p;
    nkey := public.normalize_name(m->>'full_name');

    select coalesce(array_agg(distinct pc.person_id), '{}') into contact_hits
      from public.person_contacts pc
      where pc.organization_id = sub.organization_id
        and ((pc.kind = 'email' and pc.normalized_value = any(emails))
          or (pc.kind = 'phone' and pc.normalized_value = any(phones)));
    select coalesce(array_agg(id), '{}') into same_name_hits
      from public.people where organization_id = sub.organization_id and id = any(contact_hits) and name_key = nkey;
    select coalesce(array_agg(id), '{}') into name_hits
      from (select id from public.people where organization_id = sub.organization_id and name_key = nkey limit 20) x;

    if cardinality(same_name_hits) = 1 then
      pid := same_name_hits[1];
      perform public.attach_submission_to_person(sub, m, pid);
      update public.form_submissions set status = 'linked', person_id = pid, match_reason = 'contact_and_name',
        submitted_at = coalesce(submitted_at, (m->>'submitted_at')::timestamptz), processed_at = now(), error = null
        where id = sub.id;
      result := 'linked';
    elsif cardinality(contact_hits) > 0 or cardinality(name_hits) > 0 then
      update public.form_submissions set status = 'needs_review',
        match_reason = case when cardinality(same_name_hits) > 1 then 'multiple_matches'
                            when cardinality(contact_hits) > 0 then 'contact_only'
                            else 'name_only' end,
        candidate_person_ids = (select coalesce(array_agg(distinct x), '{}') from unnest(contact_hits || name_hits) x),
        processed_at = now(), error = null
        where id = sub.id;
      result := 'needs_review';
    else
      insert into public.people (organization_id, full_name, full_name_kana, region, first_seen_at)
        values (sub.organization_id, m->>'full_name', m->>'full_name_kana', m->>'region',
                coalesce((m->>'submitted_at')::timestamptz, sub.submitted_at, sub.received_at))
        returning id into pid;
      perform public.attach_submission_to_person(sub, m, pid);
      update public.form_submissions set status = 'created', person_id = pid, match_reason = 'new',
        submitted_at = coalesce(submitted_at, (m->>'submitted_at')::timestamptz), processed_at = now(), error = null
        where id = sub.id;
      result := 'created';
    end if;
  exception
    when others then
      if sqlerrm like 'quota_exceeded%' then
        -- 上限到達時は保留（あとで再処理できる）
        update public.form_submissions set error = '登録人物数の上限に達したため保留中です', processed_at = now() where id = sub.id;
        return 'quota_exceeded';
      end if;
      get stacked diagnostics err_detail = pg_exception_detail;
      update public.form_submissions set status = 'error',
        error = case when sqlerrm in ('missing_name', 'invalid_name', 'invalid_email') then err_detail
                     else '処理できませんでした: ' || sqlerrm end,
        processed_at = now()
        where id = sub.id;
      return 'error';
  end;
  return result;
end $$;

-- 確認待ちの解決（受付時の対応づけを使い、分からなければ紐づけ・新規登録を断る。処理し直すときは、前回の候補を消してから今の対応づけで名寄せする）
create or replace function public.resolve_submission(sub_id uuid, action text, target_person uuid default null)
returns void language plpgsql security definer set search_path = public, extensions as $$
declare
  sub public.form_submissions;
  c public.form_connections;
  m jsonb;
  pid uuid;
begin
  select * into sub from public.form_submissions where id = sub_id for update;
  if sub.id is null then raise exception 'not_found'; end if;
  perform public.require_role(sub.organization_id, 'editor');
  if sub.status not in ('needs_review', 'error', 'pending') then raise exception 'already_resolved'; end if;
  select * into c from public.form_connections where id = sub.connection_id;
  m := public.map_submission(sub.raw, coalesce(sub.field_mapping, c.field_mapping));

  if action in ('link', 'create') and sub.field_mapping is null then raise exception 'mapping_unknown'; end if;
  if action = 'link' then
    if not exists (select 1 from public.people where organization_id = sub.organization_id and id = target_person) then
      raise exception 'not_found';
    end if;
    perform public.attach_submission_to_person(sub, m, target_person);
    update public.form_submissions set status = 'linked', person_id = target_person, match_reason = 'manual',
      resolved_by = auth.uid(), processed_at = now(), error = null where id = sub.id;
  elsif action = 'create' then
    if nullif(m->>'full_name', '') is null then raise exception 'missing_name'; end if;
    insert into public.people (organization_id, full_name, full_name_kana, region, created_by)
      values (sub.organization_id, m->>'full_name', m->>'full_name_kana', m->>'region', auth.uid()) returning id into pid;
    perform public.attach_submission_to_person(sub, m, pid);
    update public.form_submissions set status = 'created', person_id = pid, match_reason = 'manual',
      resolved_by = auth.uid(), processed_at = now(), error = null where id = sub.id;
  elsif action = 'ignore' then
    update public.form_submissions set status = 'ignored', resolved_by = auth.uid(), processed_at = now() where id = sub.id;
  elsif action = 'retry' then
    update public.form_submissions set status = 'pending', error = null, candidate_person_ids = '{}' where id = sub.id;
    perform public.apply_submission(sub.id);
  else
    raise exception 'invalid_action';
  end if;
  perform public.audit(sub.organization_id, 'submission.resolve', 'form_submission', sub.id::text,
                       jsonb_build_object('action', action, 'person_id', coalesce(target_person, pid)));
end $$;

-- 追加項目への反映（受付時の対応づけを使う以外は、これまでと同じ）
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
  m := public.map_submission(new.raw, coalesce(new.field_mapping, c.field_mapping)) -> 'custom';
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

-- 過去の対応づけの訂正：メール項目の記録と一緒に、紐づけに使う対応づけも今のものに合わせる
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
    update public.form_submissions s set email_fields = changed.fixed,
      field_mapping = coalesce(s.field_mapping, '{}') || c.field_mapping from changed where s.id = changed.id and not dry_run returning s.id
  )
  select coalesce(array_agg(id), '{}') into ids from changed;
  if not dry_run then
    perform public.audit(c.organization_id, 'form.correct_email_fields', 'form_connection', conn::text, jsonb_build_object('submissions', cardinality(ids)));
  end if;
  return cardinality(ids);
end $$;
