-- Payroll period guard without serialising every attendance write (audit D1).
--
-- Before: every guarded row write (attendance, overtime, leave, regularization,
-- late adjustments, gate passes, site assignments, advance dues, hour
-- extensions, contractor roster, supplier invoices, compensation policies)
-- took the EXCLUSIVE advisory lock for its company-month and bumped
-- "PayrollPeriodGuard".version. Two employees checking out at the same time in
-- the same company and month therefore queued behind each other, and under
-- Serializable/RepeatableRead the second one failed with a serialization error.
--
-- Now:
--   * Row writers take the period lock SHARED, make sure the guard row exists
--     (INSERT ... ON CONFLICT DO NOTHING, skipped when it is already visible)
--     and hold it FOR SHARE. Writers no longer block or fail each other.
--   * The payroll run guard (and any caller of hrms_period_lock) still takes
--     the lock EXCLUSIVE and bumps the version, exactly as before.
--
-- What is preserved:
--   * A write into a month whose payroll is PROCESSING / COMPLETED / LOCKED is
--     refused with HRMS_PAYROLL_PERIOD_LOCKED, unless payroll's own
--     transaction set hrms.payroll_write = 'on'.
--   * Claiming or changing a payroll run waits for in-flight writes of that
--     month (exclusive vs shared), and writes that start afterwards wait for
--     the claim to commit and then see the new status.
--   * A RepeatableRead/Serializable writer whose snapshot predates a payroll
--     claim cannot read a stale "no payroll yet": the claim updated (or
--     created) the guard row after that snapshot, so FOR SHARE (or the
--     ON CONFLICT check) raises a serialization failure (SQLSTATE 40001,
--     Prisma P2034) and the write is retried, then refused.
--
-- The first write of a brand-new company-month still inserts the guard row;
-- two transactions racing on that very first insert can conflict once
-- (withTxRetry absorbs it). Every later write of that month only reads it.

-- Same key as before, so app code calling hrms_period_lock keeps serialising
-- with these triggers.
CREATE OR REPLACE FUNCTION hrms_period_lock_key(company_id text, period text) RETURNS bigint AS $$
  SELECT hashtextextended('hrms-payroll:' || company_id || ':' || period, 0);
$$ LANGUAGE sql IMMUTABLE;

-- Exclusive claim: payroll runs (and app code that must serialise with them).
CREATE OR REPLACE FUNCTION hrms_period_lock(company_id text, period text) RETURNS void AS $$
BEGIN
  PERFORM pg_advisory_xact_lock(hrms_period_lock_key(company_id, period));
  INSERT INTO "PayrollPeriodGuard" ("companyId", month) VALUES (company_id, period)
  ON CONFLICT ("companyId", month) DO UPDATE SET version = "PayrollPeriodGuard".version + 1;
END;
$$ LANGUAGE plpgsql;

-- Shared hold for row writers.
CREATE OR REPLACE FUNCTION hrms_period_lock_shared(company_id text, period text) RETURNS void AS $$
BEGIN
  PERFORM pg_advisory_xact_lock_shared(hrms_period_lock_key(company_id, period));
  IF NOT EXISTS (SELECT 1 FROM "PayrollPeriodGuard" WHERE "companyId" = company_id AND month = period) THEN
    INSERT INTO "PayrollPeriodGuard" ("companyId", month) VALUES (company_id, period)
    ON CONFLICT ("companyId", month) DO NOTHING;
  END IF;
  PERFORM 1 FROM "PayrollPeriodGuard" WHERE "companyId" = company_id AND month = period FOR SHARE;
END;
$$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION hrms_payroll_run_guard() RETURNS trigger AS $$
BEGIN
  IF TG_OP <> 'INSERT' THEN PERFORM hrms_period_lock(OLD."companyId", OLD.month); END IF;
  IF TG_OP <> 'DELETE' THEN PERFORM hrms_period_lock(NEW."companyId", NEW.month); END IF;
  RETURN COALESCE(NEW, OLD);
END;
$$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION hrms_check_period(company_id text, first_day date, last_day date) RETURNS void AS $$
DECLARE period date;
BEGIN
  IF company_id IS NULL OR first_day IS NULL OR last_day IS NULL THEN RETURN; END IF;
  -- Months in ascending order, so multi-month writers never deadlock.
  FOR period IN SELECT generate_series(date_trunc('month', first_day::timestamp), date_trunc('month', last_day::timestamp), interval '1 month')::date LOOP
    PERFORM hrms_period_lock_shared(company_id, to_char(period, 'YYYY-MM'));
    IF current_setting('hrms.payroll_write', true) IS DISTINCT FROM 'on' AND EXISTS (
      SELECT 1 FROM "PayrollRun" WHERE "companyId" = company_id AND month = to_char(period, 'YYYY-MM') AND status IN ('PROCESSING', 'COMPLETED', 'LOCKED')
    ) THEN
      RAISE EXCEPTION 'HRMS_PAYROLL_PERIOD_LOCKED' USING ERRCODE = 'P0001';
    END IF;
  END LOOP;
END;
$$ LANGUAGE plpgsql;

-- hrms_guard_period_row is unchanged: it resolves the company and dates of
-- the old and new row and calls hrms_check_period, which is now shared.
