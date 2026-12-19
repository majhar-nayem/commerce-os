-- Test helpers, prepended to every *_test.sql by db/validate.sh.
-- expect_fail: the statement must be rejected (constraint, trigger, privilege or RLS).
-- Deferred constraint triggers are forced to fire immediately so they can be observed.
CREATE FUNCTION pg_temp.expect_fail(label text, q text) RETURNS void
LANGUAGE plpgsql AS $$
BEGIN
  BEGIN
    SET CONSTRAINTS ALL IMMEDIATE;
    EXECUTE q;
  EXCEPTION WHEN others THEN
    RAISE NOTICE 'PASS rejected  %  [%]', label, SQLERRM;
    RETURN;
  END;
  RAISE EXCEPTION 'FAIL  %: statement was accepted but must be rejected', label;
END $$;

CREATE FUNCTION pg_temp.expect_eq(label text, actual bigint, expected bigint) RETURNS void
LANGUAGE plpgsql AS $$
BEGIN
  IF actual IS DISTINCT FROM expected THEN
    RAISE EXCEPTION 'FAIL  %: got %, expected %', label, actual, expected;
  END IF;
  RAISE NOTICE 'PASS equal     %  [%]', label, actual;
END $$;
