-- =============================================================================
-- gridQ v1 U05.5 Schema Migration (Append-Only)
-- Adds:
--   1) workspace_stakeholders (add-by-name roster per workspace)
--   2) expenses payer columns (payer_stakeholder_id, payer_name_snapshot, expense_date)
--   3) workspace_transactions (unified inflow/outflow ledger + payer settlement)
--   4) 4-date workflow columns on content_items (accepted_date + indexes) and jobs
--   5) Idempotent backfill into workspace_transactions for existing expenses & receipts
-- =============================================================================

-- 1) Workspace Stakeholders (add-by-name roster per workspace)
CREATE TABLE "workspace_stakeholders" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "workspace_id" TEXT NOT NULL REFERENCES "workspaces" ("id") ON DELETE RESTRICT,
  "name" TEXT NOT NULL CHECK (length(trim("name")) > 0 AND length("name") <= 80),
  "role_label" TEXT CHECK ("role_label" IS NULL OR length("role_label") <= 60),
  "note" TEXT CHECK ("note" IS NULL OR length("note") <= 300),
  "created_by" TEXT NOT NULL REFERENCES "users" ("id") ON DELETE RESTRICT,
  "archived_at" INTEGER,
  "created_at" INTEGER NOT NULL,
  "updated_at" INTEGER NOT NULL,
  "version" INTEGER NOT NULL DEFAULT 1 CHECK (typeof("version") = 'integer' AND "version" > 0),
  UNIQUE ("workspace_id", "id")
);

CREATE UNIQUE INDEX "uq_workspace_stakeholders_ws_name_active"
  ON "workspace_stakeholders" ("workspace_id", lower(trim("name")))
  WHERE "archived_at" IS NULL;

CREATE INDEX "idx_workspace_stakeholders_ws_archived_name"
  ON "workspace_stakeholders" ("workspace_id", "archived_at", "name", "id");
CREATE INDEX "idx_workspace_stakeholders_created_by"
  ON "workspace_stakeholders" ("created_by");

-- 2) Expenses: optional payer stakeholder + snapshot + expense date
ALTER TABLE "expenses" ADD COLUMN "payer_stakeholder_id" TEXT;
ALTER TABLE "expenses" ADD COLUMN "payer_name_snapshot" TEXT;
ALTER TABLE "expenses" ADD COLUMN "expense_date" TEXT;

CREATE INDEX "idx_expenses_ws_payer"
  ON "expenses" ("workspace_id", "payer_stakeholder_id", "id");

-- 3) Unified Transactions Ledger
CREATE TABLE "workspace_transactions" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "workspace_id" TEXT NOT NULL REFERENCES "workspaces" ("id") ON DELETE RESTRICT,
  "direction" TEXT NOT NULL CHECK ("direction" IN ('inflow', 'outflow')),
  "source_type" TEXT NOT NULL CHECK ("source_type" IN ('expense', 'receipt', 'manual')),
  "source_id" TEXT,
  "content_id" TEXT,
  "amount_satang" INTEGER NOT NULL CHECK (typeof("amount_satang") = 'integer' AND "amount_satang" > 0 AND "amount_satang" <= 9000000000000),
  "currency" TEXT NOT NULL DEFAULT 'THB' CHECK ("currency" = 'THB'),
  "transaction_date" TEXT NOT NULL,
  "title" TEXT NOT NULL CHECK (length(trim("title")) > 0 AND length("title") <= 160),
  "counterparty" TEXT CHECK ("counterparty" IS NULL OR length("counterparty") <= 120),
  "category" TEXT CHECK ("category" IS NULL OR length("category") <= 60),
  "payer_stakeholder_id" TEXT,
  "payer_name_snapshot" TEXT CHECK ("payer_name_snapshot" IS NULL OR length("payer_name_snapshot") <= 80),
  "settlement_status" TEXT NOT NULL DEFAULT 'settled' CHECK ("settlement_status" IN ('unsettled', 'settled')),
  "settled_at" INTEGER,
  "note" TEXT CHECK ("note" IS NULL OR length("note") <= 500),
  "voided_at" INTEGER,
  "void_reason" TEXT CHECK ("void_reason" IS NULL OR length("void_reason") <= 300),
  "created_by" TEXT NOT NULL REFERENCES "users" ("id") ON DELETE RESTRICT,
  "created_at" INTEGER NOT NULL,
  "updated_at" INTEGER NOT NULL,
  "version" INTEGER NOT NULL DEFAULT 1 CHECK (typeof("version") = 'integer' AND "version" > 0),
  CHECK (("source_type" = 'manual' AND "source_id" IS NULL) OR ("source_type" != 'manual' AND "source_id" IS NOT NULL)),
  UNIQUE ("workspace_id", "id"),
  FOREIGN KEY ("workspace_id", "content_id") REFERENCES "content_items" ("workspace_id", "id") ON DELETE RESTRICT,
  FOREIGN KEY ("workspace_id", "payer_stakeholder_id") REFERENCES "workspace_stakeholders" ("workspace_id", "id") ON DELETE RESTRICT
);

