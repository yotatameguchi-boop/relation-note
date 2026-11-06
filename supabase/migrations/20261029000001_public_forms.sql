-- 申し込みフォーム（RelationNote の中で作り、公開URLから回答を受け付ける）
--   * 回答は既存の流れ（二重取り込み防止 → 名寄せ → 確認待ち）にそのまま流す。接続の種類は kind='hosted'。
--   * 回答者はログインしない。サーバーがサービスロールで RPC を呼ぶ（anon には何も開けない）。
--   * フォームの定義はここの関数を通してだけ変更する（公開中のフォームの中身と項目の対応を必ずそろえるため）。

alter table public.form_connections drop constraint form_connections_kind_check;
alter table public.form_connections add constraint form_connections_kind_check
  check (kind in ('csv', 'webhook', 'google_forms', 'google_sheets', 'typeform', 'tally', 'hosted'));
alter table public.form_submissions drop constraint form_submissions_source_check;
alter table public.form_submissions add constraint form_submissions_source_check
  check (source in ('csv', 'webhook', 'manual', 'sync', 'public_form'));

create table public.public_forms (
  connection_id uuid primary key,
  organization_id uuid not null,
  -- 公開URLの一部。推測されないよう乱数にする（組織IDや接続IDは外に出さない）
  slug text not null unique default encode(extensions.gen_random_bytes(12), 'hex'),
  title text not null check (char_length(title) between 1 and 120),
  description text not null default '' check (char_length(description) <= 2000),
  -- [{ id, label, type, required, options[], help, target }]
  questions jsonb not null default '[]' check (jsonb_typeof(questions) = 'array'),
  privacy_note text not null default '' check (char_length(privacy_note) <= 2000),
  success_message text not null default '' check (char_length(success_message) <= 500),
  closes_at timestamptz,
  max_responses integer check (max_responses is null or max_responses > 0),
  is_published boolean not null default false,
  published_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  foreign key (organization_id, connection_id) references public.form_connections(organization_id, id) on delete cascade,
  -- 公開するには、氏名の質問と個人情報の取り扱いの説明が必要
  constraint public_forms_publishable check (not is_published or (questions @> '[{"target":"full_name"}]' and btrim(privacy_note) <> ''))
);
create index public_forms_org_idx on public.public_forms(organization_id);
create trigger public_forms_touch before update on public.public_forms for each row execute function public.touch_updated_at();

alter table public.public_forms enable row level security;
revoke all on public.public_forms from anon, authenticated;
grant select on public.public_forms to authenticated;
create policy public_forms_read on public.public_forms for select to authenticated
  using (organization_id in (select public.my_org_ids('editor'::public.org_role)));

-- 送信回数の制限用。IP アドレスそのものは保存しない（鍵付きハッシュのみ。1日で消す）
create table public.public_form_hits (
  connection_id uuid not null references public.public_forms(connection_id) on delete cascade,
  ip_hash text not null,
  at timestamptz not null default now()
);
create index public_form_hits_ip_idx on public.public_form_hits(connection_id, ip_hash, at desc);
create index public_form_hits_at_idx on public.public_form_hits(at);
alter table public.public_form_hits enable row level security;
revoke all on public.public_form_hits from anon, authenticated;
select cron.schedule('npo-crm-public-form-hits', '23 * * * *', $$delete from public.public_form_hits where at < now() - interval '1 day'$$);

-- ------------------------------------------------------------
-- 質問の検証。公開画面に出るものなので、画面側の検証に頼らず DB でも確かめる
-- ------------------------------------------------------------
create or replace function public.normalize_public_questions(org uuid, q jsonb) returns jsonb
language plpgsql stable security definer set search_path = public, extensions as $$
declare
  item jsonb;
  out jsonb := '[]';
  qid text; label text; qtype text; target text; help text; opts jsonb;
  seen_labels text[] := '{}';
  seen_ids text[] := '{}';
  names int := 0;
  o text;
