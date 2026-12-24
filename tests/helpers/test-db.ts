/**
 * Shared MySQL harness for database-backed tests.
 *
 *   const t = await startTestDb("assets");   // fresh database, all migrations applied
 *   t.db                                     // PrismaClient on that database
 *   const sql = await t.connect();           // extra raw connection (closed by stop())
 *   await t.stop();                          // disconnect + DROP DATABASE
 *
 * The server comes from TEST_MYSQL_URL (default mysql://root:root@127.0.0.1:3306).
 * Every database this harness creates is named `hrms_t_<label>_<pid>_<stamp>`
 * and only databases with the `hrms_t_` prefix are ever dropped: the server
 * may hold other projects' databases.
 */
import { PrismaClient } from "@prisma/client";
import mysql, { type Connection, type ResultSetHeader } from "mysql2/promise";
import { randomBytes } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { splitSqlStatements } from "./sql-split";

export { splitSqlStatements } from "./sql-split";

export const TEST_DB_PREFIX = "hrms_t_";
const SAFE_NAME = /^hrms_t_[a-z0-9_]{1,57}$/;
const DISCONNECT_TIMEOUT_MS = 5_000;

/** Server URL (no database) the tests connect to. */
export function testServerUrl(): string {
  return (process.env.TEST_MYSQL_URL || "mysql://root:root@127.0.0.1:3306").replace(/\/+$/, "");
}

/** URL of `database` on the test server, keeping any query string. */
export function databaseUrl(serverUrl: string, database: string): string {
  const url = new URL(serverUrl);
  url.pathname = `/${database}`;
  return url.toString();
}

/** Raw connection with a small pg-like surface: `query(sql, params) -> { rows, rowCount }`. */
export interface SqlClient {
  /**
   * Run SQL. Several `;`-separated statements are run one by one (no params
   * then); the result is the last statement's. `rowCount` is the affected-row
   * count for writes and the row count for reads.
   */
  query<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<{ rows: T[]; rowCount: number }>;
  /** MySQL connection id (CONNECTION_ID()), e.g. to find it in the processlist. */
  readonly threadId: number;
  end(): Promise<void>;
  /** The underlying mysql2 connection. */
  readonly raw: Connection;
}

/**
 * Open a raw connection. Dates are read and written as UTC (like Prisma) and
 * the session time zone is UTC so NOW() matches what Prisma stores.
 */
export async function connectSql(url: string): Promise<SqlClient> {
  const conn = await mysql.createConnection({ uri: url, multipleStatements: false, timezone: "Z", dateStrings: false, supportBigNumbers: true });
  await conn.query("SET time_zone = '+00:00'");
  const run = async (statement: string, params?: unknown[]) => {
    const [result] = await conn.query(statement, params);
    if (Array.isArray(result)) return { rows: result as unknown[], rowCount: (result as unknown[]).length };
    return { rows: [] as unknown[], rowCount: (result as ResultSetHeader).affectedRows };
  };
  return {
    raw: conn,
    threadId: conn.threadId,
    async query<T>(sql: string, params?: unknown[]) {
      const statements = splitSqlStatements(sql);
      if (statements.length > 1 && params?.length) throw new Error("connectSql.query: parameters need a single statement");
      let last = { rows: [] as unknown[], rowCount: 0 };
      for (const statement of statements) last = await run(statement, params);
      return last as { rows: T[]; rowCount: number };
    },
    async end() { await conn.end().catch(() => conn.destroy()); },
  };
}

/**
 * The payroll-write flag for raw connections, the same row withTxFlag()
 * (src/lib/db-lock.ts) writes: run ON inside a transaction, OFF before COMMIT
 * (a ROLLBACK discards it too).
 */
export const PAYROLL_WRITE_ON = "INSERT IGNORE INTO HrmsTxFlag (connId, flag) VALUES (CONNECTION_ID(), 'payroll_write')";
export const PAYROLL_WRITE_OFF = "DELETE FROM HrmsTxFlag WHERE connId = CONNECTION_ID() AND flag = 'payroll_write'";

/**
 * Wait until the connection `threadId` is blocked on an InnoDB row lock
 * (INNODB_TRX trx_state = 'LOCK WAIT', or a WAITING lock of its thread in
 * performance_schema.data_locks), polling with
 * `observer`. Resolves true once it is seen waiting, false on timeout.
 */
