# Tally ERP Integration & GST Invoicing

Nypun HRMS can bill clients with GST-compliant invoices and move those sales
into Tally — either as downloadable XML you import manually, or as a direct
push to Tally's XML/HTTP server. The formats follow the public Tally XML
connector conventions (`ENVELOPE → IMPORTDATA → REQUESTDATA → TALLYMESSAGE`),
work with **Tally Prime 2.0/2.1** and **Tally.ERP 9**, and only carry data
that exists in Nypun HRMS's own tables.

> Nothing here files a GST return or posts to a government portal. Exports
> are review files, not automatic submissions. An HTTP 200 from Tally is not
> proof of import — always confirm inside Tally.

## 1. Configure the company (once)

Admin → **Settings → Billing & Tally** (or `CompanySettings.billingJson`):

| Field | Used for |
|---|---|
| Company GSTIN | Invoice PDF header + Tally voucher context; its first 2 digits set the home state code if none is set |
| Company state code | Decides CGST+SGST (same state) vs IGST (different state) |
| Company address / bank | Invoice PDF header/footer |
| Invoice prefix | `INV-2026-27-0001` style numbering (Indian financial year) |
| Tally endpoint | XML server URL, normally `http://localhost:9000` or `http://<tally-machine>:9000` |
| Tally version | `prime2.1` (default), `prime2.0`, `erp9` (switches the XML namespace) |
| Tally company | Exact name of the company to import into (`SVCURRENTCOMPANY`); blank = the company currently open in Tally |
| Tally Educational mode | For unlicensed (Educational) Tally, which only accepts voucher dates on the **1st, 2nd and 31st** — see below |
| Sales / CGST / SGST / IGST / Round Off ledgers | Ledger names written into imported vouchers. Missing ones can be created with **Push masters** |
| Default GST rate | Pre-selected rate on new invoice lines |
| Invoice terms | Footer text on the PDF |

Optional env fallbacks for self-hosters: `TALLY_ENDPOINT`, `TALLY_COMPANY`,
`TALLY_EDUCATION_MODE` (`"true"`), `COMPANY_GSTIN`, `COMPANY_STATE_CODE`,
`COMPANY_ADDRESS`.

### Cloud deployment and an office Tally

A direct push needs the HRMS **server** to reach Tally's XML port. When HRMS
runs on a cloud server and Tally runs on a PC in the customer's office,
`http://localhost:9000` means the cloud server itself, not that PC. Use one of:

1. **XML download + import (recommended):** download the voucher XML from
   HRMS and import it in Tally (Import → Vouchers). Nothing has to be exposed.
2. **VPN / private tunnel:** join the Tally PC and the server to a private
   network and set the Tally endpoint to `http://<private-ip>:9000`.

Never forward Tally's port 9000 to the internet: Tally's XML server has no
authentication, so anyone who can reach it can post vouchers.

Educational mode is a per-company setting: switch it on only for an
unlicensed (Educational) TallyPrime; a licensed Tally must keep it off so
vouchers carry their real dates.

### Tally Educational mode

TallyPrime without a licence runs in *Educational mode* and rejects any voucher
whose date is not the 1st, 2nd or 31st of a month (the import reply says
`Voucher date is missing`). With **Tally Educational mode** switched on, each
voucher is posted on the nearest allowed day **in the same month** (ties go to
the earlier day; in 30-day months the 29th/30th move to the 2nd) and the real
invoice date is kept in the voucher narration and `REFERENCE`, e.g.
`Invoice INV-2026-27-0002 | invoice date 06-12-2026 (posted on 02-12-2026 for
Tally Educational mode)`. Switch it off once Tally is licensed; nothing else
changes. If a push fails with the date error while the mode is off, the error
message suggests turning it on.

## 2. Workflow

1. **Add clients** — Invoices & Tally → Clients. The short `code` becomes the
   Tally ledger name (`ACME-IND`), GSTIN's first 2 digits drive the tax split.
2. **Create an invoice** — pick the client, add lines (description, HSN/SAC,
   qty, rate, GST %). Totals are computed server-side: header discount is
   allocated proportionally, CGST+SGST split intra-state tax, IGST for
   inter-state, grand total rounded to the rupee with the difference as
   round-off. Invoices start as **DRAFT** → **Issue** → **Mark paid** /
   **Cancel**. Download the PDF (GST tax invoice layout with amount in words).
3. **Check the connection** — the Tally sync tab shows whether the XML
   server answers, which company is open, and which party / sales / GST
   ledgers the pending vouchers need but Tally does not have yet.
   **Push masters** creates only those missing ledgers (clients under Sundry
   Debtors/Creditors, Sales under Sales Accounts, CGST/SGST/IGST under Duties &
   Taxes with their GST duty head, Round Off under Indirect Expenses). A push
   of vouchers is refused (`409`) while any ledger is missing.
4. **Get the data into Tally** — either:
   - **Export XML** (`Masters XML` / `Vouchers XML` buttons) and use Tally's
     Gateway → Import Data; or
   - **Push** (`Push N pending voucher(s)`) to POST the XML straight to the
     Tally XML server. Successfully pushed invoices are stamped
     (`tallySyncedAt`) and skipped by later pushes — pushing the same voucher
     twice creates duplicates in Tally because imports are not idempotent.

