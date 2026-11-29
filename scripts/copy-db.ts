// One-off: copies every Neko row from one database into another, e.g. from an expiring Render Postgres
// into Neon. Needs no pg_dump or Docker: it reads and writes through Neko's own database layer, and the
// target's schema comes from Neko's migrations, which openDb applies.
//
//   COPY_FROM=<postgres url> npm run copy:db                copies into DATABASE_URL (from .env)
//   COPY_FROM=<url> COPY_TO=<url> npm run copy:db           copies between any two databases
//
// Either side can also be an embedded database folder, written pglite:<folder> (e.g. pglite:data/pglite).
// Use Render's *External* connection string for COPY_FROM.
//
// Safe to re-run: a row whose key already exists in the target is skipped, never overwritten.
// Rows already in the target stay. Each table is copied in one transaction, parents before children.

import { openDb, type Db } from "../src/db/db.ts";

// Parents first, so every foreign key finds its row.
const TABLES = ["users", "conversations", "messages", "profile_facts", "message_embeddings", "watches", "watch_checks", "email_tokens"];
const BATCH = 100;

function open(spec: string): Promise<Db> {
  if (spec.startsWith("pglite:")) return openDb({ dataDir: spec.slice("pglite:".length) });
  return openDb({ databaseUrl: withTls(spec) });
}

/** Hosted databases refuse plain connections, and Render's external URL doesn't say so: ask for TLS on
 *  any non-local host that didn't already set sslmode. */
function withTls(url: string): string {
  try {
    const u = new URL(url);
    if (u.searchParams.has("sslmode") || ["localhost", "127.0.0.1", "::1", "db"].includes(u.hostname)) return url;
    u.searchParams.set("sslmode", "require");
    return u.toString();
  } catch {
    return url;
  }
}

/** Host and database only, never the password. */
function describe(spec: string): string {
  if (spec.startsWith("pglite:")) return spec;
  try {
    const u = new URL(spec);
    return `${u.hostname}${u.pathname}`;
  } catch {
    return "(unparseable url)";
  }
}

const from = process.env.COPY_FROM?.trim();
const to = process.env.COPY_TO?.trim() || process.env.DATABASE_URL?.trim();
if (!from || !to) {
  console.error("Set COPY_FROM (the old database) and COPY_TO or DATABASE_URL (the new one).");
  process.exit(1);
}
if (from === to) {
  console.error("COPY_FROM and the target are the same database.");
  process.exit(1);
}

console.log(`From ${describe(from)}\nTo   ${describe(to)}\n`);
const src = await open(from);
const dst = await open(to);

try {
  for (const table of TABLES) {
    // The target's columns and types: jsonb must be sent as JSON text (node-postgres would send a JS array as
    // a Postgres array), and identity columns need OVERRIDING SYSTEM VALUE to keep their original values.
    const { rows: cols } = await dst.query<{ column_name: string; data_type: string; is_identity: string }>(
      "SELECT column_name, data_type, is_identity FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = $1 ORDER BY ordinal_position",
      [table],
    );
    const names = cols.map((c) => c.column_name);
    const jsonCols = new Set(cols.filter((c) => c.data_type === "jsonb").map((c) => c.column_name));
    const identity = cols.some((c) => c.is_identity === "YES");

    const { rows } = await src.query<Record<string, unknown>>(`SELECT ${names.map((n) => `"${n}"`).join(", ")} FROM ${table}`);
    let inserted = 0;
    await dst.tx(async (q) => {
      for (let i = 0; i < rows.length; i += BATCH) {
        const batch = rows.slice(i, i + BATCH);
        const params: unknown[] = [];
        const tuples = batch.map((row) => {
          const slots = names.map((n) => {
            const v = row[n];
            params.push(v != null && jsonCols.has(n) ? JSON.stringify(v) : v);
            return `$${params.length}`;
          });
          return `(${slots.join(", ")})`;
        });
        const res = await q.query(
          `INSERT INTO ${table} (${names.map((n) => `"${n}"`).join(", ")}) ${identity ? "OVERRIDING SYSTEM VALUE " : ""}VALUES ${tuples.join(", ")} ON CONFLICT DO NOTHING RETURNING 1`,
          params,
        );
        inserted += res.rows.length;
      }
    });
    console.log(`${table.padEnd(20)} ${String(rows.length).padStart(6)} read  ${String(inserted).padStart(6)} copied  ${String(rows.length - inserted).padStart(6)} already there`);
  }

  // Copied identity values were set explicitly, so move each sequence past the highest one, or the next
  // new row would reuse a number.
  for (const table of ["messages", "profile_facts"]) {
    await dst.query(`SELECT setval(pg_get_serial_sequence('${table}', 'seq'), GREATEST((SELECT max(seq) FROM ${table}), 1))`);
  }
  console.log("\nDone. Sequences moved past the copied rows.");
} finally {
  await src.close();
  await dst.close();
}
