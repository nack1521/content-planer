-- =============================================================================
-- gridQ v1 Phase 1A Schema Migration: Quotation (QT) & Receipt (RC) System
-- Append-only migration: never drops or rebuilds existing tables (especially
-- `files` and `finances`, which have ON DELETE RESTRICT FKs from existing tables).
-- Enforces tenant isolation via composite (workspace_id, ...) FKs with
-- ON DELETE RESTRICT, integer satang bounds (0..9000000000000), json_valid
-- snapshot checks, partial unique index on doc_no, and workspace-led indexes.
-- =============================================================================

-- 1) Private R2 Billing File Metadata (separate from legacy `files` table)
CREATE TABLE "billing_files" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "workspace_id" TEXT NOT NULL REFERENCES "workspaces" ("id") ON DELETE RESTRICT,
  "uploader_id" TEXT NOT NULL REFERENCES "users" ("id") ON DELETE RESTRICT,
  "purpose" TEXT NOT NULL CHECK ("purpose" IN ('billing_logo', 'billing_signature', 'billing_pdf_qt', 'billing_pdf_rc', 'wht_cert_50tawi')),
  "original_name" TEXT NOT NULL CHECK (length(trim("original_name")) > 0),
  "mime" TEXT NOT NULL CHECK (length(trim("mime")) > 0),
  "size_bytes" INTEGER NOT NULL CHECK (typeof("size_bytes") = 'integer' AND "size_bytes" > 0 AND "size_bytes" <= 104857600),
  "source_sha256" TEXT NOT NULL CHECK (length("source_sha256") = 64),
  "object_key" TEXT NOT NULL UNIQUE,
  "state" TEXT NOT NULL DEFAULT 'quarantined' CHECK ("state" IN ('quarantined', 'processing', 'ready', 'rejected', 'deleted')),
  "created_at" INTEGER NOT NULL,
  "ready_at" INTEGER,
  "deleted_at" INTEGER,
  UNIQUE ("workspace_id", "id")
);

CREATE INDEX "idx_billing_files_ws_purpose_sha256"
  ON "billing_files" ("workspace_id", "purpose", "source_sha256");
CREATE INDEX "idx_billing_files_ws_state_created_id"
  ON "billing_files" ("workspace_id", "state", "created_at", "id");
CREATE INDEX "idx_billing_files_uploader"
  ON "billing_files" ("uploader_id");

