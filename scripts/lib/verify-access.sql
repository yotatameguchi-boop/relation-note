-- 差分があればデータの投入前に復元トランザクションを取り消す。
DO $$
DECLARE
  differences bigint;
BEGIN
  IF NOT EXISTS (SELECT FROM pg_temp.expected_access WHERE kind = 'f') THEN
    RAISE EXCEPTION '関数の権限記録がありません';
  END IF;
  SELECT count(*) INTO differences FROM (
    (TABLE pg_temp.expected_access EXCEPT ALL TABLE pg_temp.public_access)
    UNION ALL
    (TABLE pg_temp.public_access EXCEPT ALL TABLE pg_temp.expected_access)
  ) AS delta;
  IF differences <> 0 THEN
    RAISE EXCEPTION '復元前後の実効権限が一致しません（差分 % 行）', differences;
  END IF;
END $$;
RESET search_path;
