CREATE TABLE "SupplierInvoice" (
 id TEXT PRIMARY KEY,"companyId" TEXT NOT NULL REFERENCES "Company"(id) ON DELETE RESTRICT ON UPDATE CASCADE,
 "contractorId" TEXT NOT NULL REFERENCES "Contractor"(id) ON DELETE RESTRICT ON UPDATE CASCADE,month DATE NOT NULL,number TEXT NOT NULL,
 date DATE NOT NULL,"taxable" DECIMAL(14,2) NOT NULL CHECK ("taxable">=0),gst DECIMAL(14,2) NOT NULL DEFAULT 0 CHECK (gst>=0),
 other DECIMAL(14,2) NOT NULL DEFAULT 0 CHECK (other>=0),total DECIMAL(14,2) NOT NULL CHECK (total="taxable"+gst+other),
 status TEXT NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING','APPROVED','PAID','REJECTED')),
 "preparedBy" TEXT NOT NULL,"reviewedBy" TEXT,"reviewedAt" TIMESTAMP(3),note TEXT,"paymentRef" TEXT,"paidAt" TIMESTAMP(3),"paidOn" DATE,
 "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,UNIQUE("companyId","contractorId",month,number));
CREATE INDEX "SupplierInvoice_contractorId_month_idx" ON "SupplierInvoice"("contractorId",month);
CREATE TRIGGER invoice_period_guard BEFORE INSERT OR UPDATE OR DELETE ON "SupplierInvoice" FOR EACH ROW EXECUTE FUNCTION hrms_guard_period_row();