-- 2) Workspace Billing Profiles (issuer details per workspace)
CREATE TABLE "workspace_billing_profiles" (
  "workspace_id" TEXT NOT NULL PRIMARY KEY REFERENCES "workspaces" ("id") ON DELETE RESTRICT,
  "entity_type" TEXT NOT NULL DEFAULT 'individual' CHECK ("entity_type" IN ('individual', 'juristic')),
  "legal_name" TEXT NOT NULL CHECK (length(trim("legal_name")) > 0 AND length("legal_name") <= 200),
  "tax_id_13" TEXT CHECK ("tax_id_13" IS NULL OR (length("tax_id_13") = 13 AND NOT ("tax_id_13" GLOB '*[^0-9]*'))),
  "branch_code" TEXT NOT NULL DEFAULT '00000' CHECK (length("branch_code") = 5 AND NOT ("branch_code" GLOB '*[^0-9]*')),
  "address_text" TEXT NOT NULL CHECK (length(trim("address_text")) > 0 AND length("address_text") <= 1000),
  "phone" TEXT CHECK ("phone" IS NULL OR length("phone") <= 40),
  "email" TEXT CHECK ("email" IS NULL OR length("email") <= 160),
  "vat_status" TEXT NOT NULL DEFAULT 'not_registered' CHECK ("vat_status" IN ('not_registered', 'registered', 'exempt')),
  "default_vat_bps" INTEGER NOT NULL DEFAULT 700 CHECK (typeof("default_vat_bps") = 'integer' AND "default_vat_bps" >= 0 AND "default_vat_bps" <= 1500),
  "vat_rate_effective_until" TEXT CHECK ("vat_rate_effective_until" IS NULL OR length("vat_rate_effective_until") = 10),
  "promptpay_proxy_type" TEXT CHECK ("promptpay_proxy_type" IS NULL OR "promptpay_proxy_type" IN ('mobile', 'national_id', 'tax_id', 'ewallet')),
  "promptpay_proxy_value" TEXT CHECK ("promptpay_proxy_value" IS NULL OR length("promptpay_proxy_value") <= 32),
  "promptpay_display_name" TEXT CHECK ("promptpay_display_name" IS NULL OR length("promptpay_display_name") <= 160),
  "promptpay_verified_at" INTEGER CHECK ("promptpay_verified_at" IS NULL OR (typeof("promptpay_verified_at") = 'integer' AND "promptpay_verified_at" > 0)),
  "bank_name" TEXT CHECK ("bank_name" IS NULL OR length("bank_name") <= 120),
  "bank_account_no" TEXT CHECK ("bank_account_no" IS NULL OR length("bank_account_no") <= 40),
  "bank_account_name" TEXT CHECK ("bank_account_name" IS NULL OR length("bank_account_name") <= 160),
  "logo_file_id" TEXT,
  "signature_file_id" TEXT,
  "updated_by" TEXT NOT NULL REFERENCES "users" ("id") ON DELETE RESTRICT,
  "created_at" INTEGER NOT NULL,
  "updated_at" INTEGER NOT NULL,
  "version" INTEGER NOT NULL DEFAULT 1 CHECK (typeof("version") = 'integer' AND "version" > 0),
  CHECK (
    ("promptpay_proxy_type" IS NULL AND "promptpay_proxy_value" IS NULL)
    OR ("promptpay_proxy_type" IS NOT NULL AND "promptpay_proxy_value" IS NOT NULL)
  ),
  CHECK (
    "promptpay_verified_at" IS NULL
    OR (
      "promptpay_proxy_type" IS NOT NULL
      AND "promptpay_proxy_value" IS NOT NULL
      AND "promptpay_display_name" IS NOT NULL
      AND length(trim("promptpay_display_name")) > 0
    )
  ),
  FOREIGN KEY ("workspace_id", "logo_file_id") REFERENCES "billing_files" ("workspace_id", "id") ON DELETE RESTRICT,
  FOREIGN KEY ("workspace_id", "signature_file_id") REFERENCES "billing_files" ("workspace_id", "id") ON DELETE RESTRICT
);

CREATE INDEX "idx_workspace_billing_profiles_updated_by"
  ON "workspace_billing_profiles" ("updated_by");
CREATE INDEX "idx_workspace_billing_profiles_logo"
  ON "workspace_billing_profiles" ("workspace_id", "logo_file_id");
CREATE INDEX "idx_workspace_billing_profiles_sig"
  ON "workspace_billing_profiles" ("workspace_id", "signature_file_id");

-- 3) Workspace Clients (customers / brands for QT and RC)
CREATE TABLE "workspace_clients" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "workspace_id" TEXT NOT NULL REFERENCES "workspaces" ("id") ON DELETE RESTRICT,
  "entity_type" TEXT NOT NULL DEFAULT 'juristic' CHECK ("entity_type" IN ('individual', 'juristic')),
  "legal_name" TEXT NOT NULL CHECK (length(trim("legal_name")) > 0 AND length("legal_name") <= 200),
  "tax_id_13" TEXT CHECK ("tax_id_13" IS NULL OR (length("tax_id_13") = 13 AND NOT ("tax_id_13" GLOB '*[^0-9]*'))),
  "branch_code" TEXT NOT NULL DEFAULT '00000' CHECK (length("branch_code") = 5 AND NOT ("branch_code" GLOB '*[^0-9]*')),
  "address_text" TEXT CHECK ("address_text" IS NULL OR length("address_text") <= 1000),
  "contact_name" TEXT CHECK ("contact_name" IS NULL OR length("contact_name") <= 160),
  "contact_email" TEXT CHECK ("contact_email" IS NULL OR length("contact_email") <= 160),
  "contact_phone" TEXT CHECK ("contact_phone" IS NULL OR length("contact_phone") <= 40),
  "default_wht_bps" INTEGER CHECK ("default_wht_bps" IS NULL OR (typeof("default_wht_bps") = 'integer' AND "default_wht_bps" >= 0 AND "default_wht_bps" <= 1500)),
  "archived_at" INTEGER,
  "created_by" TEXT NOT NULL REFERENCES "users" ("id") ON DELETE RESTRICT,
  "created_at" INTEGER NOT NULL,
  "updated_at" INTEGER NOT NULL,
  "version" INTEGER NOT NULL DEFAULT 1 CHECK (typeof("version") = 'integer' AND "version" > 0),
  UNIQUE ("workspace_id", "id")
);

