import type { Database } from "bun:sqlite";

/**
 * For tests: has a database migrated to today count as one of `version`, so that `migrate` runs what came after it again. A test takes back by
 * itself what the migration it is about did; this takes back the later ones that cannot run twice.
 */
export function rewind(db: Database, version: number): void {
  const columns = db.query<{ name: string }, []>(
    "SELECT name FROM pragma_table_info('loop_tasks')",
  );
  if (version < 35)
    for (const { name } of columns.all())
      if (name === "brief" || name === "native_id")
        db.run(`ALTER TABLE loop_tasks DROP COLUMN ${name}`);
  db.run(`PRAGMA user_version = ${version}`);
}
