import postgres from 'postgres';

// Database access for the BFriends CMS.
//
// The CMS tables (bfriends_*) used to live in MySQL and every query in the app
// is written for mysql2: `pool.execute(sql, params)` returning `[rows]`, `?`
// placeholders, `insertId` / `affectedRows`, and `pool.getConnection()` for
// transactions. They now live in Supabase Postgres. This module keeps that
// mysql2-shaped API on top of postgres.js so the ~230 queries keep working
// unchanged; it translates the few MySQL-isms they use.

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

declare global {
  // eslint-disable-next-line no-var
  var __bfriendsPg: postgres.Sql | undefined;
}

function connect(): postgres.Sql {
  const url = process.env.DATABASE_URL?.trim();
  if (!url) throw new Error('DATABASE_URL must be set');
  return postgres(url, {
    // Supabase's transaction pooler does not support prepared statements.
    prepare: false,
    // A few connections per serverless instance; the pooler does the rest.
    max: Number(process.env.DB_POOL_MAX) || 3,
    idle_timeout: 20,
    connect_timeout: 15,
    // mysql2 returned COUNT(*) and other 64-bit integers as numbers.
    types: {
      bigint: {
        to: 20,
        from: [20],
        serialize: (x: number | bigint) => x.toString(),
        parse: (x: string) => Number(x),
      },
    },
  });
}

let client: postgres.Sql | undefined = globalThis.__bfriendsPg;
function sql(): postgres.Sql {
  if (!client) {
    client = connect();
    if (process.env.NODE_ENV !== 'production') globalThis.__bfriendsPg = client;
  }
  return client;
}

// Schema changes are applied as Supabase migrations; the MySQL-only DDL the
// app runs at request time ("ALTER TABLE ... AFTER id", "CREATE TABLE IF NOT
// EXISTS ... AUTO_INCREMENT") is skipped.
const RUNTIME_DDL = /^\s*(ALTER\s+TABLE|CREATE\s+TABLE\s+IF\s+NOT\s+EXISTS)\b/i;

/** Turn a mysql2 statement into Postgres: `?` -> $n, backticks -> double quotes. */
export function toPostgres(query: string): string {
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
    if (c === '?') { out += `$${++n}`; continue; }
    out += c;
  }
  if (/^\s*INSERT\b/i.test(out) && !/\bRETURNING\b/i.test(out)) {
    out = `${out.replace(/;\s*$/, '')} RETURNING id`;
  }
  return out;
}

// mysql2 turned true/false into 1/0; the 0/1 flag columns stayed smallint.
// Plain objects and arrays were serialised as JSON.
function toParam(v: unknown): postgres.ParameterOrJSON<never> {
  if (v === undefined) return null as never;
  if (v === true) return 1 as never;
  if (v === false) return 0 as never;
  if (v !== null && typeof v === 'object' && !(v instanceof Date) && !(v instanceof Uint8Array)) {
    return JSON.stringify(v) as never;
  }
  return v as never;
}

type Runner = Pick<postgres.Sql, 'unsafe'>;

async function run(runner: Runner, query: string, params: unknown[] = []): Promise<[DbRow, undefined]> {
  if (RUNTIME_DDL.test(query)) return [{ insertId: 0, affectedRows: 0 }, undefined];
  const text = toPostgres(query);
  const result = await runner.unsafe(text, params.map(toParam));
  if (/^\s*(INSERT|UPDATE|DELETE)\b/i.test(text)) {
    const header: ResultSetHeader = {
      insertId: /^\s*INSERT\b/i.test(text) ? Number(result[0]?.id ?? 0) : 0,
      affectedRows: result.count,
    };
    return [header, undefined];
  }
  return [Array.from(result), undefined];
}

export interface PoolConnection {
  execute(query: string, params?: unknown[]): Promise<[DbRow, undefined]>;
  query(query: string, params?: unknown[]): Promise<[DbRow, undefined]>;
  beginTransaction(): Promise<void>;
  commit(): Promise<void>;
  rollback(): Promise<void>;
  release(): void;
}

async function getConnection(): Promise<PoolConnection> {
  const reserved = await sql().reserve();
  return {
    execute: (q, p) => run(reserved, q, p),
    query: (q, p) => run(reserved, q, p),
    beginTransaction: async () => { await reserved.unsafe('begin'); },
    commit: async () => { await reserved.unsafe('commit'); },
    rollback: async () => { await reserved.unsafe('rollback'); },
    release: () => reserved.release(),
  };
}

const pool = {
  execute: (query: string, params?: unknown[]) => run(sql(), query, params),
  query: (query: string, params?: unknown[]) => run(sql(), query, params),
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