CREATE INDEX "idx_workspace_clients_ws_archived_name"
  ON "workspace_clients" ("workspace_id", "archived_at", "legal_name", "id");
CREATE INDEX "idx_workspace_clients_created_by"
  ON "workspace_clients" ("created_by");

-- 4) Document Number Counters (atomic running numbers per issuer/type/year/series)
CREATE TABLE "document_number_counters" (
  "workspace_id" TEXT NOT NULL REFERENCES "workspaces" ("id") ON DELETE RESTRICT,
  "issuer_key" TEXT NOT NULL DEFAULT 'DEFAULT' CHECK (length(trim("issuer_key")) > 0 AND length("issuer_key") <= 32),
  "doc_type" TEXT NOT NULL CHECK ("doc_type" IN ('QT', 'RC')),
  "fiscal_year" INTEGER NOT NULL CHECK (typeof("fiscal_year") = 'integer' AND "fiscal_year" >= 2000 AND "fiscal_year" <= 2100),
  "series_code" TEXT NOT NULL DEFAULT 'MAIN' CHECK (length(trim("series_code")) > 0 AND length("series_code") <= 16),
  "next_value" INTEGER NOT NULL DEFAULT 1 CHECK (typeof("next_value") = 'integer' AND "next_value" > 0),
  "updated_at" INTEGER NOT NULL,
  PRIMARY KEY ("workspace_id", "issuer_key", "doc_type", "fiscal_year", "series_code")
);