begin
  if jsonb_typeof(q) <> 'array' then raise exception 'invalid_questions' using hint = '質問の形式が正しくありません。'; end if;
  if jsonb_array_length(q) > 50 then raise exception 'invalid_questions' using hint = '質問は50個までです。'; end if;
  for item in select * from jsonb_array_elements(q) loop
    qid := item->>'id';
    label := btrim(coalesce(item->>'label', ''));
    qtype := item->>'type';
    target := coalesce(nullif(item->>'target', ''), 'attr');
    help := btrim(coalesce(item->>'help', ''));
    opts := case when qtype in ('select', 'multi_select') then coalesce(item->'options', '[]') else '[]' end;
    if qid is null or qid !~ '^[a-z0-9_-]{1,40}$' or qid = any(seen_ids) then
      raise exception 'invalid_questions' using hint = '質問の形式が正しくありません。画面を再読み込みしてください。';
    end if;
    if char_length(label) not between 1 and 80 then
      raise exception 'invalid_questions' using hint = '質問文は1〜80文字で入力してください。';
    end if;
    -- 同意の記録に使う名前と、回答原文の項目名が重ならないようにする
    if label = any(seen_labels) or label = '個人情報の取り扱いへの同意' then
      raise exception 'invalid_questions' using hint = '同じ質問文は使えません：' || label;
    end if;
    if char_length(help) > 300 then raise exception 'invalid_questions' using hint = '補足説明は300文字までです：' || label; end if;
    if qtype is null or qtype not in ('text', 'long_text', 'email', 'phone', 'number', 'date', 'select', 'multi_select', 'checkbox') then
      raise exception 'invalid_questions' using hint = '質問の種類が正しくありません：' || label;
    end if;
    if qtype in ('select', 'multi_select') then
      if jsonb_typeof(opts) <> 'array' or jsonb_array_length(opts) not between 1 and 100 then
        raise exception 'invalid_questions' using hint = '選択肢を1つ以上入力してください：' || label;
      end if;
      for o in select jsonb_array_elements_text(opts) loop
        if char_length(btrim(o)) not between 1 and 100 then raise exception 'invalid_questions' using hint = '選択肢は1〜100文字で入力してください：' || label; end if;
        -- 複数選択は回答原文でカンマ区切りにするため、選択肢の中には使えない
        if qtype = 'multi_select' and o ~ '[,、;；/／]' then raise exception 'invalid_questions' using hint = '複数選択の選択肢に「,」「、」「;」「/」は使えません：' || o; end if;
      end loop;
      if (select count(distinct x) from jsonb_array_elements_text(opts) x) <> jsonb_array_length(opts) then
        raise exception 'invalid_questions' using hint = '同じ選択肢が重なっています：' || label;
      end if;
    end if;
    -- 登録先ごとに、受け取れる質問の種類を決める（自由入力で任意のタグを作らせない、など）
    if not (
      (target = 'full_name' and qtype = 'text')
      or (target = 'full_name_kana' and qtype = 'text')
      or (target = 'email' and qtype = 'email')
      or (target = 'phone' and qtype = 'phone')
      or (target = 'region' and qtype in ('text', 'select'))
      or (target = 'note' and qtype in ('text', 'long_text'))
      or (target = 'tags' and qtype in ('select', 'multi_select'))
      or target = 'attr'
      or (target like 'custom:%' and exists (select 1 from public.custom_field_definitions d
            where d.organization_id = org and d.entity = 'person' and not d.archived and d.key = substr(target, 8)))
    ) then
      raise exception 'invalid_questions' using hint = 'この質問の種類では、選んだ登録先に入れられません：' || label;
    end if;
    if target = 'full_name' then names := names + 1; end if;
    seen_labels := seen_labels || label;
    seen_ids := seen_ids || qid;
    out := out || jsonb_build_object('id', qid, 'label', label, 'type', qtype,
      'required', target = 'full_name' or coalesce((item->>'required')::boolean, false),
      'options', opts, 'help', help, 'target', target);
  end loop;
  if names <> 1 then raise exception 'invalid_questions' using hint = '「氏名」に登録する質問を1つ入れてください。'; end if;
  return out;
end $$;

-- 質問から項目の対応を作る（原文の項目名は質問文）
create or replace function public.public_form_mapping(q jsonb) returns jsonb
language sql immutable as $$
  select coalesce(jsonb_object_agg(i->>'label', case when i->>'target' = 'attr' then 'attr:' || (i->>'label') else i->>'target' end), '{}')
  from jsonb_array_elements(q) i
$$;

