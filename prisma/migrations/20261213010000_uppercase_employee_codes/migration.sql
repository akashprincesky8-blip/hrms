-- Employee codes are matched upper-case by the attendance terminal and PIN
-- screens; new codes are stored upper-case. Normalise existing ones where that
-- does not collide with another code in the same company (those need HR).
UPDATE "Employee" e
SET "employeeCode" = UPPER(e."employeeCode")
WHERE e."employeeCode" <> UPPER(e."employeeCode")
  AND NOT EXISTS (
    SELECT 1 FROM "Employee" o
    WHERE o."companyId" = e."companyId" AND o.id <> e.id AND UPPER(o."employeeCode") = UPPER(e."employeeCode")
  );
