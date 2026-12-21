import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { revalidateSite } from '@/lib/revalidate';

// Database access for the BFriends CMS.
//
// The CMS tables (bfriends_*) used to live in MySQL and every query in the app
// is written for mysql2: `pool.execute(sql, params)` returning `[rows]`, `?`
// placeholders, `insertId` / `affectedRows`, and `pool.getConnection()` for
// transactions. They now live in Supabase Postgres.
//
// Vercel functions do not hold database connections: each statement goes over
// HTTPS to the `bfriends_exec` Postgres function (see
// supabase/migrations/20261221010000_bfriends_exec.sql) through supabase-js,
// the same way BLive and BNesta talk to Supabase. This module keeps the
// mysql2-shaped API so the ~230 queries keep working unchanged, translates the
// few MySQL-isms they use, and quotes parameters before sending.

/** Database row; columns depend on the query. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- CMS selects vary by table
export type DbRow = any;

export interface ResultSetHeader {
  insertId: number;
  affectedRows: number;
}
export type RowDataPacket = DbRow;

export function asInsertResult(result: unknown): ResultSetHeader {
  return result as ResultSetHeader;
}

// Callers check MySQL error codes; map the Postgres ones they care about.
const PG_TO_MYSQL: Record<string, string> = {
  '23505': 'ER_DUP_ENTRY',
  '42701': 'ER_DUP_FIELDNAME',
  '42P07': 'ER_TABLE_EXISTS_ERROR',
};

export function mysqlErrorCode(error: unknown): string | undefined {
  if (error && typeof error === 'object' && 'code' in error) {
    const code = (error as { code?: unknown }).code;
    if (typeof code !== 'string') return undefined;
    return PG_TO_MYSQL[code] ?? code;
  }
  return undefined;
}

let client: SupabaseClient | undefined;
function supabase(): SupabaseClient {
  if (!client) {
    const url = (process.env.SUPABASE_URL || process.env.NEXT_PUBLIC_SUPABASE_URL)?.trim();
    const key = process.env.SUPABASE_SERVICE_ROLE_KEY?.trim();
    if (!url || !key) throw new Error('NEXT_PUBLIC_SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY must be set');
    client = createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false } });
  }
  return client;
}

// Schema changes are applied as Supabase migrations; the MySQL-only DDL the
// app runs at request time ("ALTER TABLE ... AFTER id", "CREATE TABLE IF NOT
// EXISTS ... AUTO_INCREMENT") is skipped.
const RUNTIME_DDL = /^\s*(ALTER\s+TABLE|CREATE\s+TABLE\s+IF\s+NOT\s+EXISTS)\b/i;

/** A parameter as a Postgres literal. Strings use standard SQL quoting. */
export function toLiteral(v: unknown): string {
  if (v === undefined || v === null) return 'NULL';
  // mysql2 turned true/false into 1/0; the 0/1 flag columns stayed smallint.
  if (v === true) return '1';
  if (v === false) return '0';
  if (typeof v === 'number') {
    if (!Number.isFinite(v)) return 'NULL';
    // Parenthesised so "a-?" never becomes the comment "a--1".
    return v < 0 ? `(${v})` : String(v);
  }
  if (typeof v === 'bigint') return v < BigInt(0) ? `(${v})` : v.toString();
  let text: string;
  if (v instanceof Date) text = v.toISOString();
  // Plain objects and arrays were serialised as JSON.
  else if (typeof v === 'object') text = JSON.stringify(v);
  else text = String(v);
  return `'${text.replace(/\u0000/g, '').replace(/'/g, "''")}'`;
}

/**
 * Turn a mysql2 statement into Postgres: `?` -> quoted parameter, backticks ->
 * double quotes. Question marks inside quoted strings are left alone.
 */
export function toPostgres(query: string, params: unknown[] = []): string {
  let out = '';
  let n = 0;
  let quote: string | null = null;
  for (let i = 0; i < query.length; i++) {
    const c = query[i];
    if (quote) {
      out += c;
      if (c === quote) {
        if (query[i + 1] === quote) { out += query[++i]; } else { quote = null; }
      }
      continue;
    }
    if (c === "'") { quote = c; out += c; continue; }
    if (c === '`') { out += '"'; continue; }
    if (c === '?') { out += toLiteral(params[n++]); continue; }
    out += c;
  }
  out = out.trim().replace(/;+\s*$/, '');
  if (/^INSERT\b/i.test(out) && !/\bRETURNING\b/i.test(out)) out += ' RETURNING id';
  return out;
}

type ExecResult = { rows: DbRow[]; count: number };

async function exec(text: string): Promise<ExecResult> {
  const { data, error } = await supabase().rpc('bfriends_exec', { query: text });
  if (error) {
    throw Object.assign(new Error(error.message), { code: error.code, details: error.details });
  }
  return data as ExecResult;
}

const WRITE = /^(INSERT|UPDATE|DELETE)\b/i;

async function run(query: string, params: unknown[] = [], inserted?: Inserted[]): Promise<[DbRow, undefined]> {
  if (RUNTIME_DDL.test(query)) return [{ insertId: 0, affectedRows: 0 }, undefined];
  const text = toPostgres(query, params);
  const result = await exec(text);
  if (WRITE.test(text)) {
    const isInsert = /^INSERT\b/i.test(text);
    const insertId = isInsert ? Number(result.rows[0]?.id ?? 0) : 0;
    if (isInsert && inserted && insertId) {
      const table = /^INSERT\s+INTO\s+("?[\w.]+"?)/i.exec(text)?.[1];
      if (table) inserted.push({ table, id: insertId });
    }
    revalidateSite();
    const header: ResultSetHeader = { insertId, affectedRows: result.count };
    return [header, undefined];
  }
  return [result.rows, undefined];
}

type Inserted = { table: string; id: number };

export interface PoolConnection {
  execute(query: string, params?: unknown[]): Promise<[DbRow, undefined]>;
  query(query: string, params?: unknown[]): Promise<[DbRow, undefined]>;
  beginTransaction(): Promise<void>;
  commit(): Promise<void>;
  rollback(): Promise<void>;
  release(): void;
}

/**
 * A "connection" for the code that used MySQL transactions (program create /
 * update, seed). Statements run one by one over the API, so they are not
 * atomic: rollback() deletes the rows this connection inserted, newest first.
 * Rows it updated or deleted are not restored.
 */
async function getConnection(): Promise<PoolConnection> {
  let inserted: Inserted[] = [];
  return {
    execute: (q, p) => run(q, p, inserted),
    query: (q, p) => run(q, p, inserted),
    beginTransaction: async () => { inserted = []; },
    commit: async () => { inserted = []; },
    rollback: async () => {
      for (const row of inserted.reverse()) {
        try {
          await exec(`DELETE FROM ${row.table} WHERE id = ${row.id}`);
        } catch (error) {
          console.error(`Rollback could not delete ${row.table} id ${row.id}:`, error);
        }
      }
      inserted = [];
    },
    release: () => {},
  };
}

const pool = {
  execute: (query: string, params?: unknown[]) => run(query, params),
  query: (query: string, params?: unknown[]) => run(query, params),
  getConnection,
};

export async function withConnection<T>(fn: (conn: PoolConnection) => Promise<T>): Promise<T> {
  const conn = await getConnection();
  try {
    return await fn(conn);
  } finally {
    conn.release();
  }
}

export default pool;
