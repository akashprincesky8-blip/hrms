CREATE TABLE "CompensationPolicy" (
 id TEXT PRIMARY KEY,"employeeId" TEXT NOT NULL REFERENCES "Employee"(id) ON DELETE RESTRICT ON UPDATE CASCADE,
 date DATE NOT NULL,expires DATE NOT NULL CHECK (expires>=date),terms JSONB NOT NULL,"proposedBy" TEXT NOT NULL,"reviewedBy" TEXT,"reviewedAt" TIMESTAMP(3),note TEXT,
 status "RequestStatus" NOT NULL DEFAULT 'PENDING',"createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP);
CREATE INDEX "CompensationPolicy_employeeId_date_idx" ON "CompensationPolicy"("employeeId",date);
CREATE UNIQUE INDEX one_policy_start ON "CompensationPolicy"("employeeId",date) WHERE status<>'REJECTED';
CREATE FUNCTION hrms_compensation_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE tenant TEXT;
BEGIN
 IF TG_OP <> 'INSERT' AND OLD.status <> 'PENDING' THEN RAISE EXCEPTION 'Reviewed policies are immutable'; END IF;
 IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'Reject policy instead of deleting'; END IF;
 SELECT "companyId" INTO tenant FROM "Employee" WHERE id=NEW."employeeId";
 IF NEW.status <> 'REJECTED' THEN PERFORM hrms_check_period(tenant,NEW.date,NEW.expires); END IF;
 RETURN NEW;
END; $$;
CREATE TRIGGER compensation_guard BEFORE INSERT OR UPDATE OR DELETE ON "CompensationPolicy" FOR EACH ROW EXECUTE FUNCTION hrms_compensation_guard();
