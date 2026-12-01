/** Registro ordenado e inmutable de migraciones incrementales; no editar SQL histórico. */
export const migrations = [
  {
    version: 1,
    sql: `
      CREATE TABLE tracker_config (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      ) STRICT;
      CREATE TABLE plans (
        plan_id TEXT PRIMARY KEY,
        context_key TEXT UNIQUE
      ) STRICT;
      CREATE TABLE plan_revisions (
        plan_id TEXT NOT NULL REFERENCES plans(plan_id),
        revision INTEGER NOT NULL CHECK (revision > 0),
        operation_id TEXT NOT NULL UNIQUE,
        operation TEXT NOT NULL CHECK (json_valid(operation)),
        snapshot TEXT NOT NULL CHECK (json_valid(snapshot)),
        PRIMARY KEY (plan_id, revision)
      ) STRICT;
    `,
  },
  {
    version: 2,
    sql: `
      CREATE TABLE plans_v2 (
        plan_id TEXT PRIMARY KEY,
        context_key TEXT,
        active INTEGER NOT NULL DEFAULT 0 CHECK (active IN (0, 1)),
        UNIQUE (context_key, plan_id),
        CHECK (context_key IS NOT NULL OR active = 0)
      ) STRICT;
      INSERT INTO plans_v2 SELECT plan_id, context_key, context_key IS NOT NULL FROM plans;
      CREATE TABLE plan_revisions_v2 (
        plan_id TEXT NOT NULL REFERENCES plans_v2(plan_id),
        revision INTEGER NOT NULL CHECK (revision > 0),
        operation_id TEXT NOT NULL UNIQUE,
        operation TEXT NOT NULL CHECK (json_valid(operation)),
        snapshot TEXT NOT NULL CHECK (json_valid(snapshot)),
        PRIMARY KEY (plan_id, revision)
      ) STRICT;
      INSERT INTO plan_revisions_v2 SELECT * FROM plan_revisions;
      DROP TABLE plan_revisions;
      DROP TABLE plans;
      ALTER TABLE plans_v2 RENAME TO plans;
      ALTER TABLE plan_revisions_v2 RENAME TO plan_revisions;
      CREATE UNIQUE INDEX one_active_plan ON plans(context_key) WHERE active = 1;
      CREATE TABLE plan_selections (
        context_key TEXT NOT NULL,
        selection_revision INTEGER NOT NULL CHECK (selection_revision >= 0),
        operation_id TEXT PRIMARY KEY,
        signature TEXT NOT NULL CHECK (json_valid(signature)),
        previous_plan_id TEXT,
        plan_id TEXT NOT NULL,
        changed_at TEXT NOT NULL,
        changed INTEGER NOT NULL CHECK (changed IN (0, 1)),
        FOREIGN KEY (context_key, previous_plan_id) REFERENCES plans(context_key, plan_id),
        FOREIGN KEY (context_key, plan_id) REFERENCES plans(context_key, plan_id)
      ) STRICT;
      CREATE INDEX selection_by_context ON plan_selections(context_key, selection_revision);
    `,
  },
] as const;