-- ------------------------------------------------------------
-- 管理（管理者のみ）
-- ------------------------------------------------------------
create or replace function public.create_public_form(org uuid, p_name text, p_event uuid default null) returns uuid
language plpgsql security definer set search_path = public, extensions as $$
declare
  cid uuid;
  org_name text;
  q jsonb := jsonb_build_array(
    jsonb_build_object('id', 'name', 'label', 'お名前', 'type', 'text', 'required', true, 'options', '[]'::jsonb, 'help', '', 'target', 'full_name'),
    jsonb_build_object('id', 'kana', 'label', 'ふりがな', 'type', 'text', 'required', false, 'options', '[]'::jsonb, 'help', '', 'target', 'full_name_kana'),
    jsonb_build_object('id', 'email', 'label', 'メールアドレス', 'type', 'email', 'required', true, 'options', '[]'::jsonb, 'help', '', 'target', 'email'),
    jsonb_build_object('id', 'phone', 'label', '電話番号', 'type', 'phone', 'required', false, 'options', '[]'::jsonb, 'help', '', 'target', 'phone'));
begin
  perform public.require_role(org, 'admin');
  select name into org_name from public.organizations where id = org;
  insert into public.form_connections (organization_id, name, kind, event_id, field_mapping, created_by)
    values (org, btrim(p_name), 'hosted', p_event, public.public_form_mapping(q), auth.uid())
    returning id into cid;
  insert into public.public_forms (connection_id, organization_id, title, questions, privacy_note)
    values (cid, org, btrim(p_name), q,
      'ご記入いただいた個人情報は、' || org_name || 'がお申し込みの受付とご連絡のために利用します。ご本人の同意がある場合や法令に基づく場合を除き、第三者に提供しません。');
  perform public.audit(org, 'public_form.create', 'form_connection', cid::text);
  return cid;
end $$;

create or replace function public.save_public_form(conn uuid, p_title text, p_description text, p_questions jsonb,
                                                   p_privacy_note text, p_success_message text, p_closes_at timestamptz, p_max_responses int)
returns void language plpgsql security definer set search_path = public, extensions as $$
declare
  f public.public_forms;
  q jsonb;
begin
  select * into f from public.public_forms where connection_id = conn for update;
  if f.connection_id is null then raise exception 'not_found'; end if;
  perform public.require_role(f.organization_id, 'admin');
  if char_length(btrim(coalesce(p_title, ''))) not between 1 and 120 then
    raise exception 'invalid_questions' using hint = 'フォームのタイトルは1〜120文字で入力してください。';
  end if;
  if char_length(coalesce(p_description, '')) > 2000 or char_length(coalesce(p_privacy_note, '')) > 2000 or char_length(coalesce(p_success_message, '')) > 500 then
    raise exception 'invalid_questions' using hint = '説明文が長すぎます。';
  end if;
  if p_max_responses is not null and p_max_responses <= 0 then
    raise exception 'invalid_questions' using hint = '受付の上限は1以上で入力してください。';
  end if;
  if f.is_published and btrim(coalesce(p_privacy_note, '')) = '' then
    raise exception 'invalid_questions' using hint = '公開中のフォームでは、個人情報の取り扱いの説明を空にできません。';
  end if;
  q := public.normalize_public_questions(f.organization_id, p_questions);
  update public.public_forms set title = btrim(p_title), description = coalesce(p_description, ''), questions = q,
    privacy_note = btrim(coalesce(p_privacy_note, '')), success_message = coalesce(p_success_message, ''),
    closes_at = p_closes_at, max_responses = p_max_responses
    where connection_id = conn;
  update public.form_connections set field_mapping = public.public_form_mapping(q) where id = conn;
  perform public.audit(f.organization_id, 'public_form.save', 'form_connection', conn::text);
end $$;

create or replace function public.set_public_form_published(conn uuid, publish boolean) returns void
language plpgsql security definer set search_path = public, extensions as $$
declare
  f public.public_forms;
begin
  select * into f from public.public_forms where connection_id = conn for update;
  if f.connection_id is null then raise exception 'not_found'; end if;
  perform public.require_role(f.organization_id, 'admin');
  if publish then
    if btrim(f.privacy_note) = '' then
      raise exception 'not_publishable' using hint = '個人情報の取り扱いの説明を入力してから公開してください。';
    end if;
    perform public.normalize_public_questions(f.organization_id, f.questions);
  end if;
  update public.public_forms set is_published = publish, published_at = case when publish then now() else published_at end
    where connection_id = conn;
  perform public.audit(f.organization_id, case when publish then 'public_form.publish' else 'public_form.unpublish' end, 'form_connection', conn::text);
end $$;

-- ------------------------------------------------------------
-- 公開画面（サービスロール専用）
-- ------------------------------------------------------------
-- 受付の状態。'open' のときだけ回答を受け付ける
create or replace function public.public_form_state(f public.public_forms) returns text
language sql stable security definer set search_path = public, extensions as $$
  select case
    when not f.is_published or not c.is_active then 'unpublished'
    when o.status <> 'active' then 'suspended'
    when f.closes_at is not null and f.closes_at <= now() then 'closed'
    when f.max_responses is not null and (select count(*) from public.form_submissions s where s.connection_id = f.connection_id) >= f.max_responses then 'full'
    else 'open' end
  from public.form_connections c join public.organizations o on o.id = c.organization_id
  where c.id = f.connection_id