-- 5) Billing Documents (QT & RC headers + immutable snapshots)
CREATE TABLE "billing_documents" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "workspace_id" TEXT NOT NULL REFERENCES "workspaces" ("id") ON DELETE RESTRICT,
  "doc_type" TEXT NOT NULL CHECK ("doc_type" IN ('QT', 'RC')),
  "issuer_key" TEXT NOT NULL DEFAULT 'DEFAULT' CHECK (length(trim("issuer_key")) > 0 AND length("issuer_key") <= 32),
  "series_code" TEXT NOT NULL DEFAULT 'MAIN' CHECK (length(trim("series_code")) > 0 AND length("series_code") <= 16),
  "fiscal_year" INTEGER NOT NULL CHECK (typeof("fiscal_year") = 'integer' AND "fiscal_year" >= 2000 AND "fiscal_year" <= 2100),
  "doc_no" TEXT,
  "status" TEXT NOT NULL DEFAULT 'draft' CHECK (
    ("doc_type" = 'QT' AND "status" IN ('draft', 'issued', 'accepted', 'partially_paid', 'paid', 'void', 'expired'))
    OR ("doc_type" = 'RC' AND "status" IN ('draft', 'issued', 'void'))
  ),
  "client_id" TEXT NOT NULL,
  "job_id" TEXT,
  "content_id" TEXT,
  "finance_id" TEXT,
  "parent_qt_id" TEXT,
  "void_of_id" TEXT,
  "issue_date" TEXT NOT NULL,
  "valid_until_date" TEXT,
  "currency" TEXT NOT NULL DEFAULT 'THB' CHECK ("currency" = 'THB'),
  "vat_mode" TEXT NOT NULL DEFAULT 'none' CHECK ("vat_mode" IN ('none', 'exempt', 'zero_rated', 'exclusive', 'inclusive')),
  "vat_bps" INTEGER NOT NULL DEFAULT 0 CHECK (typeof("vat_bps") = 'integer' AND "vat_bps" >= 0 AND "vat_bps" <= 1500),
  "pricing_mode" TEXT NOT NULL DEFAULT 'gross' CHECK ("pricing_mode" IN ('gross', 'net_after_wht')),
  "wht_bps" INTEGER NOT NULL DEFAULT 0 CHECK (typeof("wht_bps") = 'integer' AND "wht_bps" >= 0 AND "wht_bps" <= 1500),
  "wht_income_label" TEXT CHECK ("wht_income_label" IS NULL OR length("wht_income_label") <= 160),
  "subtotal_satang" INTEGER NOT NULL DEFAULT 0 CHECK (typeof("subtotal_satang") = 'integer' AND "subtotal_satang" >= 0 AND "subtotal_satang" <= 9000000000000),
  "discount_satang" INTEGER NOT NULL DEFAULT 0 CHECK (typeof("discount_satang") = 'integer' AND "discount_satang" >= 0 AND "discount_satang" <= 9000000000000),
  "taxable_base_satang" INTEGER NOT NULL DEFAULT 0 CHECK (typeof("taxable_base_satang") = 'integer' AND "taxable_base_satang" >= 0 AND "taxable_base_satang" <= 9000000000000),
  "vat_satang" INTEGER NOT NULL DEFAULT 0 CHECK (typeof("vat_satang") = 'integer' AND "vat_satang" >= 0 AND "vat_satang" <= 9000000000000),
  "gross_total_satang" INTEGER NOT NULL DEFAULT 0 CHECK (typeof("gross_total_satang") = 'integer' AND "gross_total_satang" >= 0 AND "gross_total_satang" <= 9000000000000),
  "wht_satang" INTEGER NOT NULL DEFAULT 0 CHECK (typeof("wht_satang") = 'integer' AND "wht_satang" >= 0 AND "wht_satang" <= 9000000000000),
  "net_payable_satang" INTEGER NOT NULL DEFAULT 0 CHECK (typeof("net_payable_satang") = 'integer' AND "net_payable_satang" >= 0 AND "net_payable_satang" <= 9000000000000),
  "issuer_snapshot_json" TEXT NOT NULL DEFAULT '{}' CHECK (json_valid("issuer_snapshot_json")),
  "client_snapshot_json" TEXT NOT NULL DEFAULT '{}' CHECK (json_valid("client_snapshot_json")),
  "payment_snapshot_json" TEXT NOT NULL DEFAULT '{}' CHECK (json_valid("payment_snapshot_json")),
  "terms_snapshot" TEXT CHECK ("terms_snapshot" IS NULL OR length("terms_snapshot") <= 4000),
  "media_rights_snapshot" TEXT CHECK ("media_rights_snapshot" IS NULL OR length("media_rights_snapshot") <= 2000),
  "revision_limit_snapshot" TEXT CHECK ("revision_limit_snapshot" IS NULL OR length("revision_limit_snapshot") <= 500),
  "template_version" TEXT NOT NULL DEFAULT 'v1',
  "archive_file_id" TEXT,
  "archive_render_state" TEXT NOT NULL DEFAULT 'none' CHECK ("archive_render_state" IN ('none', 'pending', 'ready', 'failed')),
  "issued_at" INTEGER,
  "issued_by" TEXT REFERENCES "users" ("id") ON DELETE RESTRICT,
  "accepted_at" INTEGER,
  "accepted_by" TEXT REFERENCES "users" ("id") ON DELETE RESTRICT,
  "voided_at" INTEGER,
  "void_by" TEXT REFERENCES "users" ("id") ON DELETE RESTRICT,
  "void_reason" TEXT CHECK ("void_reason" IS NULL OR length("void_reason") <= 500),
  "created_by" TEXT NOT NULL REFERENCES "users" ("id") ON DELETE RESTRICT,
  "created_at" INTEGER NOT NULL,
  "updated_at" INTEGER NOT NULL,
  "version" INTEGER NOT NULL DEFAULT 1 CHECK (typeof("version") = 'integer' AND "version" > 0),
  CHECK ("status" = 'draft' OR "doc_no" IS NOT NULL),
  CHECK ("status" != 'void' OR ("void_reason" IS NOT NULL AND length(trim("void_reason")) > 0)),
  UNIQUE ("workspace_id", "id"),
  FOREIGN KEY ("workspace_id", "client_id") REFERENCES "workspace_clients" ("workspace_id", "id") ON DELETE RESTRICT,
  FOREIGN KEY ("workspace_id", "job_id") REFERENCES "jobs" ("workspace_id", "id") ON DELETE RESTRICT,
  FOREIGN KEY ("workspace_id", "content_id") REFERENCES "content_items" ("workspace_id", "id") ON DELETE RESTRICT,
  FOREIGN KEY ("workspace_id", "finance_id") REFERENCES "finances" ("workspace_id", "id") ON DELETE RESTRICT,
  FOREIGN KEY ("workspace_id", "parent_qt_id") REFERENCES "billing_documents" ("workspace_id", "id") ON DELETE RESTRICT,
  FOREIGN KEY ("workspace_id", "void_of_id") REFERENCES "billing_documents" ("workspace_id", "id") ON DELETE RESTRICT,
  FOREIGN KEY ("workspace_id", "archive_file_id") REFERENCES "billing_files" ("workspace_id", "id") ON DELETE RESTRICT
);

