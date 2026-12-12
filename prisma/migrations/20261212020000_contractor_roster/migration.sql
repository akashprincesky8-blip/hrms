-- Preserve old badges and unlinked entries. NOT VALID lets existing orphan
-- rows be audited before validation; all new references are checked.
ALTER TABLE "ContractorWorker" ADD COLUMN "employeeId" TEXT REFERENCES "Employee"(id) ON UPDATE CASCADE ON DELETE RESTRICT,
  ADD COLUMN date DATE,
  ADD CONSTRAINT "ContractorWorker_contractorId_fkey" FOREIGN KEY ("contractorId") REFERENCES "Contractor"(id) ON UPDATE CASCADE ON DELETE RESTRICT NOT VALID,
  ADD CONSTRAINT roster_month CHECK (("employeeId" IS NULL AND date IS NULL) OR ("employeeId" IS NOT NULL AND date IS NOT NULL AND EXTRACT(DAY FROM date)=1));
CREATE INDEX "ContractorWorker_contractorId_date_idx" ON "ContractorWorker"("contractorId",date);
CREATE UNIQUE INDEX active_worker_month ON "ContractorWorker"("employeeId",date) WHERE "isActive";
CREATE FUNCTION hrms_validate_worker() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW."employeeId" IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM "Employee" e JOIN "Contractor" c ON e."companyId"=c."companyId"
    WHERE e.id=NEW."employeeId" AND c.id=NEW."contractorId"
  ) THEN RAISE EXCEPTION 'Invalid contractor assignment'; END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER contractor_tenant BEFORE INSERT OR UPDATE ON "ContractorWorker" FOR EACH ROW EXECUTE FUNCTION hrms_validate_worker();
CREATE TRIGGER contractor_period_guard BEFORE INSERT OR UPDATE OR DELETE ON "ContractorWorker" FOR EACH ROW EXECUTE FUNCTION hrms_guard_period_row();