$$;

-- 回答者に見せてよいものだけを返す（組織ID・登録先・上限の数などは含めない）
create or replace function public.get_public_form(p_slug text) returns jsonb
language plpgsql stable security definer set search_path = public, extensions as $$
declare
  f public.public_forms;
  st text;
  org_name text;
begin
  select * into f from public.public_forms where slug = p_slug;
  if f.connection_id is null then return null; end if;
  st := public.public_form_state(f);
  select name into org_name from public.organizations where id = f.organization_id;
  if st <> 'open' then
    return jsonb_build_object('state', st, 'title', case when st = 'unpublished' then null else f.title end, 'org_name', case when st = 'unpublished' then null else org_name end);
  end if;
  return jsonb_build_object('state', st, 'title', f.title, 'description', f.description, 'org_name', org_name,
    'privacy_note', f.privacy_note, 'success_message', f.success_message, 'closes_at', f.closes_at,
    'questions', (select coalesce(jsonb_agg(i - 'target'), '[]') from jsonb_array_elements(f.questions) i));
end $$;

-- 回答の受け付け。検証済みの回答を受け取り、回数の制限をかけて既存の処理に流す。
-- 結果は受け付けたかどうかだけを返す（既に登録されている人かどうかは、回答者に分からないようにする）
create or replace function public.submit_public_form(p_slug text, p_answers jsonb, p_nonce text, p_ip_hash text,
                                                     ip_limit int default 30, form_daily_limit int default 5000)
returns jsonb language plpgsql security definer set search_path = public, extensions as $$
declare
  f public.public_forms;
  st text;
  sid uuid;
begin
  -- 行を押さえて、受付上限ちょうどで止まるようにする
  select * into f from public.public_forms where slug = p_slug for update;
  if f.connection_id is null then return jsonb_build_object('status', 'not_found'); end if;
  st := public.public_form_state(f);
  if st <> 'open' then return jsonb_build_object('status', st); end if;
  if (select count(*) from public.public_form_hits h where h.connection_id = f.connection_id and h.ip_hash = p_ip_hash and h.at > now() - interval '10 minutes') >= ip_limit
     or (select count(*) from public.public_form_hits h where h.connection_id = f.connection_id and h.at > now() - interval '1 day') >= form_daily_limit then
    return jsonb_build_object('status', 'rate_limited');
  end if;
  -- 同じ画面からの二重送信だけを重複とする（別の人の同じ内容は別の回答）
  insert into public.form_submissions (organization_id, connection_id, dedupe_key, raw, source, submitted_at)
    values (f.organization_id, f.connection_id, encode(digest(p_nonce || ':' || p_answers::text, 'sha256'), 'hex'), p_answers, 'public_form', now())
    on conflict (connection_id, dedupe_key) do nothing
    returning id into sid;
  if sid is null then return jsonb_build_object('status', 'accepted'); end if;
  insert into public.public_form_hits (connection_id, ip_hash) values (f.connection_id, p_ip_hash);
  perform public.enqueue_job(f.organization_id, 'process_submissions', sid, jsonb_build_object('submission_id', sid));
  return jsonb_build_object('status', 'accepted');
end $$;

do $$
declare
  fn text;
begin
  foreach fn in array array[
    'public_form_state(public.public_forms)', 'get_public_form(text)', 'submit_public_form(text, jsonb, text, text, int, int)'
  ] loop
    execute format('revoke execute on function public.%s from public, anon, authenticated', fn);
    execute format('grant execute on function public.%s to service_role', fn);
  end loop;
  foreach fn in array array[
    'normalize_public_questions(uuid, jsonb)', 'public_form_mapping(jsonb)'
  ] loop
    execute format('revoke execute on function public.%s from public, anon, authenticated', fn);
  end loop;
  foreach fn in array array[
    'create_public_form(uuid, text, uuid)', 'save_public_form(uuid, text, text, jsonb, text, text, timestamptz, int)', 'set_public_form_published(uuid, boolean)'
  ] loop
    execute format('revoke execute on function public.%s from public, anon', fn);
    execute format('grant execute on function public.%s to authenticated', fn);
  end loop;
end $$;