CREATE UNIQUE INDEX "uq_billing_documents_ws_doc_no"
  ON "billing_documents" ("workspace_id", "doc_no")
  WHERE "doc_no" IS NOT NULL;

CREATE INDEX "idx_billing_documents_ws_type_status_date"
  ON "billing_documents" ("workspace_id", "doc_type", "status", "issue_date", "id");
CREATE INDEX "idx_billing_documents_ws_client"
  ON "billing_documents" ("workspace_id", "client_id", "created_at", "id");
CREATE INDEX "idx_billing_documents_ws_parent_qt"
  ON "billing_documents" ("workspace_id", "parent_qt_id", "id");
CREATE INDEX "idx_billing_documents_ws_void_of"
  ON "billing_documents" ("workspace_id", "void_of_id", "id");
CREATE INDEX "idx_billing_documents_ws_job"
  ON "billing_documents" ("workspace_id", "job_id", "id");
CREATE INDEX "idx_billing_documents_ws_content"
  ON "billing_documents" ("workspace_id", "content_id", "id");
CREATE INDEX "idx_billing_documents_ws_finance"
  ON "billing_documents" ("workspace_id", "finance_id", "id");
CREATE INDEX "idx_billing_documents_ws_archive_file"
  ON "billing_documents" ("workspace_id", "archive_file_id");
CREATE INDEX "idx_billing_documents_created_by"
  ON "billing_documents" ("created_by");

-- 6) Billing Document Line Items
CREATE TABLE "billing_document_items" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "workspace_id" TEXT NOT NULL REFERENCES "workspaces" ("id") ON DELETE RESTRICT,
  "document_id" TEXT NOT NULL,
  "sort_order" INTEGER NOT NULL DEFAULT 0 CHECK (typeof("sort_order") = 'integer' AND "sort_order" >= 0),
  "source_type" TEXT NOT NULL DEFAULT 'manual' CHECK ("source_type" IN ('manual', 'job', 'content')),
  "source_id" TEXT,
  "description" TEXT NOT NULL CHECK (length(trim("description")) > 0 AND length("description") <= 500),
  "qty_x1000" INTEGER NOT NULL CHECK (typeof("qty_x1000") = 'integer' AND "qty_x1000" > 0 AND "qty_x1000" <= 1000000000),
  "unit_label" TEXT NOT NULL DEFAULT 'รายการ' CHECK (length(trim("unit_label")) > 0 AND length("unit_label") <= 40),
  "unit_price_satang" INTEGER NOT NULL CHECK (typeof("unit_price_satang") = 'integer' AND "unit_price_satang" >= 0 AND "unit_price_satang" <= 9000000000000),
  "discount_satang" INTEGER NOT NULL DEFAULT 0 CHECK (typeof("discount_satang") = 'integer' AND "discount_satang" >= 0 AND "discount_satang" <= 9000000000000),
  "line_total_satang" INTEGER NOT NULL CHECK (typeof("line_total_satang") = 'integer' AND "line_total_satang" >= 0 AND "line_total_satang" <= 9000000000000),
  "wht_applicable" INTEGER NOT NULL DEFAULT 1 CHECK (typeof("wht_applicable") = 'integer' AND "wht_applicable" IN (0, 1)),
  UNIQUE ("workspace_id", "id"),
  FOREIGN KEY ("workspace_id", "document_id") REFERENCES "billing_documents" ("workspace_id", "id") ON DELETE RESTRICT
);

CREATE INDEX "idx_billing_document_items_ws_doc_sort"
  ON "billing_document_items" ("workspace_id", "document_id", "sort_order", "id");

