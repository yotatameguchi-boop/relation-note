-- OID は復元前後で変わる。関数は引数型まで含めて識別し、継承と PUBLIC を含む実効権限を比較する。
SET search_path = pg_catalog;
CREATE TEMP VIEW public_access AS
WITH roles AS (
  SELECT unnest(ARRAY['anon', 'authenticated', 'service_role']) AS role_name
), objects AS (
  SELECT p.oid, p.oid::regprocedure::text AS name, 'f'::"char" AS kind
  FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace AND p.prokind = 'f'
  UNION ALL
  SELECT c.oid, c.oid::regclass::text,
         CASE WHEN c.relkind = 'S' THEN 's' ELSE 'r' END::"char"
  FROM pg_class c WHERE c.relnamespace = 'public'::regnamespace
    AND c.relkind IN ('r','p','v','m','f','S')
)
SELECT o.kind::text AS kind, o.name, r.role_name, a.privilege_type,
  CASE o.kind
    WHEN 'f' THEN has_function_privilege(r.role_name, o.oid, a.privilege_type)
    WHEN 's' THEN has_sequence_privilege(r.role_name, o.oid, a.privilege_type)
    ELSE has_table_privilege(r.role_name, o.oid, a.privilege_type)
  END AS allowed
FROM objects o CROSS JOIN roles r
CROSS JOIN LATERAL aclexplode(acldefault(o.kind, current_user::regrole)) a
WHERE a.grantee <> 0;
