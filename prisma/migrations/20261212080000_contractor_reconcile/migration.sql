-- Immutable reconciliation between an approved supplier invoice and the
-- employee payroll it references. One row per worker per invoice.
CREATE TABLE "InvoiceReconciliation" (
 id TEXT PRIMARY KEY,"invoiceId" TEXT NOT NULL REFERENCES "SupplierInvoice"(id) ON DELETE RESTRICT ON UPDATE CASCADE,
 "workerId" TEXT NOT NULL REFERENCES "ContractorWorker"(id) ON DELETE RESTRICT ON UPDATE CASCADE,
 "payslipId" TEXT NOT NULL REFERENCES "Payslip"(id) ON DELETE RESTRICT ON UPDATE CASCADE,
 "employeeId" TEXT NOT NULL,month DATE NOT NULL,
 "grossPaid" DECIMAL(14,2) NOT NULL CHECK ("grossPaid">=0),"employerCost" DECIMAL(14,2) NOT NULL DEFAULT 0 CHECK ("employerCost">=0),
 "recordedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,UNIQUE("invoiceId","employeeId"));
