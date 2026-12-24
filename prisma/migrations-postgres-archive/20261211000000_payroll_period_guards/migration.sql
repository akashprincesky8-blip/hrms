-- Serialize period writes with payroll creation. Transaction-scoped advisory
-- locks also protect the gap before a PayrollRun row exists.
-- A versioned row also forces a serialization failure for transactions
-- whose REPEATABLE READ / SERIALIZABLE snapshot predates a competing writer.
CREATE TABLE "PayrollPeriodGuard" (
  "companyId" text NOT NULL,
  month text NOT NULL,
  version bigint NOT NULL DEFAULT 0,
  PRIMARY KEY ("companyId", month)
);

CREATE FUNCTION hrms_period_lock(company_id text, period text) RETURNS void AS $$
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('hrms-payroll:' || company_id || ':' || period, 0));
  INSERT INTO "PayrollPeriodGuard" ("companyId", month) VALUES (company_id, period)
  ON CONFLICT ("companyId", month) DO UPDATE SET version = "PayrollPeriodGuard".version + 1;
END;
$$ LANGUAGE plpgsql;

CREATE FUNCTION hrms_payroll_run_guard() RETURNS trigger AS $$
BEGIN
  IF TG_OP <> 'INSERT' THEN PERFORM hrms_period_lock(OLD."companyId", OLD.month); END IF;
  IF TG_OP <> 'DELETE' THEN PERFORM hrms_period_lock(NEW."companyId", NEW.month); END IF;
  RETURN COALESCE(NEW, OLD);
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER payroll_run_period_guard BEFORE INSERT OR UPDATE OR DELETE ON "PayrollRun"
FOR EACH ROW EXECUTE FUNCTION hrms_payroll_run_guard();

CREATE FUNCTION hrms_check_period(company_id text, first_day date, last_day date) RETURNS void AS $$
DECLARE period date;
BEGIN
  IF company_id IS NULL OR first_day IS NULL OR last_day IS NULL THEN RETURN; END IF;
  FOR period IN SELECT generate_series(date_trunc('month', first_day::timestamp), date_trunc('month', last_day::timestamp), interval '1 month')::date LOOP
    PERFORM hrms_period_lock(company_id, to_char(period, 'YYYY-MM'));
    IF current_setting('hrms.payroll_write', true) IS DISTINCT FROM 'on' AND EXISTS (
      SELECT 1 FROM "PayrollRun" WHERE "companyId" = company_id AND month = to_char(period, 'YYYY-MM') AND status IN ('PROCESSING', 'COMPLETED', 'LOCKED')
    ) THEN
      RAISE EXCEPTION 'HRMS_PAYROLL_PERIOD_LOCKED' USING ERRCODE = 'P0001';
    END IF;
  END LOOP;
END;
$$ LANGUAGE plpgsql;

CREATE FUNCTION hrms_guard_period_row() RETURNS trigger AS $$
DECLARE company_id text; first_day date; last_day date; row_data record;
BEGIN
  -- Guard both old and new periods when a record is moved.
  FOR row_data IN SELECT * FROM (SELECT CASE WHEN TG_OP <> 'INSERT' THEN row_to_json(OLD) END AS r UNION ALL SELECT CASE WHEN TG_OP <> 'DELETE' THEN row_to_json(NEW) END) AS rows WHERE r IS NOT NULL LOOP
    IF TG_TABLE_NAME IN ('AttendanceRecord', 'OvertimeLog') THEN
      company_id := row_data.r->>'companyId';
    ELSE
      SELECT "companyId" INTO company_id FROM "Employee" WHERE id = row_data.r->>'employeeId';
    END IF;
    IF TG_TABLE_NAME = 'LeaveRequest' THEN
      first_day := (row_data.r->>'startDate')::date; last_day := (row_data.r->>'endDate')::date;
    ELSE
      first_day := (row_data.r->>'date')::date; last_day := first_day;
    END IF;
    PERFORM hrms_check_period(company_id, first_day, last_day);
  END LOOP;
  RETURN COALESCE(NEW, OLD);
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER attendance_period_guard BEFORE INSERT OR UPDATE OR DELETE ON "AttendanceRecord" FOR EACH ROW EXECUTE FUNCTION hrms_guard_period_row();
CREATE TRIGGER overtime_period_guard BEFORE INSERT OR UPDATE OR DELETE ON "OvertimeLog" FOR EACH ROW EXECUTE FUNCTION hrms_guard_period_row();
CREATE TRIGGER leave_period_guard BEFORE INSERT OR UPDATE OR DELETE ON "LeaveRequest" FOR EACH ROW EXECUTE FUNCTION hrms_guard_period_row();
CREATE TRIGGER regularization_period_guard BEFORE INSERT OR UPDATE OR DELETE ON "RegularizationRequest" FOR EACH ROW EXECUTE FUNCTION hrms_guard_period_row();
