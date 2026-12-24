import type { Permission } from "./permissions";

/**
 * Catalogue permissions (src/lib/permissions.ts) that no code checks yet:
 * changing them in Settings > Permissions has no effect today, so the screen
 * marks them "not enforced yet" instead of letting an administrator believe a
 * grant or a removal does something.
 *
 * Keep this list short and honest. tests/permission-enforcement.test.ts scans
 * src/ and fails as soon as one of these keys is used anywhere outside the
 * catalogue, so a key is dropped from here in the same change that starts
 * enforcing it.
 *
 * Client-safe: no server imports (the settings page reads it).
 */
// Empty: every catalogue key is checked somewhere (the last six, attendance
// verify/unlock/devices, gate passes and the audit log, since the audit
// fixes). Add a key here if a new catalogue entry ships before its check.
export const UNENFORCED_PERMISSIONS: ReadonlySet<Permission> = new Set<Permission>([]);

export function isEnforced(permission: string): boolean {
  return !UNENFORCED_PERMISSIONS.has(permission as Permission);
}