## 3. What the Tally XML contains

- **Masters** (`?type=masters`): one `LEDGER` per active client —
  `Sundry Debtors` for customers, `Sundry Creditors` for vendors, with
  address, state, pincode, GSTIN and PAN.
- **Masters** also include the Sales, GST and Round Off ledgers named in
  Settings, so a fresh Tally company can import vouchers straight away.
- **Vouchers** (`?type=vouchers&from=YYYY-MM-DD&to=YYYY-MM-DD`): one Sales
  accounting voucher (`OBJVIEW="Accounting Voucher View"`) per issued
  invoice, built from `ALLLEDGERENTRIES.LIST` with `ISDEEMEDPOSITIVE`: the
  party ledger is **debited** the rounded gross total; Sales (taxable,
  net-of-discount value) + CGST/SGST/IGST + Round Off are **credited** the
  balancing amounts — so every voucher balances to the paisa. Dates are
  `YYYYMMDD`; the invoice number goes into `VOUCHERNUMBER` and `REFERENCE`
  (Tally may renumber vouchers when its numbering is automatic) and a line
  summary into the narration.
- A push counts as successful only when Tally reports created/altered
  vouchers; a reply with `ERRORS`/`EXCEPTIONS` or zero imports returns `502`
  with Tally's line errors and releases the sync claim so it can be retried.

Caps that keep exports safe: 92 days per voucher request, 500 invoices,
100 lines per invoice, 5 MB XML, 500 master rows. Oversized requests return
413 rather than truncated downloads.

## 4. Enabling the Tally XML server

Tally Prime: open the company → press the hotkey for **Connect** (or
F1 → Settings → Connectivity → Client/Server configuration) → set
**Client/Server configuration = Server** and the port (default `9000`) →
restart Tally so the XML listener is up. The HRMS status card shows whether
the port is reachable.

## 5. Safety model (server-side)

The sync endpoint is an SSRF-capable outbound POST, so it is hardened:

- Only **http/https**, no credentials in the URL, no redirects, no
  environment proxies.
- Literal hosts must be **loopback or RFC1918/RFC4193 private** addresses;
  hostnames must resolve **exclusively** to private addresses (link-local /
  cloud metadata is always rejected).
- The port must match the configured Tally port (default 9000).
- DNS is resolved once and the socket is **pinned** to the validated address,
  closing DNS-rebinding holes.
- Replies containing Tally `LINEERROR` or non-zero `ERRORS` are surfaced as
  failures even when the HTTP status is 200.
- Every export/sync/status check writes a `TallySyncLog` row shown in the UI.

## 6. API summary

| Endpoint | Role | Purpose |
|---|---|---|
| `GET/POST /api/clients` | ADMIN, HR (GET: +MANAGER) | List / create ledger masters |
| `PATCH/DELETE /api/clients/:id` | ADMIN, HR | Update; delete is blocked when invoices exist (deactivates instead) |
| `GET/POST /api/invoices` | ADMIN, HR (GET: +MANAGER) | List (filters: status, client, date range) / create with server-computed totals |
| `GET/PATCH/DELETE /api/invoices/:id` | ADMIN, HR (GET: +MANAGER) | Detail / status & payment transitions / delete drafts only |
| `GET /api/invoices/:id/pdf` | ADMIN, HR, MANAGER | GST tax invoice PDF |
| `GET /api/tally/status` | ADMIN, HR | Config + recent logs + last recorded check; contacts Tally (TCP reachability, companies, ledgers) only with `?probe=1` |
| `GET /api/tally/export` | ADMIN, HR | XML download (`type=masters\|vouchers`, `version=…`) |
| `POST /api/tally/sync` | ADMIN, HR | Direct push `{from, to, endpoint?, version?}` |

## 7. Tests

```bash
npm test            # includes tests/billing.test.ts
```

Covered: GST splitting and rounding, discount allocation, financial-year
numbering, amount-in-words, XML envelope/ledger/voucher structure and
escaping, round-off direction, Tally error-reply detection, and the SSRF
endpoint guards (private-LAN allow-list, credential/port/scheme rejection).

### Reconciling an uncertain Tally sync

Sync claims invoices before contacting Tally. A timeout, partial import, crash,
Tally error or failure to save the result leaves the claim in place and the
invoices are not automatically retried. Inspect Tally's import log first.
Administrators can list claimed invoice IDs and claim IDs in
`GET /api/tally/status` (`pendingReconciliation`), then call
`POST /api/tally/reconcile` with JSON `{ "claimId": "…", "invoiceIds": ["…"],
"outcome": "IMPORTED" }` for invoices actually imported, or `NOT_IMPORTED` for
those confirmed absent. Reconcile partial batches separately. Claims cannot be
resolved until two minutes after creation, to avoid racing an in-flight request.
Never mark an invoice absent without verifying it in Tally: retries can create
duplicate vouchers. Only administrators can reconcile claims.
