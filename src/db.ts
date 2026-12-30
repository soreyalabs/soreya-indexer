import { PGlite, type PGliteOptions } from "@electric-sql/pglite";
import pg from "pg";
import { activeChain } from "./config.js";
import { SCHEMA } from "./schema.js";

/** What the index needs from a database. `rows` as objects, int8 as bigint. */
export type Db = { query(sql: string, args?: unknown[]): Promise<{ rows: any[] }> };
export type Store = Db & { tx<T>(work: (c: Db) => Promise<T>): Promise<T>; exec(sql: string): Promise<unknown>; close(): Promise<void> };

const INT8 = 20;

/** An embedded PostgreSQL: a folder on disk, or in memory without one. For one process. */
export async function embedded(folder?: string): Promise<Store> {
  const options: PGliteOptions = { parsers: { [INT8]: (v: string) => BigInt(v) } };
  const db = folder ? await PGlite.create(folder, options) : await PGlite.create(options);
  return { query: (s, a) => db.query(s, a), tx: (work) => db.transaction((c) => work(c as unknown as Db)) as never, exec: (s) => db.exec(s), close: () => db.close() };
}

/** A PostgreSQL server. Needed when more than one process shares the index. */
export function server(url: string): Store {
  const types = { getTypeParser: (oid: number, format?: "text" | "binary") => (oid === INT8 ? (v: string) => BigInt(v) : pg.types.getTypeParser(oid, format as "text")) };
  const pool = new pg.Pool({ connectionString: url, max: 5, connectionTimeoutMillis: 8_000, query_timeout: 12_000, types: types as pg.CustomTypesConfig });
  pool.on("error", () => {}); // a dropped idle connection is replaced on the next query
  return {
    query: (s, a) => pool.query(s, a),
    exec: (s) => pool.query(s),
    close: () => pool.end(),
    async tx(work) {
      const c = await pool.connect();
      try {
        await c.query("begin");
        const r = await work(c);
        await c.query("commit");
        return r;
      } catch (e) {
        await c.query("rollback").catch(() => {});
        throw e;
      } finally {
        c.release();
      }
    },
  };
}

let store: Promise<Store> | undefined;

/**
 * Chooses the database. Without a call, DATABASE_URL decides, and without that an embedded one in INDEX_DIR.
 * Creates the tables, and refuses a database that already holds another network's index.
 */
export function open(from?: Store | Promise<Store>): Promise<Store> {
  if (from || !store) {
    const ready = (async () => {
      const s = await (from ?? (process.env.DATABASE_URL ? server(process.env.DATABASE_URL) : embedded(process.env.INDEX_DIR || ".soreya-index")));
      await s.exec(SCHEMA);
      const other = (await s.query("select chain_id from idx_targets where chain_id <> $1 limit 1", [activeChain.id])).rows[0];
      if (other) throw new Error(`This database indexes chain ${other.chain_id}. Give ${activeChain.name} (${activeChain.id}) its own.`);
      return s;
    })();
    store = ready;
    ready.catch(() => {
      if (store === ready) store = undefined;
    });
  }
  return store!;
}

export async function close() {
  const s = store;
  store = undefined;
  await (await s?.catch(() => undefined))?.close();
}

export const query = async <T = Record<string, unknown>>(sql: string, args: unknown[] = []): Promise<T[]> => (await (await open()).query(sql, args)).rows as T[];
/** One transaction. Any throw rolls everything back. */
export const tx = async <T>(work: (c: Db) => Promise<T>): Promise<T> => (await open()).tx(work);