export async function waitForLockWait(observer: SqlClient, threadId: number, timeoutMs = 5_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const { rows } = await observer.query<{ n: number }>("SELECT COUNT(*) AS n FROM information_schema.INNODB_TRX WHERE trx_mysql_thread_id = ? AND trx_state = 'LOCK WAIT'", [threadId]);
    if (Number(rows[0]?.n) > 0) return true;
    // MySQL 8.4 can leave a statement that waits inside a trigger's routine
    // out of INNODB_TRX for a while; its waiting lock is in data_locks.
    const waiting = await observer.query<{ n: number }>(
      "SELECT COUNT(*) AS n FROM performance_schema.data_locks l JOIN performance_schema.threads t ON t.THREAD_ID = l.THREAD_ID WHERE t.PROCESSLIST_ID = ? AND l.LOCK_STATUS = 'WAITING'",
      [threadId]);
    if (Number(waiting.rows[0]?.n) > 0) return true;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return false;
}

/** Run a script (one statement at a time) against `url`. */
export async function execSql(url: string, sql: string): Promise<void> {
  const client = await connectSql(url);
  try { await client.query(sql); } finally { await client.end(); }
}

/** Migration directories in apply order (same rule as Prisma: name order). */
export async function migrationFiles(root = join(process.cwd(), "prisma/migrations")): Promise<string[]> {
  const names = (await readdir(root, { withFileTypes: true })).filter((e) => e.isDirectory() && /^\d/.test(e.name)).map((e) => e.name).sort();
  return names.map((name) => join(root, name, "migration.sql"));
}

/** Apply every prisma/migrations/<dir>/migration.sql in order, statement by statement. */
export async function applyMigrations(client: SqlClient, root?: string): Promise<void> {
  for (const file of await migrationFiles(root)) {
    const statements = splitSqlStatements(await readFile(file, "utf8"));
    for (const [index, statement] of statements.entries()) {
      try {
        if (await canAddForeignKeyInPlace(client, statement)) {
          // With FOREIGN_KEY_CHECKS=1 InnoDB adds a foreign key by copying the
          // whole table (~0.2 s each, hundreds of them); with 0 it is in-place.
          // Only done when the result is identical: the child table is empty
          // (nothing to validate) and the referenced table exists.
          await client.raw.query("SET FOREIGN_KEY_CHECKS = 0");
          try { await client.raw.query(statement); } finally { await client.raw.query("SET FOREIGN_KEY_CHECKS = 1"); }
        } else {
          await client.raw.query(statement);
        }
      } catch (error) {
        const e = error as Error;
        e.message = `${file} statement ${index + 1}/${statements.length} failed: ${e.message}\n--- statement ---\n${statement.slice(0, 2000)}`;
        throw e;
      }
    }
  }
}

const ADD_FOREIGN_KEY = /^(?:\s*--[^\n]*\n)*\s*ALTER\s+TABLE\s+`?(\w+)`?\s+ADD\s+CONSTRAINT\s+`?\w+`?\s+FOREIGN\s+KEY\s*\([^)]*\)\s*REFERENCES\s+`?(\w+)`?\s*\([^)]*\)[^;]*$/i;

async function canAddForeignKeyInPlace(client: SqlClient, statement: string): Promise<boolean> {
  const match = ADD_FOREIGN_KEY.exec(statement);
  if (!match) return false;
  const [, child, parent] = match;
  const { rows } = await client.query<{ n: number }>("SELECT COUNT(*) AS n FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?", [parent]);
  if (Number(rows[0]?.n) === 0) return false;
  const [childRows] = await client.raw.query(`SELECT 1 FROM \`${child}\` LIMIT 1`);
  return (childRows as unknown[]).length === 0;
}

function databaseName(label: string): string {
  const clean = label.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "") || "db";
  // <seconds since epoch, base 36><random>: the stamp lets the safety net
  // judge a database's age even when it never got any tables.
  const stamp = `${Math.floor(Date.now() / 1000).toString(36)}${randomBytes(3).toString("hex")}`;
  const tail = `_${process.pid}_${stamp}`;
  const room = 64 - TEST_DB_PREFIX.length - tail.length;
  return `${TEST_DB_PREFIX}${clean.slice(0, Math.max(1, room))}${tail}`;
}

function assertSafe(name: string) {
  if (!SAFE_NAME.test(name)) throw new Error(`Refusing to touch database "${name}": only ${TEST_DB_PREFIX}* databases are managed by tests`);
}

