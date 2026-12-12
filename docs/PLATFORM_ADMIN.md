# Platform administration

`/platform/login` is a separate platform-administrator sign-in. Organization
ADMIN/HR accounts are **not** platform administrators. Platform sessions use a
separate, eight-hour HTTP-only cookie and are revalidated against the database
on each request. All three platform admins can see and manage all organizations;
new organizations retain the creator's name. Older organizations are marked
“Not attributed”; the system does not guess their creator.

## Deployment and secure provisioning

1. Back up the database, deploy the code, run `npm run db:deploy`, and regenerate
   the normal Prisma client (`npx prisma generate`). Do not seed demo accounts
   in production. Set a strong `SESSION_SECRET` and use HTTPS.
2. From a trusted deployment host, provision each of the three slots **once**:
   `PLATFORM_ADMIN_SLOT=1 PLATFORM_ADMIN_NAME='Name' PLATFORM_ADMIN_EMAIL='email@example.com' npm run platform:provision`.
   Supply `PLATFORM_ADMIN_PASSWORD` securely via the deployment secret manager
   or a shell read with echo disabled; do not place it in source files, shell
   history, URLs, tickets or logs. Passwords must be 12–128 characters and
   contain upper/lowercase letters and a number. Repeat for slots 2 and 3 with
   distinct emails/passwords. The database limits slots to 1–3. The command
   refuses to overwrite an existing slot.
3. Sign in at `/platform/login`; change passwords in Security. Configure
   platform plans before assigning them. The organization admin gets a random
   temporary password shown once; share it securely. Tenant passwords are
   hashed, never stored or listed in plaintext. Resetting an admin password
   requires a change at the next sign-in and revokes their sessions.

## Organization modules

Some organizations employ labour providers and some do not. Which modules an
organization gets is a **platform** decision, not a tenant one:

- Open *Modules* on an organization row in the console and tick what it uses.
  Every module starts **off** — a new organization has no Contractors menu and
  its APIs refuse, even for its own administrator.
- `Labour providers (contractor roster & supplier invoices)` switches on the
  contractor roster, supplier invoices and provider logins (`/contractors`).
- Switching it **off** also removes the provider logins it granted: the link to
  each provider is cleared, the logins are deactivated and their sessions are
  revoked. Existing rosters and invoices stay in the database but are hidden.
- The switch is audited as `SET_MODULES` in the platform audit trail and takes
  effect within ~30 seconds (the tenant caches the flags briefly).

## Scope and safety

- Plan names and prices, organization plan/cycle, trial extension and paid
  through date are records maintained by a platform admin. **Mark paid does not
  charge a customer or verify a payment**. Trial/payment dates do not suspend
  customers automatically, and plan prices do not enforce employee limits.
- Suspend blocks tenant sign-in and authenticated tenant requests; it revokes
  existing tenant sessions. Reactivation does not restore those sessions.
- Creation, assignment, payment recording, trial extension, suspension and
  password reset are audited with the acting platform admin. The activity
  screen shows the latest 100 entries; the directory shows at most 500 orgs.
- Impersonation and permanent deletion are intentionally not included. These
  require explicit product/security decisions and a separate audited workflow.
- Back up and verify before changing billing or access. Tally billing inside a
  customer organization is unrelated to platform subscription records.
