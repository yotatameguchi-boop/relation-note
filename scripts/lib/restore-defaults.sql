-- 空の復元先専用。pg_dump は付与されていない個別権限を REVOKE しない。
-- Supabase の初期付与を先に外し、schema.sql の GRANT と末尾の
-- ALTER DEFAULT PRIVILEGES で既存オブジェクトと今後の既定値を復元する。
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public
  REVOKE ALL ON FUNCTIONS FROM anon, authenticated, service_role;
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public
  REVOKE ALL ON TABLES FROM anon, authenticated, service_role;
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public
  REVOKE ALL ON SEQUENCES FROM anon, authenticated, service_role;