-- 7) Billing Installments (payment milestones & 50 Tawi WHT cert tracking)
CREATE TABLE "billing_installments" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "workspace_id" TEXT NOT NULL REFERENCES "workspaces" ("id") ON DELETE RESTRICT,
  "qt_document_id" TEXT NOT NULL,
  "installment_no" INTEGER NOT NULL CHECK (typeof("installment_no") = 'integer' AND "installment_no" > 0),
  "label" TEXT NOT NULL CHECK (length(trim("label")) > 0 AND length("label") <= 160),
  "due_date" TEXT,
  "base_amount_satang" INTEGER NOT NULL CHECK (typeof("base_amount_satang") = 'integer' AND "base_amount_satang" >= 0 AND "base_amount_satang" <= 9000000000000),
  "vat_satang" INTEGER NOT NULL DEFAULT 0 CHECK (typeof("vat_satang") = 'integer' AND "vat_satang" >= 0 AND "vat_satang" <= 9000000000000),
  "gross_amount_satang" INTEGER NOT NULL CHECK (typeof("gross_amount_satang") = 'integer' AND "gross_amount_satang" >= 0 AND "gross_amount_satang" <= 9000000000000),
  "wht_satang" INTEGER NOT NULL DEFAULT 0 CHECK (typeof("wht_satang") = 'integer' AND "wht_satang" >= 0 AND "wht_satang" <= 9000000000000),
  "net_transfer_satang" INTEGER NOT NULL CHECK (typeof("net_transfer_satang") = 'integer' AND "net_transfer_satang" >= 0 AND "net_transfer_satang" <= 9000000000000),
  "finance_id" TEXT,
  "finance_receipt_id" TEXT,
  "rc_document_id" TEXT,
  "status" TEXT NOT NULL DEFAULT 'planned' CHECK ("status" IN ('planned', 'receivable_created', 'paid', 'void')),
  "actual_received_satang" INTEGER CHECK ("actual_received_satang" IS NULL OR (typeof("actual_received_satang") = 'integer' AND "actual_received_satang" >= 0 AND "actual_received_satang" <= 9000000000000)),
  "actual_wht_satang" INTEGER CHECK ("actual_wht_satang" IS NULL OR (typeof("actual_wht_satang") = 'integer' AND "actual_wht_satang" >= 0 AND "actual_wht_satang" <= 9000000000000)),
  "received_date" TEXT,
  "wht_cert_status" TEXT NOT NULL DEFAULT 'not_required' CHECK ("wht_cert_status" IN ('not_required', 'pending', 'received')),
  "wht_cert_file_id" TEXT,
  "wht_cert_received_date" TEXT,
  "created_at" INTEGER NOT NULL,
  "updated_at" INTEGER NOT NULL,
  "version" INTEGER NOT NULL DEFAULT 1 CHECK (typeof("version") = 'integer' AND "version" > 0),
  UNIQUE ("workspace_id", "id"),
  UNIQUE ("workspace_id", "qt_document_id", "installment_no"),
  FOREIGN KEY ("workspace_id", "qt_document_id") REFERENCES "billing_documents" ("workspace_id", "id") ON DELETE RESTRICT,
  FOREIGN KEY ("workspace_id", "finance_id") REFERENCES "finances" ("workspace_id", "id") ON DELETE RESTRICT,
  FOREIGN KEY ("workspace_id", "finance_receipt_id") REFERENCES "finance_receipts" ("workspace_id", "id") ON DELETE RESTRICT,
  FOREIGN KEY ("workspace_id", "rc_document_id") REFERENCES "billing_documents" ("workspace_id", "id") ON DELETE RESTRICT,
  FOREIGN KEY ("workspace_id", "wht_cert_file_id") REFERENCES "billing_files" ("workspace_id", "id") ON DELETE RESTRICT
);

CREATE INDEX "idx_billing_installments_ws_qt_no"
  ON "billing_installments" ("workspace_id", "qt_document_id", "installment_no");
CREATE INDEX "idx_billing_installments_ws_status_due"
  ON "billing_installments" ("workspace_id", "status", "due_date", "id");
CREATE INDEX "idx_billing_installments_ws_finance"
  ON "billing_installments" ("workspace_id", "finance_id");
CREATE INDEX "idx_billing_installments_ws_receipt"
  ON "billing_installments" ("workspace_id", "finance_receipt_id");
CREATE INDEX "idx_billing_installments_ws_rc"
  ON "billing_installments" ("workspace_id", "rc_document_id");
CREATE INDEX "idx_billing_installments_ws_wht_file"
  ON "billing_installments" ("workspace_id", "wht_cert_file_id");