/**
 * The migrations create every table as utf8mb4_unicode_ci; the database
 * default matches, because stored-program parameters and variables take the
 * database collation and comparing them with columns of another collation
 * fails (error 1267 "Illegal mix of collations").
 */
const DATABASE_CHARSET = "CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci";

export interface TestDb {
  db: PrismaClient;
  /** mysql://.../<database> */
  url: string;
  database: string;
  /** Another raw connection to this database; closed by stop(). */
  connect(): Promise<SqlClient>;
  stop(): Promise<void>;
}

/** Create a fresh database with every migration applied and a PrismaClient on it. */
export async function startTestDb(label: string): Promise<TestDb> {
  const serverUrl = testServerUrl();
  const database = databaseName(label);
  assertSafe(database);
  const server = await connectSql(serverUrl);
  try {
    await server.query(`CREATE DATABASE \`${database}\` ${DATABASE_CHARSET}`);
  } finally {
    await server.end();
  }
  const url = databaseUrl(serverUrl, database);
  const clients: SqlClient[] = [];
  let db: PrismaClient | undefined;
  const stop = async () => {
    await Promise.all(clients.splice(0).map((c) => c.end()));
    if (db) {
      const current = db;
      db = undefined;
      await Promise.race([current.$disconnect().catch(() => {}), new Promise((resolve) => setTimeout(resolve, DISCONNECT_TIMEOUT_MS).unref())]);
    }
    await dropTestDatabase(serverUrl, database);
  };
  try {
    const migrator = await connectSql(url);
    try { await applyMigrations(migrator); } finally { await migrator.end(); }
    // Same default isolation as src/lib/db.ts (READ COMMITTED, like PostgreSQL's
    // default the code was written for); explicit Serializable transactions
    // still override it. Hardcoded: tests mock "@/lib/db", so it can't be imported.
    db = new PrismaClient({ datasourceUrl: url, transactionOptions: { isolationLevel: "ReadCommitted" } });
    const handle: TestDb = {
      db,
      url,
      database,
      async connect() { const c = await connectSql(url); clients.push(c); return c; },
      stop,
    };
    return handle;
  } catch (error) {
    await stop().catch(() => {});
    throw error;
  }
}

/** DROP DATABASE IF EXISTS, only for `hrms_t_*` names. */
export async function dropTestDatabase(serverUrl: string, database: string): Promise<void> {
  assertSafe(database);
  const server = await connectSql(serverUrl);
  try { await server.query(`DROP DATABASE IF EXISTS \`${database}\``); } finally { await server.end(); }
}

/** Creation time encoded in a harness database name, or null. */
export function testDatabaseCreatedAt(name: string): Date | null {
  const stamp = /_\d+_([0-9a-z]+)$/.exec(name)?.[1];
  if (!stamp || stamp.length <= 6) return null;
  const seconds = parseInt(stamp.slice(0, -6), 36);
  return Number.isFinite(seconds) && seconds > 0 ? new Date(seconds * 1000) : null;
}

/**
 * Drop `hrms_t_*` databases left behind by crashed runs that are older than
 * `maxAgeMs`. Age = the encoded stamp, else the oldest table's CREATE_TIME;
 * databases whose age can't be told are left alone.
 */
export async function dropStaleTestDatabases(maxAgeMs = 60 * 60 * 1000, serverUrl = testServerUrl()): Promise<string[]> {
  const server = await connectSql(serverUrl);
  const dropped: string[] = [];
  try {
    const { rows } = await server.query<{ name: string; created: Date | null }>(
      `SELECT s.SCHEMA_NAME AS name, MIN(t.CREATE_TIME) AS created
         FROM information_schema.SCHEMATA s LEFT JOIN information_schema.TABLES t ON t.TABLE_SCHEMA = s.SCHEMA_NAME
        WHERE s.SCHEMA_NAME LIKE 'hrms\\_t\\_%' GROUP BY s.SCHEMA_NAME`,
    );
    const cutoff = Date.now() - maxAgeMs;
    for (const row of rows) {
      const name = String(row.name);
      if (!SAFE_NAME.test(name)) continue;
      const created = testDatabaseCreatedAt(name) ?? (row.created ? new Date(row.created) : null);
      if (!created || created.getTime() > cutoff) continue;
      await server.query(`DROP DATABASE IF EXISTS \`${name}\``);
      dropped.push(name);
    }
  } finally {
    await server.end();
  }
  return dropped;
}
