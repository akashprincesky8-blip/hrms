-- Monthly attendance lock: once an AttendancePeriod is LOCKED, the month's
-- attendance inputs are read-only in the database itself, whatever route or
-- script tries to change them.
--
-- A LOCKED period covers a row when it belongs to the row's company and the
-- row's month, and either is company-wide (locationId NULL) or is the plant of
-- the row's employee (Employee.locationId, read at write time).
--
-- Exemptions:
--   * payroll's own transaction (hrms.payroll_write = 'on', the same switch
--     the payroll period guard honours): payroll materialises absences and
--     discards its own output inside a locked month;
--   * foreign-key actions (an employee or company being deleted, a shift type
--     removed): they run one trigger level deeper (pg_trigger_depth() > 1),
--     as in the punch-log guard.

-- Exclusive per company/month key. Lock and unlock transitions take it so
-- they wait for in-flight attendance writes (which hold it shared) and every
-- write that starts after them sees the new status.
CREATE OR REPLACE FUNCTION hrms_attendance_lock_key(company_id text, period text) RETURNS bigint AS $$
  SELECT hashtextextended('hrms-attendance-lock:' || company_id || ':' || period, 0);
$$ LANGUAGE sql IMMUTABLE;

CREATE OR REPLACE FUNCTION hrms_attendance_lock_exclusive(company_id text, period text) RETURNS void AS $$
BEGIN
  PERFORM pg_advisory_xact_lock(hrms_attendance_lock_key(company_id, period));
END;
$$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION hrms_attendance_lock_guard() RETURNS trigger AS $$
DECLARE
  r json;
  company_id text;
  plant text;
  period text;
BEGIN
  IF current_setting('hrms.payroll_write', true) = 'on' OR pg_trigger_depth() > 1 THEN
    RETURN COALESCE(NEW, OLD);
  END IF;
  -- Check the old row (update/delete) and the new row (insert/update), so a
  -- record cannot be moved into or out of a locked month either.
  FOR r IN
    SELECT x FROM (
      SELECT CASE WHEN TG_OP <> 'INSERT' THEN row_to_json(OLD) END AS x
      UNION ALL
      SELECT CASE WHEN TG_OP <> 'DELETE' THEN row_to_json(NEW) END
    ) AS rows WHERE x IS NOT NULL
  LOOP
    CONTINUE WHEN r->>'date' IS NULL;
    period := to_char((r->>'date')::date, 'YYYY-MM');
    SELECT e."companyId", e."locationId" INTO company_id, plant FROM "Employee" e WHERE e.id = r->>'employeeId';
    CONTINUE WHEN NOT FOUND;
    company_id := COALESCE(r->>'companyId', company_id);
    PERFORM pg_advisory_xact_lock_shared(hrms_attendance_lock_key(company_id, period));
    IF EXISTS (
      SELECT 1 FROM "AttendancePeriod" p
      WHERE p."companyId" = company_id AND p.month = period AND p.status = 'LOCKED'
        AND (p."locationId" IS NULL OR p."locationId" = plant)
    ) THEN
      RAISE EXCEPTION 'Attendance for % is locked', period USING ERRCODE = 'P0001';
    END IF;
  END LOOP;
  RETURN COALESCE(NEW, OLD);
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER attendance_lock_guard BEFORE INSERT OR UPDATE OR DELETE ON "AttendanceRecord"
  FOR EACH ROW EXECUTE FUNCTION hrms_attendance_lock_guard();
CREATE TRIGGER regularization_lock_guard BEFORE INSERT OR UPDATE OR DELETE ON "RegularizationRequest"
  FOR EACH ROW EXECUTE FUNCTION hrms_attendance_lock_guard();
CREATE TRIGGER late_adjustment_lock_guard BEFORE INSERT OR UPDATE OR DELETE ON "LateAdjustment"
  FOR EACH ROW EXECUTE FUNCTION hrms_attendance_lock_guard();
CREATE TRIGGER attendance_correction_lock_guard BEFORE INSERT OR UPDATE OR DELETE ON "AttendanceCorrection"
  FOR EACH ROW EXECUTE FUNCTION hrms_attendance_lock_guard();
