/** Run only from a trusted deployment host. The password is read from the
 * environment, never command line arguments, logs, or the database in plaintext. */
import { PrismaClient } from "@prisma/client";
import bcrypt from "bcryptjs";
const db = new PrismaClient();
async function main() {
  const slot = Number(process.env.PLATFORM_ADMIN_SLOT), name = process.env.PLATFORM_ADMIN_NAME?.trim();
  const email = process.env.PLATFORM_ADMIN_EMAIL?.trim().toLowerCase(), password = process.env.PLATFORM_ADMIN_PASSWORD;
  if (![1, 2, 3].includes(slot) || !name || !email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || !password || password.length < 12 || password.length > 128 || !/[A-Z]/.test(password) || !/[a-z]/.test(password) || !/\d/.test(password)) {
    throw new Error("Set PLATFORM_ADMIN_SLOT (1–3), PLATFORM_ADMIN_NAME, PLATFORM_ADMIN_EMAIL and a strong PLATFORM_ADMIN_PASSWORD (12+ characters, upper/lowercase and number).");
  }
  const hash = await bcrypt.hash(password, 12);
  // Deliberately refuse to overwrite a slot: recovery/rotation must be an
  // explicit privileged database operation, never accidental reprovisioning.
  await db.platformAdmin.create({ data: { slot, name, email, passwordHash: hash } });
  console.log(`Platform administrator slot ${slot} provisioned.`);
}
main().catch(error => { console.error(error instanceof Error ? error.message : "Provisioning failed"); process.exitCode = 1; }).finally(() => db.$disconnect());
