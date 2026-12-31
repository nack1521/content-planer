-- =============================================================================
-- gridQ v1 Append-Only Migration: Enforce 1:1 Active RC and Active Installment
-- Links per Finance Receivable / Receipt (T-042)
-- =============================================================================

CREATE UNIQUE INDEX IF NOT EXISTS "uq_billing_documents_ws_active_rc_finance"
  ON "billing_documents" ("workspace_id", "finance_id")
  WHERE "doc_type" = 'RC' AND "status" = 'issued' AND "finance_id" IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS "uq_billing_installments_ws_active_finance"
  ON "billing_installments" ("workspace_id", "finance_id")
  WHERE "finance_id" IS NOT NULL AND "status" != 'void';

CREATE UNIQUE INDEX IF NOT EXISTS "uq_billing_installments_ws_active_receipt"
  ON "billing_installments" ("workspace_id", "finance_receipt_id")
  WHERE "finance_receipt_id" IS NOT NULL AND "status" != 'void';