CREATE UNIQUE INDEX "uq_workspace_transactions_ws_source"
  ON "workspace_transactions" ("workspace_id", "source_type", "source_id")
  WHERE "source_id" IS NOT NULL;

CREATE INDEX "idx_workspace_transactions_ws_date_id"
  ON "workspace_transactions" ("workspace_id", "transaction_date", "id");
CREATE INDEX "idx_workspace_transactions_ws_payer_status"
  ON "workspace_transactions" ("workspace_id", "payer_stakeholder_id", "settlement_status", "voided_at");
CREATE INDEX "idx_workspace_transactions_ws_dir_voided"
  ON "workspace_transactions" ("workspace_id", "direction", "voided_at", "transaction_date");
CREATE INDEX "idx_workspace_transactions_ws_content"
  ON "workspace_transactions" ("workspace_id", "content_id");
CREATE INDEX "idx_workspace_transactions_created_by"
  ON "workspace_transactions" ("created_by");

-- 4) 4-Date Workflow on content_items and jobs
ALTER TABLE "content_items" ADD COLUMN "accepted_date" TEXT;
CREATE INDEX "idx_content_items_ws_accepted_date"
  ON "content_items" ("workspace_id", "accepted_date", "id");
CREATE INDEX "idx_content_items_ws_shoot_date"
  ON "content_items" ("workspace_id", "shoot_date", "id");
CREATE INDEX "idx_content_items_ws_edit_date"
  ON "content_items" ("workspace_id", "edit_date", "id");

ALTER TABLE "jobs" ADD COLUMN "accepted_date" TEXT;
ALTER TABLE "jobs" ADD COLUMN "shoot_date" TEXT;
ALTER TABLE "jobs" ADD COLUMN "edit_date" TEXT;
ALTER TABLE "jobs" ADD COLUMN "publish_date" TEXT;

-- 5) Idempotent Backfill: Personal expenses & Team paid expenses -> workspace_transactions
INSERT OR IGNORE INTO "workspace_transactions" (
  "id", "workspace_id", "direction", "source_type", "source_id", "content_id",
  "amount_satang", "currency", "transaction_date", "title", "counterparty",
  "category", "payer_stakeholder_id", "payer_name_snapshot",
  "settlement_status", "settled_at", "note",
  "voided_at", "void_reason", "created_by", "created_at", "updated_at", "version"
)
SELECT
  'tx-exp-' || e."id",
  e."workspace_id",
  'outflow',
  'expense',
  e."id",
  e."content_id",
  e."amount_satang",
  'THB',
  COALESCE(e."expense_date", date(COALESCE(e."paid_at", e."created_at") / 1000 + 25200, 'unixepoch')),
  substr(trim(e."payee"), 1, 160),
  substr(trim(e."payee"), 1, 120),
  e."category",
  e."payer_stakeholder_id",
  CASE WHEN e."payer_name_snapshot" IS NOT NULL THEN substr(e."payer_name_snapshot", 1, 80) ELSE NULL END,
  'settled',
  COALESCE(e."paid_at", e."created_at"),
  CASE WHEN e."description" IS NOT NULL THEN substr(e."description", 1, 500) ELSE NULL END,
  NULL,
  NULL,
  e."created_by",
  e."created_at",
  e."updated_at",
  1
FROM "expenses" e
INNER JOIN "workspaces" w ON w."id" = e."workspace_id"
WHERE e."archived_at" IS NULL
  AND e."status" != 'void'
  AND (w."kind" = 'personal' OR e."status" = 'paid');

-- 6) Idempotent Backfill: Active finance receipts -> workspace_transactions
INSERT OR IGNORE INTO "workspace_transactions" (
  "id", "workspace_id", "direction", "source_type", "source_id", "content_id",
  "amount_satang", "currency", "transaction_date", "title", "counterparty",
  "category", "payer_stakeholder_id", "payer_name_snapshot",
  "settlement_status", "settled_at", "note",
  "voided_at", "void_reason", "created_by", "created_at", "updated_at", "version"
)
SELECT
  'tx-rcpt-' || r."id",
  r."workspace_id",
  'inflow',
  'receipt',
  r."id",
  fin."content_id",
  r."amount_satang",
  'THB',
  r."received_date",
  substr(trim(c."code" || ' ' || c."title"), 1, 160),
  NULL,
  'income',
  NULL,
  NULL,
  'settled',
  r."created_at",
  NULL,
  NULL,
  NULL,
  r."recorded_by",
  r."created_at",
  r."created_at",
  1
FROM "finance_receipts" r
INNER JOIN "finances" fin
  ON fin."workspace_id" = r."workspace_id"
 AND fin."id" = r."finance_id"
INNER JOIN "content_items" c
  ON c."workspace_id" = fin."workspace_id"
 AND c."id" = fin."content_id"
WHERE r."voided_at" IS NULL;
