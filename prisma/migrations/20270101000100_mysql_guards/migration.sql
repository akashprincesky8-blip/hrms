-- Nypun HRMS: database guards on MySQL (port of everything the PostgreSQL
-- migrations did beyond schema.prisma; see prisma/migrations-postgres-archive/).
--
-- HOW TO APPLY
--   * `prisma migrate deploy` applies this file as is (tested on MySQL 8.0.45).
--   * Other runners: send each statement on its own. Statements end with `;`
--     at top level; CREATE PROCEDURE / CREATE TRIGGER bodies (BEGIN ... END)
--     contain inner `;` and must be sent whole, so every compound statement
--     is also followed by an explicit `-- @statement` line (the marker that
--     tests/helpers/sql-split.ts honours). Sending the whole file as one
--     multi-statement query also works (the server parses compound bodies).
--     There is no DELIMITER command anywhere: do not run this through the
--     `mysql` CLI without adding one.
--
-- WHAT IS HERE
--   1. Helper procedures for the period / attendance-lock guards.
--   2. Triggers (one per table and event; PostgreSQL's several triggers per
--      table are merged, in PostgreSQL's firing order).
--   3. CHECK constraints (native where MySQL allows it; emulated in the
--      triggers for columns that carry a foreign-key referential action,
--      which MySQL forbids in CHECK constraints: error 3823).
--   4. Functional unique indexes replacing PostgreSQL partial unique indexes.
--      Each key part is NULL outside the predicate, and NULLs never clash.
--      Index names are the PostgreSQL ones (src/lib/scheduler.ts matches
--      "ScheduledJobRun_one_running"). DATE key parts are indexed as
--      TO_DAYS(<date>) (same uniqueness): MySQL 8.0 fails a DATE-typed
--      functional key part with error 3751 "Data truncated for functional
--      index" when the table has a BEFORE INSERT trigger and the insert leaves
--      a DATETIME DEFAULT CURRENT_TIMESTAMP(3) column to its default.
--
-- LOCKS AND FLAGS (shared with src/lib/db-lock.ts and src/lib/attendance-lock.ts)
--   * Payroll period key   `period:<companyId>:<YYYY-MM>`: row writers hold it
--     shared (hrms_lock_share: SELECT ... FOR SHARE of the HrmsLock row, a
--     record S lock), payroll runs claim it exclusive (hrms_lock_claim:
--     INSERT ... ON DUPLICATE KEY UPDATE, X at once). The app runs READ
--     COMMITTED, where a locking read of a missing row locks nothing, so a
--     writer that finds no row leaves a HrmsLockIntent row (key, connection)
--     instead, and the claim locks and deletes those, waiting for each such
--     writer. Writers never insert into HrmsLock: MySQL pre-locks every table
--     a trigger writes for writing, and then even SELECT ... FOR SHARE of it
--     takes X locks (measured on 8.0.45), which would serialise all writers.
--     Intent rows are per connection, so concurrent writers never wait for
--     each other, on a key's first use or later.
--   * Attendance lock key  `attlock:<companyId>:<YYYY-MM>`: attendance writers
--     hold it shared the same way; locking/unlocking a month takes it exclusive.
--     Triggers take the period key before the attendance key, the same order
--     as the unlock path in attendance-lock.ts.
--   * Payroll's own writes: a row (CONNECTION_ID(), 'payroll_write') in
--     HrmsTxFlag, written by withTxFlag inside the transaction (replaces
--     current_setting('hrms.payroll_write')).
--   * pg_trigger_depth() > 1 (foreign-key actions) needs no replacement:
--     MySQL never fires triggers for cascaded foreign-key actions.
--   * Freshness: the PayrollRun / AttendancePeriod checks are locking reads
--     (FOR SHARE), which always see the latest committed row, whatever the
--     isolation level (a plain read under REPEATABLE READ would read the
--     transaction's snapshot). This stands in for PostgreSQL's
--     serialization failure on a stale snapshot.
--
-- ERRORS: SIGNAL SQLSTATE '45000' (errno 1644) with the PostgreSQL message
-- texts, which src/lib/api.ts maps. Emulated CHECKs signal errno 3819 with
-- MySQL's own "Check constraint '<name>' is violated." text.

-- ===================================================================
-- 1. Helper procedures
-- ===================================================================

-- Shared hold of a lock key (writers). A locking read of an existing HrmsLock
-- row takes a record S lock, so writers of a month run side by side. When
-- the row does not exist yet, READ COMMITTED locks nothing, so the writer
-- leaves its own HrmsLockIntent row (key, connection): an exclusive claim
-- locks those and so waits for this transaction. The second read catches a
-- claim that created the key in between (it then waits for that claim).
-- Never INSERT into HrmsLock here: MySQL pre-locks every table a trigger
-- writes for writing, and then even SELECT ... FOR SHARE of that table takes
-- X locks (measured on 8.0.45), which would serialise all writers of a month.
CREATE PROCEDURE hrms_lock_share(IN k VARCHAR(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci)
BEGIN
  DECLARE n INT DEFAULT 0;
  SELECT COUNT(*) INTO n FROM HrmsLock WHERE lockKey = k FOR SHARE;
  IF n = 0 THEN
    INSERT IGNORE INTO HrmsLockIntent (lockKey, connId) VALUES (k, CONNECTION_ID());
    SELECT COUNT(*) INTO n FROM HrmsLock WHERE lockKey = k FOR SHARE;
  END IF;
END;
-- @statement

-- Exclusive claim of a lock key: X-lock the HrmsLock row in one step
-- (ON DUPLICATE KEY UPDATE, no S -> X upgrade), then lock and remove the
-- key's HrmsLockIntent rows, which waits for every writer that took the key
-- before its row existed. Later writers find the row and wait on it.
-- App code takes exclusive keys with CALL hrms_lock_claim(?) (db-lock.ts).
CREATE PROCEDURE hrms_lock_claim(IN k VARCHAR(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci)
BEGIN
  DECLARE n INT DEFAULT 0;
  INSERT INTO HrmsLock (lockKey) VALUES (k) ON DUPLICATE KEY UPDATE lockKey = lockKey;
  SELECT COUNT(*) INTO n FROM HrmsLockIntent WHERE lockKey = k FOR UPDATE;
  IF n > 0 THEN
    DELETE FROM HrmsLockIntent WHERE lockKey = k;
  END IF;
END;
-- @statement

-- Hold the payroll period key of every month from first_day to last_day
-- (ascending, so multi-month writers never deadlock each other) and set
-- blocked = 1 when one of those months has a PROCESSING / COMPLETED / LOCKED
-- payroll run, unless this transaction is payroll's own (payroll_write flag).
-- Port of hrms_check_period + hrms_period_lock_shared.
CREATE PROCEDURE hrms_period_hold(IN cid VARCHAR(191) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci, IN first_day DATE, IN last_day DATE, INOUT blocked TINYINT)
BEGIN
  DECLARE m DATE;
  DECLARE k VARCHAR(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
  DECLARE n INT DEFAULT 0;
  IF cid IS NOT NULL AND first_day IS NOT NULL AND last_day IS NOT NULL THEN
    SET m = DATE_SUB(first_day, INTERVAL DAYOFMONTH(first_day) - 1 DAY);
    WHILE m <= last_day DO
      SET k = CONCAT('period:', cid, ':', DATE_FORMAT(m, '%Y-%m'));
      CALL hrms_lock_share(k);
      IF NOT EXISTS (SELECT 1 FROM HrmsTxFlag WHERE connId = CONNECTION_ID() AND flag = 'payroll_write') THEN
        SELECT COUNT(*) INTO n FROM PayrollRun
          WHERE companyId = cid AND month = DATE_FORMAT(m, '%Y-%m') AND status IN ('PROCESSING', 'COMPLETED', 'LOCKED')
          FOR SHARE;
        IF n > 0 THEN SET blocked = 1; END IF;
      END IF;
      SET m = DATE_ADD(m, INTERVAL 1 MONTH);
    END WHILE;
  END IF;
END;
-- @statement

-- Same, resolving the company through the employee (hrms_guard_period_row for
-- tables without their own companyId column, or that used the employee's).
CREATE PROCEDURE hrms_period_hold_employee(IN emp VARCHAR(191) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci, IN first_day DATE, IN last_day DATE, INOUT blocked TINYINT)
BEGIN
  DECLARE cid VARCHAR(191) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
  IF emp IS NOT NULL THEN
    SELECT MAX(companyId) INTO cid FROM Employee WHERE id = emp;
    CALL hrms_period_hold(cid, first_day, last_day, blocked);
  END IF;
END;
-- @statement

-- Exclusive claim of a payroll period (hrms_period_lock): payroll runs.
CREATE PROCEDURE hrms_period_claim(IN cid VARCHAR(191) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci, IN period VARCHAR(191) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci)
BEGIN
  IF cid IS NOT NULL AND period IS NOT NULL THEN
    CALL hrms_lock_claim(CONCAT('period:', cid, ':', period));
  END IF;
END;
-- @statement

-- Attendance lock check of one row (hrms_attendance_lock_guard): a LOCKED
-- AttendancePeriod of the row's company and month that is company-wide or
-- the employee's plant makes the row read-only. Skipped for payroll's own
-- transaction, for rows without a date and for unknown employees (as in
-- PostgreSQL). Sets locked_month to the first locked month found.
CREATE PROCEDURE hrms_attendance_hold(IN row_company VARCHAR(191) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci, IN emp VARCHAR(191) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci, IN d DATE, INOUT locked_month VARCHAR(7) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci)
BEGIN
  DECLARE cid VARCHAR(191) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
  DECLARE plant VARCHAR(191) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
  DECLARE p VARCHAR(7) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
  DECLARE k VARCHAR(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
  DECLARE n INT DEFAULT 0;
  IF d IS NOT NULL AND locked_month IS NULL
     AND NOT EXISTS (SELECT 1 FROM HrmsTxFlag WHERE connId = CONNECTION_ID() AND flag = 'payroll_write') THEN
    SELECT COUNT(*), MAX(companyId), MAX(locationId) INTO n, cid, plant FROM Employee WHERE id = emp;
    IF n > 0 THEN
      SET cid = COALESCE(row_company, cid);
      SET p = DATE_FORMAT(d, '%Y-%m');
      SET k = CONCAT('attlock:', cid, ':', p);
      CALL hrms_lock_share(k);
      SELECT COUNT(*) INTO n FROM AttendancePeriod
        WHERE companyId = cid AND month = p AND status = 'LOCKED' AND (locationId IS NULL OR locationId = plant)
        FOR SHARE;
      IF n > 0 THEN SET locked_month = p; END IF;
    END IF;
  END IF;
END;
-- @statement

-- Raise the guard errors, attendance lock first (PostgreSQL fired the
-- *_lock_guard triggers before the *_period_guard triggers: alphabetical).
CREATE PROCEDURE hrms_guard_raise(IN blocked TINYINT, IN locked_month VARCHAR(7) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci)
BEGIN
  DECLARE msg VARCHAR(128) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
  IF locked_month IS NOT NULL THEN
    SET msg = CONCAT('Attendance for ', locked_month, ' is locked');
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = msg;
  END IF;
  IF blocked = 1 THEN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'HRMS_PAYROLL_PERIOD_LOCKED';
  END IF;
END;
-- @statement

-- MySQL-style CHECK failure for checks emulated in triggers (same errno and
-- text as a native CHECK constraint violation).
CREATE PROCEDURE hrms_check_failed(IN constraint_name VARCHAR(64) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci)
BEGIN
  DECLARE msg VARCHAR(128) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
  SET msg = CONCAT('Check constraint ''', constraint_name, ''' is violated.');
  SIGNAL SQLSTATE 'HY000' SET MESSAGE_TEXT = msg, MYSQL_ERRNO = 3819;
END;
-- @statement

-- ===================================================================
-- 2. Triggers
-- ===================================================================

-- ---- PayrollRun: payroll_run_period_guard (exclusive period claim) ----
CREATE TRIGGER PayrollRun_guard_bi BEFORE INSERT ON PayrollRun FOR EACH ROW
BEGIN
  CALL hrms_period_claim(NEW.companyId, NEW.month);
END;
-- @statement
CREATE TRIGGER PayrollRun_guard_bu BEFORE UPDATE ON PayrollRun FOR EACH ROW
BEGIN
  CALL hrms_period_claim(OLD.companyId, OLD.month);
  IF NOT (NEW.companyId <=> OLD.companyId AND NEW.month <=> OLD.month) THEN
    CALL hrms_period_claim(NEW.companyId, NEW.month);
  END IF;
END;
-- @statement
CREATE TRIGGER PayrollRun_guard_bd BEFORE DELETE ON PayrollRun FOR EACH ROW
BEGIN
  CALL hrms_period_claim(OLD.companyId, OLD.month);
END;
-- @statement

-- ---- AttendanceRecord: attendance_lock_guard + attendance_period_guard ----
CREATE TRIGGER AttendanceRecord_guard_bi BEFORE INSERT ON AttendanceRecord FOR EACH ROW
BEGIN
  DECLARE blocked TINYINT DEFAULT 0;
  DECLARE locked_month VARCHAR(7) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci DEFAULT NULL;
  CALL hrms_period_hold(NEW.companyId, NEW.date, NEW.date, blocked);
  CALL hrms_attendance_hold(NEW.companyId, NEW.employeeId, NEW.date, locked_month);
  CALL hrms_guard_raise(blocked, locked_month);
END;
-- @statement
CREATE TRIGGER AttendanceRecord_guard_bu BEFORE UPDATE ON AttendanceRecord FOR EACH ROW
BEGIN
  DECLARE blocked TINYINT DEFAULT 0;
  DECLARE locked_month VARCHAR(7) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci DEFAULT NULL;
  DECLARE moved TINYINT DEFAULT NOT (NEW.companyId <=> OLD.companyId AND NEW.employeeId <=> OLD.employeeId AND NEW.date <=> OLD.date);
  CALL hrms_period_hold(OLD.companyId, OLD.date, OLD.date, blocked);
  IF moved THEN CALL hrms_period_hold(NEW.companyId, NEW.date, NEW.date, blocked); END IF;
  CALL hrms_attendance_hold(OLD.companyId, OLD.employeeId, OLD.date, locked_month);
  IF moved THEN CALL hrms_attendance_hold(NEW.companyId, NEW.employeeId, NEW.date, locked_month); END IF;
  CALL hrms_guard_raise(blocked, locked_month);
END;
-- @statement
CREATE TRIGGER AttendanceRecord_guard_bd BEFORE DELETE ON AttendanceRecord FOR EACH ROW
BEGIN
  DECLARE blocked TINYINT DEFAULT 0;
  DECLARE locked_month VARCHAR(7) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci DEFAULT NULL;
  CALL hrms_period_hold(OLD.companyId, OLD.date, OLD.date, blocked);
  CALL hrms_attendance_hold(OLD.companyId, OLD.employeeId, OLD.date, locked_month);
  CALL hrms_guard_raise(blocked, locked_month);
END;
-- @statement

-- ---- OvertimeLog: overtime_attendance_lock_guard + overtime_period_guard ----
CREATE TRIGGER OvertimeLog_guard_bi BEFORE INSERT ON OvertimeLog FOR EACH ROW
BEGIN
  DECLARE blocked TINYINT DEFAULT 0;
  DECLARE locked_month VARCHAR(7) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci DEFAULT NULL;
  CALL hrms_period_hold(NEW.companyId, NEW.date, NEW.date, blocked);
  CALL hrms_attendance_hold(NEW.companyId, NEW.employeeId, NEW.date, locked_month);
  CALL hrms_guard_raise(blocked, locked_month);
END;
-- @statement
CREATE TRIGGER OvertimeLog_guard_bu BEFORE UPDATE ON OvertimeLog FOR EACH ROW
BEGIN
  DECLARE blocked TINYINT DEFAULT 0;
  DECLARE locked_month VARCHAR(7) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci DEFAULT NULL;
  DECLARE moved TINYINT DEFAULT NOT (NEW.companyId <=> OLD.companyId AND NEW.employeeId <=> OLD.employeeId AND NEW.date <=> OLD.date);
  CALL hrms_period_hold(OLD.companyId, OLD.date, OLD.date, blocked);
  IF moved THEN CALL hrms_period_hold(NEW.companyId, NEW.date, NEW.date, blocked); END IF;
  CALL hrms_attendance_hold(OLD.companyId, OLD.employeeId, OLD.date, locked_month);
  IF moved THEN CALL hrms_attendance_hold(NEW.companyId, NEW.employeeId, NEW.date, locked_month); END IF;
  CALL hrms_guard_raise(blocked, locked_month);
END;
-- @statement
CREATE TRIGGER OvertimeLog_guard_bd BEFORE DELETE ON OvertimeLog FOR EACH ROW
BEGIN
  DECLARE blocked TINYINT DEFAULT 0;
  DECLARE locked_month VARCHAR(7) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci DEFAULT NULL;
  CALL hrms_period_hold(OLD.companyId, OLD.date, OLD.date, blocked);
  CALL hrms_attendance_hold(OLD.companyId, OLD.employeeId, OLD.date, locked_month);
  CALL hrms_guard_raise(blocked, locked_month);
END;
-- @statement

-- ---- HourExtensionRequest: hour_extension_attendance_lock_guard + hour_extension_period_guard ----
-- (the period guard resolved the company through the employee, the lock
-- guard preferred the row's companyId: kept as in PostgreSQL)
CREATE TRIGGER HourExtensionRequest_guard_bi BEFORE INSERT ON HourExtensionRequest FOR EACH ROW
BEGIN
  DECLARE blocked TINYINT DEFAULT 0;
  DECLARE locked_month VARCHAR(7) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci DEFAULT NULL;
  CALL hrms_period_hold_employee(NEW.employeeId, NEW.date, NEW.date, blocked);
  CALL hrms_attendance_hold(NEW.companyId, NEW.employeeId, NEW.date, locked_month);
  CALL hrms_guard_raise(blocked, locked_month);
END;
-- @statement
CREATE TRIGGER HourExtensionRequest_guard_bu BEFORE UPDATE ON HourExtensionRequest FOR EACH ROW
BEGIN
  DECLARE blocked TINYINT DEFAULT 0;
  DECLARE locked_month VARCHAR(7) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci DEFAULT NULL;
  DECLARE moved TINYINT DEFAULT NOT (NEW.companyId <=> OLD.companyId AND NEW.employeeId <=> OLD.employeeId AND NEW.date <=> OLD.date);
  CALL hrms_period_hold_employee(OLD.employeeId, OLD.date, OLD.date, blocked);
  IF moved THEN CALL hrms_period_hold_employee(NEW.employeeId, NEW.date, NEW.date, blocked); END IF;
  CALL hrms_attendance_hold(OLD.companyId, OLD.employeeId, OLD.date, locked_month);
  IF moved THEN CALL hrms_attendance_hold(NEW.companyId, NEW.employeeId, NEW.date, locked_month); END IF;
  CALL hrms_guard_raise(blocked, locked_month);
END;
-- @statement
CREATE TRIGGER HourExtensionRequest_guard_bd BEFORE DELETE ON HourExtensionRequest FOR EACH ROW
BEGIN
  DECLARE blocked TINYINT DEFAULT 0;
  DECLARE locked_month VARCHAR(7) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci DEFAULT NULL;
  CALL hrms_period_hold_employee(OLD.employeeId, OLD.date, OLD.date, blocked);
  CALL hrms_attendance_hold(OLD.companyId, OLD.employeeId, OLD.date, locked_month);
  CALL hrms_guard_raise(blocked, locked_month);
END;
-- @statement

-- ---- RegularizationRequest: regularization_lock_guard + regularization_period_guard ----
CREATE TRIGGER RegularizationRequest_guard_bi BEFORE INSERT ON RegularizationRequest FOR EACH ROW
BEGIN
  DECLARE blocked TINYINT DEFAULT 0;
  DECLARE locked_month VARCHAR(7) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci DEFAULT NULL;
  CALL hrms_period_hold_employee(NEW.employeeId, NEW.date, NEW.date, blocked);
  CALL hrms_attendance_hold(NULL, NEW.employeeId, NEW.date, locked_month);
  CALL hrms_guard_raise(blocked, locked_month);
END;
-- @statement
CREATE TRIGGER RegularizationRequest_guard_bu BEFORE UPDATE ON RegularizationRequest FOR EACH ROW
BEGIN
  DECLARE blocked TINYINT DEFAULT 0;
  DECLARE locked_month VARCHAR(7) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci DEFAULT NULL;
  DECLARE moved TINYINT DEFAULT NOT (NEW.employeeId <=> OLD.employeeId AND NEW.date <=> OLD.date);
  CALL hrms_period_hold_employee(OLD.employeeId, OLD.date, OLD.date, blocked);
  IF moved THEN CALL hrms_period_hold_employee(NEW.employeeId, NEW.date, NEW.date, blocked); END IF;
  CALL hrms_attendance_hold(NULL, OLD.employeeId, OLD.date, locked_month);
  IF moved THEN CALL hrms_attendance_hold(NULL, NEW.employeeId, NEW.date, locked_month); END IF;
  CALL hrms_guard_raise(blocked, locked_month);
END;
-- @statement
CREATE TRIGGER RegularizationRequest_guard_bd BEFORE DELETE ON RegularizationRequest FOR EACH ROW
BEGIN
  DECLARE blocked TINYINT DEFAULT 0;
  DECLARE locked_month VARCHAR(7) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci DEFAULT NULL;
  CALL hrms_period_hold_employee(OLD.employeeId, OLD.date, OLD.date, blocked);
  CALL hrms_attendance_hold(NULL, OLD.employeeId, OLD.date, locked_month);
  CALL hrms_guard_raise(blocked, locked_month);
END;
-- @statement

-- ---- LateAdjustment: late_adjustment_lock_guard + late_period_guard ----
CREATE TRIGGER LateAdjustment_guard_bi BEFORE INSERT ON LateAdjustment FOR EACH ROW
BEGIN
  DECLARE blocked TINYINT DEFAULT 0;
  DECLARE locked_month VARCHAR(7) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci DEFAULT NULL;
  CALL hrms_period_hold_employee(NEW.employeeId, NEW.date, NEW.date, blocked);
  CALL hrms_attendance_hold(NULL, NEW.employeeId, NEW.date, locked_month);
  CALL hrms_guard_raise(blocked, locked_month);
END;
-- @statement
CREATE TRIGGER LateAdjustment_guard_bu BEFORE UPDATE ON LateAdjustment FOR EACH ROW
BEGIN
  DECLARE blocked TINYINT DEFAULT 0;
  DECLARE locked_month VARCHAR(7) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci DEFAULT NULL;
  DECLARE moved TINYINT DEFAULT NOT (NEW.employeeId <=> OLD.employeeId AND NEW.date <=> OLD.date);
  CALL hrms_period_hold_employee(OLD.employeeId, OLD.date, OLD.date, blocked);
  IF moved THEN CALL hrms_period_hold_employee(NEW.employeeId, NEW.date, NEW.date, blocked); END IF;
  CALL hrms_attendance_hold(NULL, OLD.employeeId, OLD.date, locked_month);
  IF moved THEN CALL hrms_attendance_hold(NULL, NEW.employeeId, NEW.date, locked_month); END IF;
  CALL hrms_guard_raise(blocked, locked_month);
END;
-- @statement
CREATE TRIGGER LateAdjustment_guard_bd BEFORE DELETE ON LateAdjustment FOR EACH ROW
BEGIN
  DECLARE blocked TINYINT DEFAULT 0;
  DECLARE locked_month VARCHAR(7) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci DEFAULT NULL;
  CALL hrms_period_hold_employee(OLD.employeeId, OLD.date, OLD.date, blocked);
  CALL hrms_attendance_hold(NULL, OLD.employeeId, OLD.date, locked_month);
  CALL hrms_guard_raise(blocked, locked_month);
END;
-- @statement

-- ---- AttendanceCorrection: attendance_correction_lock_guard (no period guard in PostgreSQL) ----
CREATE TRIGGER AttendanceCorrection_guard_bi BEFORE INSERT ON AttendanceCorrection FOR EACH ROW
BEGIN
  DECLARE locked_month VARCHAR(7) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci DEFAULT NULL;
  CALL hrms_attendance_hold(NEW.companyId, NEW.employeeId, NEW.date, locked_month);
  CALL hrms_guard_raise(0, locked_month);
END;
-- @statement
CREATE TRIGGER AttendanceCorrection_guard_bu BEFORE UPDATE ON AttendanceCorrection FOR EACH ROW
BEGIN
  DECLARE locked_month VARCHAR(7) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci DEFAULT NULL;
  CALL hrms_attendance_hold(OLD.companyId, OLD.employeeId, OLD.date, locked_month);
  IF NOT (NEW.companyId <=> OLD.companyId AND NEW.employeeId <=> OLD.employeeId AND NEW.date <=> OLD.date) THEN
    CALL hrms_attendance_hold(NEW.companyId, NEW.employeeId, NEW.date, locked_month);
  END IF;
  CALL hrms_guard_raise(0, locked_month);
END;
-- @statement
CREATE TRIGGER AttendanceCorrection_guard_bd BEFORE DELETE ON AttendanceCorrection FOR EACH ROW
BEGIN
  DECLARE locked_month VARCHAR(7) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci DEFAULT NULL;
  CALL hrms_attendance_hold(OLD.companyId, OLD.employeeId, OLD.date, locked_month);
  CALL hrms_guard_raise(0, locked_month);
END;
-- @statement

-- ---- LeaveRequest: leave_period_guard (startDate .. endDate) ----
CREATE TRIGGER LeaveRequest_guard_bi BEFORE INSERT ON LeaveRequest FOR EACH ROW
BEGIN
  DECLARE blocked TINYINT DEFAULT 0;
  CALL hrms_period_hold_employee(NEW.employeeId, NEW.startDate, NEW.endDate, blocked);
  CALL hrms_guard_raise(blocked, NULL);
END;
-- @statement
CREATE TRIGGER LeaveRequest_guard_bu BEFORE UPDATE ON LeaveRequest FOR EACH ROW
BEGIN
  DECLARE blocked TINYINT DEFAULT 0;
  CALL hrms_period_hold_employee(OLD.employeeId, OLD.startDate, OLD.endDate, blocked);
  IF NOT (NEW.employeeId <=> OLD.employeeId AND NEW.startDate <=> OLD.startDate AND NEW.endDate <=> OLD.endDate) THEN
    CALL hrms_period_hold_employee(NEW.employeeId, NEW.startDate, NEW.endDate, blocked);
  END IF;
  CALL hrms_guard_raise(blocked, NULL);
END;
-- @statement
CREATE TRIGGER LeaveRequest_guard_bd BEFORE DELETE ON LeaveRequest FOR EACH ROW
BEGIN
  DECLARE blocked TINYINT DEFAULT 0;
  CALL hrms_period_hold_employee(OLD.employeeId, OLD.startDate, OLD.endDate, blocked);
  CALL hrms_guard_raise(blocked, NULL);
END;
-- @statement

-- ---- GatePass: gate_period_guard ----
CREATE TRIGGER GatePass_guard_bi BEFORE INSERT ON GatePass FOR EACH ROW
BEGIN
  DECLARE blocked TINYINT DEFAULT 0;
  CALL hrms_period_hold_employee(NEW.employeeId, NEW.date, NEW.date, blocked);
  CALL hrms_guard_raise(blocked, NULL);
END;
-- @statement
CREATE TRIGGER GatePass_guard_bu BEFORE UPDATE ON GatePass FOR EACH ROW
BEGIN
  DECLARE blocked TINYINT DEFAULT 0;
  CALL hrms_period_hold_employee(OLD.employeeId, OLD.date, OLD.date, blocked);
  IF NOT (NEW.employeeId <=> OLD.employeeId AND NEW.date <=> OLD.date) THEN
    CALL hrms_period_hold_employee(NEW.employeeId, NEW.date, NEW.date, blocked);
  END IF;
  CALL hrms_guard_raise(blocked, NULL);
END;
-- @statement
CREATE TRIGGER GatePass_guard_bd BEFORE DELETE ON GatePass FOR EACH ROW
BEGIN
  DECLARE blocked TINYINT DEFAULT 0;
  CALL hrms_period_hold_employee(OLD.employeeId, OLD.date, OLD.date, blocked);
  CALL hrms_guard_raise(blocked, NULL);
END;
-- @statement

-- ---- SiteAssignment: assignment_period_guard ----
CREATE TRIGGER SiteAssignment_guard_bi BEFORE INSERT ON SiteAssignment FOR EACH ROW
BEGIN
  DECLARE blocked TINYINT DEFAULT 0;
  CALL hrms_period_hold_employee(NEW.employeeId, NEW.date, NEW.date, blocked);
  CALL hrms_guard_raise(blocked, NULL);
END;
-- @statement
CREATE TRIGGER SiteAssignment_guard_bu BEFORE UPDATE ON SiteAssignment FOR EACH ROW
BEGIN
  DECLARE blocked TINYINT DEFAULT 0;
  CALL hrms_period_hold_employee(OLD.employeeId, OLD.date, OLD.date, blocked);
  IF NOT (NEW.employeeId <=> OLD.employeeId AND NEW.date <=> OLD.date) THEN
    CALL hrms_period_hold_employee(NEW.employeeId, NEW.date, NEW.date, blocked);
  END IF;
  CALL hrms_guard_raise(blocked, NULL);
END;
-- @statement
CREATE TRIGGER SiteAssignment_guard_bd BEFORE DELETE ON SiteAssignment FOR EACH ROW
BEGIN
  DECLARE blocked TINYINT DEFAULT 0;
  CALL hrms_period_hold_employee(OLD.employeeId, OLD.date, OLD.date, blocked);
  CALL hrms_guard_raise(blocked, NULL);
END;
-- @statement

-- ---- AdvanceDue: due_period_guard + CHECK advance_one_destination (emulated: runId / settlementId are FK columns) ----
CREATE TRIGGER AdvanceDue_guard_bi BEFORE INSERT ON AdvanceDue FOR EACH ROW
BEGIN
  DECLARE blocked TINYINT DEFAULT 0;
  CALL hrms_period_hold_employee(NEW.employeeId, NEW.date, NEW.date, blocked);
  CALL hrms_guard_raise(blocked, NULL);
  IF NOT (NEW.runId IS NULL OR NEW.settlementId IS NULL) THEN CALL hrms_check_failed('advance_one_destination'); END IF;
END;
-- @statement
CREATE TRIGGER AdvanceDue_guard_bu BEFORE UPDATE ON AdvanceDue FOR EACH ROW
BEGIN
  DECLARE blocked TINYINT DEFAULT 0;
  CALL hrms_period_hold_employee(OLD.employeeId, OLD.date, OLD.date, blocked);
  IF NOT (NEW.employeeId <=> OLD.employeeId AND NEW.date <=> OLD.date) THEN
    CALL hrms_period_hold_employee(NEW.employeeId, NEW.date, NEW.date, blocked);
  END IF;
  CALL hrms_guard_raise(blocked, NULL);
  IF NOT (NEW.runId IS NULL OR NEW.settlementId IS NULL) THEN CALL hrms_check_failed('advance_one_destination'); END IF;
END;
-- @statement
CREATE TRIGGER AdvanceDue_guard_bd BEFORE DELETE ON AdvanceDue FOR EACH ROW
BEGIN
  DECLARE blocked TINYINT DEFAULT 0;
  CALL hrms_period_hold_employee(OLD.employeeId, OLD.date, OLD.date, blocked);
  CALL hrms_guard_raise(blocked, NULL);
END;
-- @statement

-- ---- ContractorWorker: contractor_period_guard + contractor_tenant (hrms_validate_worker)
--      + CHECK roster_month (emulated: employeeId is an FK column) ----
CREATE TRIGGER ContractorWorker_guard_bi BEFORE INSERT ON ContractorWorker FOR EACH ROW
BEGIN
  DECLARE blocked TINYINT DEFAULT 0;
  CALL hrms_period_hold_employee(NEW.employeeId, NEW.date, NEW.date, blocked);
  CALL hrms_guard_raise(blocked, NULL);
  IF NEW.employeeId IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM Employee e JOIN Contractor c ON e.companyId = c.companyId
    WHERE e.id = NEW.employeeId AND c.id = NEW.contractorId
  ) THEN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'Invalid contractor assignment';
  END IF;
  IF NOT ((NEW.employeeId IS NULL AND NEW.date IS NULL) OR (NEW.employeeId IS NOT NULL AND NEW.date IS NOT NULL AND DAYOFMONTH(NEW.date) = 1)) THEN
    CALL hrms_check_failed('roster_month');
  END IF;
END;
-- @statement
CREATE TRIGGER ContractorWorker_guard_bu BEFORE UPDATE ON ContractorWorker FOR EACH ROW
BEGIN
  DECLARE blocked TINYINT DEFAULT 0;
  CALL hrms_period_hold_employee(OLD.employeeId, OLD.date, OLD.date, blocked);
  IF NOT (NEW.employeeId <=> OLD.employeeId AND NEW.date <=> OLD.date) THEN
    CALL hrms_period_hold_employee(NEW.employeeId, NEW.date, NEW.date, blocked);
  END IF;
  CALL hrms_guard_raise(blocked, NULL);
  IF NEW.employeeId IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM Employee e JOIN Contractor c ON e.companyId = c.companyId
    WHERE e.id = NEW.employeeId AND c.id = NEW.contractorId
  ) THEN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'Invalid contractor assignment';
  END IF;
  IF NOT ((NEW.employeeId IS NULL AND NEW.date IS NULL) OR (NEW.employeeId IS NOT NULL AND NEW.date IS NOT NULL AND DAYOFMONTH(NEW.date) = 1)) THEN
    CALL hrms_check_failed('roster_month');
  END IF;
END;
-- @statement
CREATE TRIGGER ContractorWorker_guard_bd BEFORE DELETE ON ContractorWorker FOR EACH ROW
BEGIN
  DECLARE blocked TINYINT DEFAULT 0;
  CALL hrms_period_hold_employee(OLD.employeeId, OLD.date, OLD.date, blocked);
  CALL hrms_guard_raise(blocked, NULL);
END;
-- @statement

-- ---- CompensationPolicy: compensation_guard (hrms_compensation_guard) ----
CREATE TRIGGER CompensationPolicy_guard_bi BEFORE INSERT ON CompensationPolicy FOR EACH ROW
BEGIN
  DECLARE blocked TINYINT DEFAULT 0;
  IF NEW.status <> 'REJECTED' THEN
    CALL hrms_period_hold_employee(NEW.employeeId, NEW.date, NEW.expires, blocked);
    CALL hrms_guard_raise(blocked, NULL);
  END IF;
END;
-- @statement
CREATE TRIGGER CompensationPolicy_guard_bu BEFORE UPDATE ON CompensationPolicy FOR EACH ROW
BEGIN
  DECLARE blocked TINYINT DEFAULT 0;
  IF OLD.status <> 'PENDING' THEN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'Reviewed policies are immutable';
  END IF;
  IF NEW.status <> 'REJECTED' THEN
    CALL hrms_period_hold_employee(NEW.employeeId, NEW.date, NEW.expires, blocked);
    CALL hrms_guard_raise(blocked, NULL);
  END IF;
END;
-- @statement
CREATE TRIGGER CompensationPolicy_guard_bd BEFORE DELETE ON CompensationPolicy FOR EACH ROW
BEGIN
  IF OLD.status <> 'PENDING' THEN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'Reviewed policies are immutable';
  END IF;
  SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'Reject policy instead of deleting';
END;
-- @statement

-- ---- PunchLog: PunchLog_append_only (hrms_punch_log_append_only) ----
-- Byte-exact comparisons (CAST AS BINARY): the column collation is
-- case-insensitive, PostgreSQL's text comparison was not.
CREATE TRIGGER PunchLog_append_only_bu BEFORE UPDATE ON PunchLog FOR EACH ROW
BEGIN
  IF NOT (CAST(NEW.companyId AS BINARY) <=> CAST(OLD.companyId AS BINARY))
     OR NOT (NEW.punchedAt <=> OLD.punchedAt)
     OR NOT (CAST(NEW.deviceId AS BINARY) <=> CAST(OLD.deviceId AS BINARY))
     OR NOT (CAST(NEW.employeeCode AS BINARY) <=> CAST(OLD.employeeCode AS BINARY))
     OR NOT (NEW.direction <=> OLD.direction)
     OR NOT (NEW.source <=> OLD.source)
     OR NOT (CAST(NEW.dedupeKey AS BINARY) <=> CAST(OLD.dedupeKey AS BINARY)) THEN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'Raw punch logs are append-only';
  END IF;
END;
-- @statement
CREATE TRIGGER PunchLog_append_only_bd BEFORE DELETE ON PunchLog FOR EACH ROW
BEGIN
  SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'Raw punch logs cannot be deleted';
END;
-- @statement

-- ---- StatutoryRule: StatutoryRule_immutable + StatutoryRule_no_delete ----
CREATE TRIGGER StatutoryRule_immutable_bu BEFORE UPDATE ON StatutoryRule FOR EACH ROW
BEGIN
  IF OLD.status = 'PUBLISHED' THEN
    IF NEW.status NOT IN ('PUBLISHED', 'RETIRED')
       OR NOT (NEW.payloadJson <=> OLD.payloadJson)
       OR NOT (CAST(NEW.kind AS BINARY) <=> CAST(OLD.kind AS BINARY))
       OR NOT (CAST(NEW.state AS BINARY) <=> CAST(OLD.state AS BINARY))
       OR NOT (NEW.effectiveFrom <=> OLD.effectiveFrom)
       OR NOT (CAST(NEW.sourceRef AS BINARY) <=> CAST(OLD.sourceRef AS BINARY)) THEN
      SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'Published statutory rules are immutable; publish a new version';
    END IF;
  END IF;
  IF OLD.status = 'RETIRED' AND NEW.status <> 'RETIRED' THEN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'A retired statutory rule cannot be reopened';
  END IF;
END;
-- @statement
CREATE TRIGGER StatutoryRule_no_delete_bd BEFORE DELETE ON StatutoryRule FOR EACH ROW
BEGIN
  IF OLD.status IN ('PUBLISHED', 'RETIRED') THEN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'Published statutory rules cannot be deleted';
  END IF;
END;
-- @statement

-- ---- Document: CHECK Document_employee_owner (emulated: employeeId is an FK column) ----
CREATE TRIGGER Document_check_bi BEFORE INSERT ON Document FOR EACH ROW
BEGIN
  IF NOT (NEW.ownerKind <> 'EMPLOYEE' OR NEW.employeeId IS NOT NULL) THEN CALL hrms_check_failed('Document_employee_owner'); END IF;
END;
-- @statement
CREATE TRIGGER Document_check_bu BEFORE UPDATE ON Document FOR EACH ROW
BEGIN
  IF NOT (NEW.ownerKind <> 'EMPLOYEE' OR NEW.employeeId IS NOT NULL) THEN CALL hrms_check_failed('Document_employee_owner'); END IF;
END;
-- @statement

-- ---- FineRecovery: CHECK FineRecovery_one_target (emulated: payslipId / exitCaseId are FK columns) ----
CREATE TRIGGER FineRecovery_check_bi BEFORE INSERT ON FineRecovery FOR EACH ROW
BEGIN
  IF (NEW.payslipId IS NULL) = (NEW.exitCaseId IS NULL) THEN CALL hrms_check_failed('FineRecovery_one_target'); END IF;
END;
-- @statement
CREATE TRIGGER FineRecovery_check_bu BEFORE UPDATE ON FineRecovery FOR EACH ROW
BEGIN
  IF (NEW.payslipId IS NULL) = (NEW.exitCaseId IS NULL) THEN CALL hrms_check_failed('FineRecovery_one_target'); END IF;
END;
-- @statement

-- ===================================================================
-- 3. CHECK constraints (native; names as in PostgreSQL, inline checks use
--    PostgreSQL's generated <table>_<column>_check names)
-- ===================================================================
ALTER TABLE PlatformAdmin ADD CONSTRAINT PlatformAdmin_slot_check CHECK (slot BETWEEN 1 AND 3);
ALTER TABLE PlatformPlan ADD CONSTRAINT platform_plan_nonnegative CHECK (monthlyPrice >= 0 AND annualPrice >= 0);
ALTER TABLE Company ADD CONSTRAINT Company_billingCycle_check CHECK (billingCycle IN ('MONTHLY', 'ANNUAL'));
ALTER TABLE AttendanceRecord ADD CONSTRAINT AttendanceRecord_adjustedMinutes_check CHECK (adjustedMinutes >= 0);
ALTER TABLE SalaryRevision ADD CONSTRAINT SalaryRevision_basicAmount_check CHECK (basicAmount >= 0);
ALTER TABLE LateAdjustment ADD CONSTRAINT LateAdjustment_requestedMinutes_check CHECK (requestedMinutes > 0);
ALTER TABLE LateAdjustment ADD CONSTRAINT LateAdjustment_approvedMinutes_check CHECK (approvedMinutes BETWEEN 0 AND requestedMinutes);
ALTER TABLE WorkSite ADD CONSTRAINT WorkSite_lat_check CHECK (lat BETWEEN -90 AND 90);
ALTER TABLE WorkSite ADD CONSTRAINT WorkSite_lng_check CHECK (lng BETWEEN -180 AND 180);
ALTER TABLE WorkSite ADD CONSTRAINT WorkSite_radius_check CHECK (radius > 0);
ALTER TABLE SalaryAdvance ADD CONSTRAINT SalaryAdvance_amount_check CHECK (amount > 0);
ALTER TABLE AdvanceDue ADD CONSTRAINT AdvanceDue_amount_check CHECK (amount > 0);
ALTER TABLE CashEntry ADD CONSTRAINT CashEntry_amount_check CHECK (amount <> 0);
ALTER TABLE TaskAttachment ADD CONSTRAINT TaskAttachment_size_check CHECK (size > 0 AND size <= 2097152);
ALTER TABLE ExitCase ADD CONSTRAINT exit_payment_order CHECK (paidOn IS NULL OR paidOn >= lastDay);
ALTER TABLE CompensationPolicy ADD CONSTRAINT CompensationPolicy_check CHECK (expires >= `date`);
ALTER TABLE SupplierInvoice ADD CONSTRAINT SupplierInvoice_taxable_check CHECK (taxable >= 0);
ALTER TABLE SupplierInvoice ADD CONSTRAINT SupplierInvoice_gst_check CHECK (gst >= 0);
ALTER TABLE SupplierInvoice ADD CONSTRAINT SupplierInvoice_other_check CHECK (other >= 0);
ALTER TABLE SupplierInvoice ADD CONSTRAINT SupplierInvoice_check CHECK (total = taxable + gst + other);
ALTER TABLE SupplierInvoice ADD CONSTRAINT SupplierInvoice_status_check CHECK (status IN ('PENDING', 'APPROVED', 'PAID', 'REJECTED'));
ALTER TABLE InvoiceReconciliation ADD CONSTRAINT InvoiceReconciliation_grossPaid_check CHECK (grossPaid >= 0);
ALTER TABLE InvoiceReconciliation ADD CONSTRAINT InvoiceReconciliation_employerCost_check CHECK (employerCost >= 0);
-- vector was DOUBLE PRECISION[] with array_length(vector, 1) = 128; now a JSON array.
ALTER TABLE FaceTemplate ADD CONSTRAINT face_vector_size CHECK (JSON_TYPE(vector) = 'ARRAY' AND JSON_LENGTH(vector) = 128);
ALTER TABLE HourExtensionRequest ADD CONSTRAINT HourExtensionRequest_requestedMinutes_check CHECK (requestedMinutes > 0);
ALTER TABLE LeaveEncashment ADD CONSTRAINT LeaveEncashment_amount_nonneg CHECK (days > 0 AND ratePerDay >= 0 AND amount >= 0);
ALTER TABLE CanteenConsumption ADD CONSTRAINT CanteenConsumption_amount_nonneg CHECK (quantity > 0 AND rate >= 0 AND amount >= 0);
ALTER TABLE SalaryIncrement ADD CONSTRAINT SalaryIncrement_basic_nonneg CHECK (oldBasic >= 0 AND newBasic >= 0);
ALTER TABLE JobRequisition ADD CONSTRAINT JobRequisition_headcount_pos CHECK (headcount > 0 AND filledCount >= 0 AND filledCount <= headcount);
ALTER TABLE AssetRecovery ADD CONSTRAINT AssetRecovery_amounts_nonneg CHECK (bookValue >= 0 AND proposedAmount >= 0 AND (approvedAmount IS NULL OR approvedAmount >= 0) AND conditionFactor >= 0 AND conditionFactor <= 1);
ALTER TABLE Offer ADD CONSTRAINT Offer_amounts_nonneg CHECK (basicMonthly >= 0 AND ctcAnnual >= 0);
ALTER TABLE FineRecovery ADD CONSTRAINT FineRecovery_amount_nonzero CHECK (amount <> 0);
ALTER TABLE SafetyIncident ADD CONSTRAINT SafetyIncident_lostDays_nonneg CHECK (lostDays IS NULL OR lostDays >= 0);
ALTER TABLE Employee ADD CONSTRAINT Employee_skillCategory_known CHECK (skillCategory IS NULL OR skillCategory IN ('UNSKILLED', 'SEMI_SKILLED', 'SKILLED', 'HIGHLY_SKILLED', 'CLERICAL'));
ALTER TABLE Document ADD CONSTRAINT Document_ownerKind_known CHECK (ownerKind IN ('EMPLOYEE', 'CANDIDATE', 'CONTRACTOR'));
ALTER TABLE LeaveType ADD CONSTRAINT LeaveType_accrualMode_known CHECK (accrualMode IN ('ANNUAL', 'MONTHLY'));
ALTER TABLE CompOffCredit ADD CONSTRAINT CompOffCredit_amounts CHECK (days > 0 AND usedDays >= 0 AND expiredDays >= 0 AND usedDays + expiredDays <= days);

-- ===================================================================
-- 4. Functional unique indexes (PostgreSQL partial unique indexes)
-- ===================================================================
CREATE UNIQUE INDEX late_pending_day ON LateAdjustment ((CASE WHEN status = 'PENDING' THEN employeeId END), (CASE WHEN status = 'PENDING' THEN TO_DAYS(`date`) END));
CREATE UNIQUE INDEX active_worker_month ON ContractorWorker ((CASE WHEN isActive THEN employeeId END), (CASE WHEN isActive THEN TO_DAYS(`date`) END));
CREATE UNIQUE INDEX single_open_pass ON GatePass ((CASE WHEN status IN ('PENDING', 'APPROVED') AND returnAt IS NULL THEN employeeId END));
CREATE UNIQUE INDEX exit_case_once ON ExitCase ((CASE WHEN status <> 'REJECTED' THEN employeeId END), (CASE WHEN status <> 'REJECTED' THEN TO_DAYS(lastDay) END));
CREATE UNIQUE INDEX one_policy_start ON CompensationPolicy ((CASE WHEN status <> 'REJECTED' THEN employeeId END), (CASE WHEN status <> 'REJECTED' THEN TO_DAYS(`date`) END));
CREATE UNIQUE INDEX face_one_active ON FaceTemplate ((CASE WHEN status = 'ACTIVE' THEN employeeId END));
CREATE UNIQUE INDEX ApprovalRequest_one_pending ON ApprovalRequest ((CASE WHEN status = 'PENDING' THEN companyId END), (CASE WHEN status = 'PENDING' THEN entityType END), (CASE WHEN status = 'PENDING' THEN entityId END));
CREATE UNIQUE INDEX Separation_one_open ON Separation ((CASE WHEN stage IN ('REQUESTED', 'NOTICE') THEN employeeId END));
CREATE UNIQUE INDEX AttendancePeriod_company_month ON AttendancePeriod ((CASE WHEN locationId IS NULL THEN companyId END), (CASE WHEN locationId IS NULL THEN month END));
CREATE UNIQUE INDEX AttendancePeriod_plant_month ON AttendancePeriod ((CASE WHEN locationId IS NOT NULL THEN companyId END), (CASE WHEN locationId IS NOT NULL THEN month END), (CASE WHEN locationId IS NOT NULL THEN locationId END));
CREATE UNIQUE INDEX SalaryIncrement_one_open ON SalaryIncrement ((CASE WHEN status IN ('PENDING', 'APPROVED') THEN employeeId END), (CASE WHEN status IN ('PENDING', 'APPROVED') THEN TO_DAYS(effectiveFrom) END));
CREATE UNIQUE INDEX SalaryHold_one_live ON SalaryHold ((CASE WHEN status IN ('PENDING', 'HELD', 'RELEASE_PENDING') THEN employeeId END), (CASE WHEN status IN ('PENDING', 'HELD', 'RELEASE_PENDING') THEN month END));
CREATE UNIQUE INDEX BenefitEnrolment_one_live ON BenefitEnrolment ((CASE WHEN status IN ('PENDING', 'ACTIVE') THEN planId END), (CASE WHEN status IN ('PENDING', 'ACTIVE') THEN employeeId END));
CREATE UNIQUE INDEX StatutoryFiling_one_current ON StatutoryFiling ((CASE WHEN status <> 'SUPERSEDED' THEN companyId END), (CASE WHEN status <> 'SUPERSEDED' THEN CAST(kind AS CHAR(64)) END), (CASE WHEN status <> 'SUPERSEDED' THEN period END), (CASE WHEN status <> 'SUPERSEDED' THEN COALESCE(state, '') END));
CREATE UNIQUE INDEX Appraisal_one_per_cycle ON Appraisal ((CASE WHEN cycleId IS NOT NULL THEN cycleId END), (CASE WHEN cycleId IS NOT NULL THEN employeeId END));
CREATE UNIQUE INDEX Offer_one_live ON Offer ((CASE WHEN status IN ('DRAFT', 'PENDING', 'APPROVED', 'SENT', 'ACCEPTED') THEN applicationId END));
CREATE UNIQUE INDEX TrainingCertificate_one_current ON TrainingCertificate ((CASE WHEN supersededAt IS NULL THEN employeeId END), (CASE WHEN supersededAt IS NULL THEN programId END));
CREATE UNIQUE INDEX AssetRecovery_one_open ON AssetRecovery ((CASE WHEN assignmentId IS NOT NULL AND status IN ('PENDING', 'APPROVED') THEN assignmentId END));
CREATE UNIQUE INDEX DisciplinaryAppeal_one_pending ON DisciplinaryAppeal ((CASE WHEN status = 'PENDING' THEN caseId END));
CREATE UNIQUE INDEX ScheduledJobRun_one_running ON ScheduledJobRun ((CASE WHEN status = 'RUNNING' THEN job END), (CASE WHEN status = 'RUNNING' THEN COALESCE(companyId, '') END));
CREATE UNIQUE INDEX FineRecovery_case_exit_key ON FineRecovery ((CASE WHEN exitCaseId IS NOT NULL THEN caseId END), (CASE WHEN exitCaseId IS NOT NULL THEN exitCaseId END));
