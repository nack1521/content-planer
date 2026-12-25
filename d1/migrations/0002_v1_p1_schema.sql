-- Content Planner v1 (Cloudflare D1) — Migration 0002: Full Phase 1 Schema
-- Builds on 0001_v1_runtime_bootstrap.sql (auth_user, auth_session, auth_account, auth_verification, users).
-- Enforces tenant isolation via composite (workspace_id, id) and (workspace_id, user_id) foreign keys
-- with ON DELETE RESTRICT (no cascading deletes on business/financial history), satang integer bounds,
-- enum/boolean/json_valid checks, partial unique indexes, workspace-led indexes, and batch assertion guards.

-- =============================================================================
-- 1. Identity, Workspace, Membership, Preferences, Modules, Approval Slots (§4.2)
-- =============================================================================

-- Monotonic session epoch on domain users closes login-vs-suspend races (SEC01).
ALTER TABLE "users"
  ADD COLUMN "session_epoch" INTEGER NOT NULL DEFAULT 1
  CHECK (typeof("session_epoch") = 'integer' AND "session_epoch" > 0);

CREATE TABLE "workspaces" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "kind" TEXT NOT NULL CHECK ("kind" IN ('personal', 'team')),
  "name" TEXT NOT NULL CHECK (length(trim("name")) > 0),
  "personal_user_id" TEXT UNIQUE REFERENCES "users" ("id") ON DELETE RESTRICT,
  "state" TEXT NOT NULL DEFAULT 'active' CHECK ("state" IN ('active', 'suspended', 'archived')),
  "timezone" TEXT NOT NULL DEFAULT 'Asia/Bangkok' CHECK ("timezone" = 'Asia/Bangkok'),
  "currency" TEXT NOT NULL DEFAULT 'THB' CHECK ("currency" = 'THB'),
  "created_at" INTEGER NOT NULL,
  "updated_at" INTEGER NOT NULL,
  "version" INTEGER NOT NULL DEFAULT 1 CHECK (typeof("version") = 'integer' AND "version" > 0),
  CHECK (
    ("kind" = 'personal' AND "personal_user_id" IS NOT NULL)
    OR ("kind" = 'team' AND "personal_user_id" IS NULL)
  )
);

CREATE TABLE "workspace_members" (
  "workspace_id" TEXT NOT NULL REFERENCES "workspaces" ("id") ON DELETE RESTRICT,
  "user_id" TEXT NOT NULL REFERENCES "users" ("id") ON DELETE RESTRICT,
  "role" TEXT NOT NULL CHECK ("role" IN ('owner', 'manager', 'secretary', 'kol', 'viewer')),
  "state" TEXT NOT NULL DEFAULT 'active' CHECK ("state" IN ('active', 'removed')),
  "joined_at" INTEGER NOT NULL,
  "created_at" INTEGER NOT NULL,
  "updated_at" INTEGER NOT NULL,
  "version" INTEGER NOT NULL DEFAULT 1 CHECK (typeof("version") = 'integer' AND "version" > 0),
  PRIMARY KEY ("workspace_id", "user_id")
);

CREATE INDEX "idx_workspace_members_user_state_ws"
  ON "workspace_members" ("user_id", "state", "workspace_id");

CREATE UNIQUE INDEX "uq_workspace_members_active_owner"
  ON "workspace_members" ("workspace_id")
  WHERE "role" = 'owner' AND "state" = 'active';

CREATE TABLE "workspace_invites" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "workspace_id" TEXT NOT NULL REFERENCES "workspaces" ("id") ON DELETE RESTRICT,
  "email_normalized" TEXT NOT NULL,
  "role" TEXT NOT NULL CHECK ("role" IN ('manager', 'secretary', 'kol', 'viewer')),
  "token_hash" TEXT NOT NULL UNIQUE,
  "expires_at" INTEGER NOT NULL,
  "accepted_by" TEXT REFERENCES "users" ("id") ON DELETE RESTRICT,
  "accepted_at" INTEGER,
  "revoked_at" INTEGER,
  "created_by" TEXT NOT NULL REFERENCES "users" ("id") ON DELETE RESTRICT,
  "created_at" INTEGER NOT NULL,
  UNIQUE ("workspace_id", "id")
);

CREATE INDEX "idx_workspace_invites_ws_email_exp"
  ON "workspace_invites" ("workspace_id", "email_normalized", "expires_at");
CREATE INDEX "idx_workspace_invites_created_by"
  ON "workspace_invites" ("created_by");
CREATE INDEX "idx_workspace_invites_accepted_by"
  ON "workspace_invites" ("accepted_by");

CREATE TABLE "user_preferences" (
  "user_id" TEXT NOT NULL PRIMARY KEY REFERENCES "users" ("id") ON DELETE RESTRICT,
  "locale" TEXT NOT NULL DEFAULT 'th' CHECK ("locale" IN ('th', 'en')),
  "theme" TEXT NOT NULL DEFAULT 'light' CHECK ("theme" IN ('light', 'dark', 'system')),
  "default_platforms_json" TEXT NOT NULL DEFAULT '[]' CHECK (json_valid("default_platforms_json")),
  "created_at" INTEGER NOT NULL,
  "updated_at" INTEGER NOT NULL,
  "version" INTEGER NOT NULL DEFAULT 1 CHECK (typeof("version") = 'integer' AND "version" > 0)
);

CREATE TABLE "member_preferences" (
  "workspace_id" TEXT NOT NULL REFERENCES "workspaces" ("id") ON DELETE RESTRICT,
  "user_id" TEXT NOT NULL,
  "sidebar_collapsed" INTEGER NOT NULL DEFAULT 0 CHECK (typeof("sidebar_collapsed") = 'integer' AND "sidebar_collapsed" IN (0, 1)),
  "created_at" INTEGER NOT NULL,
  "updated_at" INTEGER NOT NULL,
  "version" INTEGER NOT NULL DEFAULT 1 CHECK (typeof("version") = 'integer' AND "version" > 0),
  PRIMARY KEY ("workspace_id", "user_id"),
  FOREIGN KEY ("workspace_id", "user_id") REFERENCES "workspace_members" ("workspace_id", "user_id") ON DELETE RESTRICT
);

CREATE TABLE "workspace_modules" (
  "workspace_id" TEXT NOT NULL REFERENCES "workspaces" ("id") ON DELETE RESTRICT,
  "module_key" TEXT NOT NULL CHECK ("module_key" IN ('summary', 'planner', 'tasks', 'calendar', 'ideas', 'jobs', 'items', 'expenses', 'finance')),
  "enabled" INTEGER NOT NULL DEFAULT 1 CHECK (typeof("enabled") = 'integer' AND "enabled" IN (0, 1)),
  "updated_by" TEXT NOT NULL REFERENCES "users" ("id") ON DELETE RESTRICT,
  "created_at" INTEGER NOT NULL,
  "updated_at" INTEGER NOT NULL,
  "version" INTEGER NOT NULL DEFAULT 1 CHECK (typeof("version") = 'integer' AND "version" > 0),
  PRIMARY KEY ("workspace_id", "module_key")
);

CREATE INDEX "idx_workspace_modules_updated_by"
  ON "workspace_modules" ("updated_by");

CREATE TABLE "approval_slots" (
  "workspace_id" TEXT NOT NULL REFERENCES "workspaces" ("id") ON DELETE RESTRICT,
  "slot" INTEGER NOT NULL CHECK (typeof("slot") = 'integer' AND "slot" IN (1, 2)),
  "primary_user_id" TEXT NOT NULL,
  "backup_user_id" TEXT,
  "created_at" INTEGER NOT NULL,
  "updated_at" INTEGER NOT NULL,
  "version" INTEGER NOT NULL DEFAULT 1 CHECK (typeof("version") = 'integer' AND "version" > 0),
  PRIMARY KEY ("workspace_id", "slot"),
  CHECK ("backup_user_id" IS NULL OR "primary_user_id" != "backup_user_id"),
  FOREIGN KEY ("workspace_id", "primary_user_id") REFERENCES "workspace_members" ("workspace_id", "user_id") ON DELETE RESTRICT,
  FOREIGN KEY ("workspace_id", "backup_user_id") REFERENCES "workspace_members" ("workspace_id", "user_id") ON DELETE RESTRICT
);

CREATE INDEX "idx_approval_slots_primary"
  ON "approval_slots" ("workspace_id", "primary_user_id");
CREATE INDEX "idx_approval_slots_backup"
  ON "approval_slots" ("workspace_id", "backup_user_id");

CREATE TABLE "platform_admins" (
  "user_id" TEXT NOT NULL PRIMARY KEY REFERENCES "users" ("id") ON DELETE RESTRICT,
  "access_subject" TEXT NOT NULL UNIQUE,
  "state" TEXT NOT NULL DEFAULT 'active' CHECK ("state" IN ('active', 'revoked')),
  "created_at" INTEGER NOT NULL
);

-- =============================================================================
-- 2. Private R2 File Metadata (placed before items/expenses/finances for FKs)
-- =============================================================================

CREATE TABLE "files" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "workspace_id" TEXT NOT NULL REFERENCES "workspaces" ("id") ON DELETE RESTRICT,
  "uploader_id" TEXT NOT NULL REFERENCES "users" ("id") ON DELETE RESTRICT,
  "purpose" TEXT NOT NULL CHECK ("purpose" IN ('item_image', 'expense_slip', 'invoice', 'receive')),
  "original_name" TEXT NOT NULL,
  "mime" TEXT NOT NULL,
  "size_bytes" INTEGER NOT NULL CHECK (typeof("size_bytes") = 'integer' AND "size_bytes" > 0 AND "size_bytes" <= 104857600),
  "source_sha256" TEXT NOT NULL,
  "object_key" TEXT NOT NULL UNIQUE,
  "state" TEXT NOT NULL DEFAULT 'quarantined' CHECK ("state" IN ('quarantined', 'processing', 'ready', 'rejected', 'deleted')),
  "created_at" INTEGER NOT NULL,
  "ready_at" INTEGER,
  "deleted_at" INTEGER,
  UNIQUE ("workspace_id", "id")
);

CREATE INDEX "idx_files_ws_purpose_sha256"
  ON "files" ("workspace_id", "purpose", "source_sha256");
CREATE INDEX "idx_files_ws_state_created_id"
  ON "files" ("workspace_id", "state", "created_at", "id");
CREATE INDEX "idx_files_uploader"
  ON "files" ("uploader_id");

-- =============================================================================
-- 3. Planning, Jobs, KOL Assignments, Content, Tasks, Items, Reviews (§4.3)
-- =============================================================================

CREATE TABLE "number_counters" (
  "workspace_id" TEXT NOT NULL REFERENCES "workspaces" ("id") ON DELETE RESTRICT,
  "kind" TEXT NOT NULL CHECK ("kind" IN ('job', 'content', 'item')),
  "year" INTEGER NOT NULL CHECK (typeof("year") = 'integer' AND "year" >= 0),
  "next_value" INTEGER NOT NULL CHECK (typeof("next_value") = 'integer' AND "next_value" > 0),
  PRIMARY KEY ("workspace_id", "kind", "year")
);

CREATE TABLE "content_pillars" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "workspace_id" TEXT NOT NULL REFERENCES "workspaces" ("id") ON DELETE RESTRICT,
  "name_th" TEXT NOT NULL CHECK (length(trim("name_th")) > 0),
  "name_en" TEXT NOT NULL CHECK (length(trim("name_en")) > 0),
  "color_token" TEXT NOT NULL,
  "sort_order" INTEGER NOT NULL DEFAULT 0 CHECK (typeof("sort_order") = 'integer'),
  "created_by" TEXT NOT NULL REFERENCES "users" ("id") ON DELETE RESTRICT,
  "archived_at" INTEGER,
  "created_at" INTEGER NOT NULL,
  "updated_at" INTEGER NOT NULL,
  "version" INTEGER NOT NULL DEFAULT 1 CHECK (typeof("version") = 'integer' AND "version" > 0),
  UNIQUE ("workspace_id", "id"),
  UNIQUE ("workspace_id", "name_th"),
  UNIQUE ("workspace_id", "name_en")
);

CREATE INDEX "idx_content_pillars_ws_sort_id"
  ON "content_pillars" ("workspace_id", "sort_order", "id");
CREATE INDEX "idx_content_pillars_created_by"
  ON "content_pillars" ("created_by");

CREATE TABLE "jobs" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "workspace_id" TEXT NOT NULL REFERENCES "workspaces" ("id") ON DELETE RESTRICT,
  "code" TEXT NOT NULL,
  "title" TEXT NOT NULL CHECK (length(trim("title")) > 0),
  "brand" TEXT,
  "mode" TEXT NOT NULL DEFAULT 'online' CHECK ("mode" IN ('online', 'offline')),
  "clip_count" INTEGER NOT NULL DEFAULT 0 CHECK (typeof("clip_count") = 'integer' AND "clip_count" >= 0),
  "post_count" INTEGER NOT NULL DEFAULT 0 CHECK (typeof("post_count") = 'integer' AND "post_count" >= 0),
  "description" TEXT,
  "brief_url" TEXT,
  "location" TEXT,
  "budget_satang" INTEGER NOT NULL DEFAULT 0 CHECK (typeof("budget_satang") = 'integer' AND "budget_satang" >= 0 AND "budget_satang" <= 9000000000000),
  "terms" TEXT,
  "private_notes" TEXT,
  "status" TEXT NOT NULL DEFAULT 'new' CHECK ("status" IN ('new', 'needs_info', 'accepted', 'declined', 'completed', 'cancelled')),
  "received_at" INTEGER,
  "deadline_date" TEXT,
  "inquiry_status" TEXT NOT NULL DEFAULT 'none' CHECK ("inquiry_status" IN ('none', 'waiting', 'resolved')),
  "shipping_status" TEXT NOT NULL DEFAULT 'not_required' CHECK ("shipping_status" IN ('not_required', 'pending', 'shipped', 'received')),
  "delivery_status" TEXT NOT NULL DEFAULT 'not_started' CHECK ("delivery_status" IN ('not_started', 'in_progress', 'delivered')),
  "cancel_reason" TEXT,
  "created_by" TEXT NOT NULL REFERENCES "users" ("id") ON DELETE RESTRICT,
  "archived_at" INTEGER,
  "created_at" INTEGER NOT NULL,
  "updated_at" INTEGER NOT NULL,
  "version" INTEGER NOT NULL DEFAULT 1 CHECK (typeof("version") = 'integer' AND "version" > 0),
  UNIQUE ("workspace_id", "id"),
  UNIQUE ("workspace_id", "code")
);

CREATE INDEX "idx_jobs_ws_status_deadline_id"
  ON "jobs" ("workspace_id", "status", "deadline_date", "id");
CREATE INDEX "idx_jobs_ws_created_id"
  ON "jobs" ("workspace_id", "created_at", "id");
CREATE INDEX "idx_jobs_created_by"
  ON "jobs" ("created_by");

CREATE TABLE "job_assignments" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "workspace_id" TEXT NOT NULL REFERENCES "workspaces" ("id") ON DELETE RESTRICT,
  "job_id" TEXT NOT NULL,
  "user_id" TEXT NOT NULL,
  "fee_satang" INTEGER NOT NULL DEFAULT 0 CHECK (typeof("fee_satang") = 'integer' AND "fee_satang" >= 0 AND "fee_satang" <= 9000000000000),
  "state" TEXT NOT NULL DEFAULT 'active' CHECK ("state" IN ('active', 'removed')),
  "assigned_by" TEXT NOT NULL REFERENCES "users" ("id") ON DELETE RESTRICT,
  "created_at" INTEGER NOT NULL,
  "updated_at" INTEGER NOT NULL,
  "version" INTEGER NOT NULL DEFAULT 1 CHECK (typeof("version") = 'integer' AND "version" > 0),
  UNIQUE ("workspace_id", "id"),
  UNIQUE ("workspace_id", "job_id", "user_id"),
  FOREIGN KEY ("workspace_id", "job_id") REFERENCES "jobs" ("workspace_id", "id") ON DELETE RESTRICT,
  FOREIGN KEY ("workspace_id", "user_id") REFERENCES "workspace_members" ("workspace_id", "user_id") ON DELETE RESTRICT
);

CREATE INDEX "idx_job_assignments_ws_user_state_job"
  ON "job_assignments" ("workspace_id", "user_id", "state", "job_id");
CREATE INDEX "idx_job_assignments_assigned_by"
  ON "job_assignments" ("assigned_by");

CREATE TABLE "content_items" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "workspace_id" TEXT NOT NULL REFERENCES "workspaces" ("id") ON DELETE RESTRICT,
  "code" TEXT NOT NULL,
  "job_id" TEXT,
  "assigned_to" TEXT,
  "pillar_id" TEXT,
  "title" TEXT NOT NULL CHECK (length(trim("title")) > 0),
  "objective" TEXT,
  "platforms_json" TEXT NOT NULL DEFAULT '[]' CHECK (json_valid("platforms_json")),
  "format" TEXT CHECK ("format" IS NULL OR "format" IN ('short', 'carousel', 'long', 'infographic', 'story', 'photo')),
  "goal" TEXT CHECK ("goal" IS NULL OR "goal" IN ('awareness', 'engagement', 'growth', 'leads', 'conversion')),
  "content_type" TEXT NOT NULL DEFAULT 'other' CHECK ("content_type" IN ('ootd', 'review', 'grwm', 'event', 'other')),
  "media_kind" TEXT NOT NULL DEFAULT 'video' CHECK ("media_kind" IN ('video', 'photo', 'mixed')),
  "status" TEXT NOT NULL DEFAULT 'idea' CHECK ("status" IN ('idea', 'researching', 'scripting', 'recording', 'editing', 'reviewing', 'scheduled', 'published')),
  "progress" INTEGER NOT NULL DEFAULT 0 CHECK (typeof("progress") = 'integer' AND "progress" >= 0 AND "progress" <= 100),
  "publish_date" TEXT,
  "publish_at" INTEGER,
  "publish_time_known" INTEGER NOT NULL DEFAULT 0 CHECK (typeof("publish_time_known") = 'integer' AND "publish_time_known" IN (0, 1)),
  "product_received_date" TEXT,
  "shoot_date" TEXT,
  "edit_date" TEXT,
  "hook" TEXT,
  "production_detail" TEXT,
  "caption" TEXT,
  "cta" TEXT,
  "hashtags_json" TEXT NOT NULL DEFAULT '[]' CHECK (json_valid("hashtags_json")),
  "notes" TEXT,
  "created_by" TEXT NOT NULL REFERENCES "users" ("id") ON DELETE RESTRICT,
  "archived_at" INTEGER,
  "created_at" INTEGER NOT NULL,
  "updated_at" INTEGER NOT NULL,
  "version" INTEGER NOT NULL DEFAULT 1 CHECK (typeof("version") = 'integer' AND "version" > 0),
  CHECK (
    ("publish_time_known" = 0 AND "publish_at" IS NULL)
    OR ("publish_time_known" = 1 AND "publish_date" IS NOT NULL AND "publish_at" IS NOT NULL)
  ),
  UNIQUE ("workspace_id", "id"),
  UNIQUE ("workspace_id", "code"),
  FOREIGN KEY ("workspace_id", "job_id") REFERENCES "jobs" ("workspace_id", "id") ON DELETE RESTRICT,
  FOREIGN KEY ("workspace_id", "assigned_to") REFERENCES "workspace_members" ("workspace_id", "user_id") ON DELETE RESTRICT,
  FOREIGN KEY ("workspace_id", "pillar_id") REFERENCES "content_pillars" ("workspace_id", "id") ON DELETE RESTRICT
);

CREATE INDEX "idx_content_items_ws_status_pub_id"
  ON "content_items" ("workspace_id", "status", "publish_date", "id");
CREATE INDEX "idx_content_items_ws_job_assignee_id"
  ON "content_items" ("workspace_id", "job_id", "assigned_to", "id");
CREATE INDEX "idx_content_items_ws_assignee_status_id"
  ON "content_items" ("workspace_id", "assigned_to", "status", "id");
CREATE INDEX "idx_content_items_ws_archived_created_id"
  ON "content_items" ("workspace_id", "archived_at", "created_at", "id");
CREATE INDEX "idx_content_items_ws_pillar_id"
  ON "content_items" ("workspace_id", "pillar_id", "id");
CREATE INDEX "idx_content_items_created_by"
  ON "content_items" ("created_by");

CREATE TABLE "content_links" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "workspace_id" TEXT NOT NULL REFERENCES "workspaces" ("id") ON DELETE RESTRICT,
  "content_id" TEXT NOT NULL,
  "link_type" TEXT NOT NULL CHECK ("link_type" IN ('idea_source', 'asset', 'published', 'note')),
  "platform" TEXT CHECK ("platform" IS NULL OR "platform" IN ('tiktok', 'instagram', 'youtube', 'facebook', 'x')),
  "url" TEXT NOT NULL,
  "label" TEXT,
  "sort_order" INTEGER NOT NULL DEFAULT 0 CHECK (typeof("sort_order") = 'integer' AND "sort_order" >= 0 AND "sort_order" <= 10000),
  "created_by" TEXT NOT NULL REFERENCES "users" ("id") ON DELETE RESTRICT,
  "created_at" INTEGER NOT NULL,
  "updated_at" INTEGER NOT NULL,
  "version" INTEGER NOT NULL DEFAULT 1 CHECK (typeof("version") = 'integer' AND "version" > 0),
  UNIQUE ("workspace_id", "id"),
  FOREIGN KEY ("workspace_id", "content_id") REFERENCES "content_items" ("workspace_id", "id") ON DELETE RESTRICT
);

CREATE INDEX "idx_content_links_ws_content_sort_id"
  ON "content_links" ("workspace_id", "content_id", "sort_order", "id");
CREATE INDEX "idx_content_links_created_by"
  ON "content_links" ("created_by");

CREATE TABLE "production_tasks" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "workspace_id" TEXT NOT NULL REFERENCES "workspaces" ("id") ON DELETE RESTRICT,
  "content_id" TEXT,
  "assigned_to" TEXT,
  "title" TEXT NOT NULL CHECK (length(trim("title")) > 0),
  "status" TEXT NOT NULL DEFAULT 'not_started' CHECK ("status" IN ('not_started', 'in_progress', 'done')),
  "due_date" TEXT,
  "priority" TEXT CHECK ("priority" IS NULL OR "priority" IN ('low', 'medium', 'high')),
  "task_type" TEXT CHECK ("task_type" IS NULL OR "task_type" IN ('video', 'photo', 'post', 'other')),
  "description" TEXT,
  "created_by" TEXT NOT NULL REFERENCES "users" ("id") ON DELETE RESTRICT,
  "archived_at" INTEGER,
  "created_at" INTEGER NOT NULL,
  "updated_at" INTEGER NOT NULL,
  "version" INTEGER NOT NULL DEFAULT 1 CHECK (typeof("version") = 'integer' AND "version" > 0),
  UNIQUE ("workspace_id", "id"),
  FOREIGN KEY ("workspace_id", "content_id") REFERENCES "content_items" ("workspace_id", "id") ON DELETE RESTRICT,
  FOREIGN KEY ("workspace_id", "assigned_to") REFERENCES "workspace_members" ("workspace_id", "user_id") ON DELETE RESTRICT
);

CREATE INDEX "idx_production_tasks_ws_assignee_status_due_id"
  ON "production_tasks" ("workspace_id", "assigned_to", "status", "due_date", "id");
CREATE INDEX "idx_production_tasks_ws_content_id"
  ON "production_tasks" ("workspace_id", "content_id", "id");
CREATE INDEX "idx_production_tasks_created_by"
  ON "production_tasks" ("created_by");

CREATE TABLE "reference_accounts" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "workspace_id" TEXT NOT NULL REFERENCES "workspaces" ("id") ON DELETE RESTRICT,
  "platform" TEXT NOT NULL CHECK ("platform" IN ('tiktok', 'instagram', 'youtube', 'facebook', 'x')),
  "account_label" TEXT NOT NULL CHECK (length(trim("account_label")) > 0),
  "url" TEXT NOT NULL,
  "notes" TEXT,
  "created_by" TEXT NOT NULL REFERENCES "users" ("id") ON DELETE RESTRICT,
  "archived_at" INTEGER,
  "created_at" INTEGER NOT NULL,
  "updated_at" INTEGER NOT NULL,
  "version" INTEGER NOT NULL DEFAULT 1 CHECK (typeof("version") = 'integer' AND "version" > 0),
  UNIQUE ("workspace_id", "id")
);

CREATE INDEX "idx_reference_accounts_ws_platform_label_id"
  ON "reference_accounts" ("workspace_id", "platform", "account_label", "id");
CREATE INDEX "idx_reference_accounts_created_by"
  ON "reference_accounts" ("created_by");

CREATE TABLE "items" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "workspace_id" TEXT NOT NULL REFERENCES "workspaces" ("id") ON DELETE RESTRICT,
  "code" TEXT NOT NULL,
  "name" TEXT NOT NULL CHECK (length(trim("name")) > 0),
  "brand" TEXT,
  "product_url" TEXT,
  "status" TEXT NOT NULL DEFAULT 'available' CHECK ("status" IN ('available', 'ordered', 'received', 'returned', 'archived')),
  "owner_user_id" TEXT,
  "hashtags_json" TEXT NOT NULL DEFAULT '[]' CHECK (json_valid("hashtags_json")),
  "image_file_id" TEXT,
  "created_by" TEXT NOT NULL REFERENCES "users" ("id") ON DELETE RESTRICT,
  "archived_at" INTEGER,
  "created_at" INTEGER NOT NULL,
  "updated_at" INTEGER NOT NULL,
  "version" INTEGER NOT NULL DEFAULT 1 CHECK (typeof("version") = 'integer' AND "version" > 0),
  UNIQUE ("workspace_id", "id"),
  UNIQUE ("workspace_id", "code"),
  FOREIGN KEY ("workspace_id", "owner_user_id") REFERENCES "workspace_members" ("workspace_id", "user_id") ON DELETE RESTRICT,
  FOREIGN KEY ("workspace_id", "image_file_id") REFERENCES "files" ("workspace_id", "id") ON DELETE RESTRICT
);

CREATE INDEX "idx_items_ws_status_name_id"
  ON "items" ("workspace_id", "status", "name", "id");
CREATE INDEX "idx_items_ws_owner"
  ON "items" ("workspace_id", "owner_user_id");
CREATE INDEX "idx_items_ws_image_file"
  ON "items" ("workspace_id", "image_file_id");
CREATE INDEX "idx_items_created_by"
  ON "items" ("created_by");

CREATE TABLE "content_items_items" (
  "workspace_id" TEXT NOT NULL REFERENCES "workspaces" ("id") ON DELETE RESTRICT,
  "content_id" TEXT NOT NULL,
  "item_id" TEXT NOT NULL,
  "quantity" INTEGER NOT NULL DEFAULT 1 CHECK (typeof("quantity") = 'integer' AND "quantity" > 0),
  PRIMARY KEY ("workspace_id", "content_id", "item_id"),
  FOREIGN KEY ("workspace_id", "content_id") REFERENCES "content_items" ("workspace_id", "id") ON DELETE RESTRICT,
  FOREIGN KEY ("workspace_id", "item_id") REFERENCES "items" ("workspace_id", "id") ON DELETE RESTRICT
);

CREATE INDEX "idx_content_items_items_ws_item_content"
  ON "content_items_items" ("workspace_id", "item_id", "content_id");

CREATE TABLE "submissions" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "workspace_id" TEXT NOT NULL REFERENCES "workspaces" ("id") ON DELETE RESTRICT,
  "content_id" TEXT NOT NULL,
  "revision" INTEGER NOT NULL CHECK (typeof("revision") = 'integer' AND "revision" > 0),
  "content_version" INTEGER NOT NULL CHECK (typeof("content_version") = 'integer' AND "content_version" > 0),
  "url" TEXT NOT NULL,
  "note" TEXT,
  "submitted_by" TEXT NOT NULL REFERENCES "users" ("id") ON DELETE RESTRICT,
  "submitted_at" INTEGER NOT NULL,
  UNIQUE ("workspace_id", "id"),
  UNIQUE ("workspace_id", "content_id", "revision"),
  FOREIGN KEY ("workspace_id", "content_id") REFERENCES "content_items" ("workspace_id", "id") ON DELETE RESTRICT
);

CREATE INDEX "idx_submissions_ws_content_submitted_id"
  ON "submissions" ("workspace_id", "content_id", "submitted_at", "id");
CREATE INDEX "idx_submissions_submitted_by"
  ON "submissions" ("submitted_by");

CREATE TABLE "review_decisions" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "workspace_id" TEXT NOT NULL REFERENCES "workspaces" ("id") ON DELETE RESTRICT,
  "submission_id" TEXT NOT NULL,
  "decision" TEXT NOT NULL CHECK ("decision" IN ('approved', 'changes_requested')),
  "comment" TEXT,
  "reviewer_id" TEXT NOT NULL REFERENCES "users" ("id") ON DELETE RESTRICT,
  "decided_at" INTEGER NOT NULL,
  CHECK ("decision" != 'changes_requested' OR ("comment" IS NOT NULL AND length(trim("comment")) > 0)),
  UNIQUE ("workspace_id", "id"),
  UNIQUE ("workspace_id", "submission_id"),
  FOREIGN KEY ("workspace_id", "submission_id") REFERENCES "submissions" ("workspace_id", "id") ON DELETE RESTRICT
);

CREATE INDEX "idx_review_decisions_reviewer"
  ON "review_decisions" ("reviewer_id");

-- =============================================================================
-- 4. Expenses, Dual Approvals, Finances, Receipts, Slip Claims (§4.4)
-- =============================================================================

CREATE TABLE "expenses" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "workspace_id" TEXT NOT NULL REFERENCES "workspaces" ("id") ON DELETE RESTRICT,
  "content_id" TEXT,
  "category" TEXT NOT NULL CHECK ("category" IN ('management', 'item', 'commission', 'other')),
  "requester_id" TEXT NOT NULL,
  "amount_satang" INTEGER NOT NULL CHECK (typeof("amount_satang") = 'integer' AND "amount_satang" > 0 AND "amount_satang" <= 9000000000000),
  "currency" TEXT NOT NULL DEFAULT 'THB' CHECK ("currency" = 'THB'),
  "payee" TEXT NOT NULL CHECK (length(trim("payee")) > 0),
  "description" TEXT,
  "status" TEXT NOT NULL DEFAULT 'draft' CHECK ("status" IN ('draft', 'pending', 'approved', 'rejected', 'paid', 'void')),
  "revision" INTEGER NOT NULL DEFAULT 1 CHECK (typeof("revision") = 'integer' AND "revision" > 0),
  "slip_file_id" TEXT,
  "paid_at" INTEGER,
  "void_reason" TEXT,
  "replacement_of" TEXT,
  "created_by" TEXT NOT NULL REFERENCES "users" ("id") ON DELETE RESTRICT,
  "archived_at" INTEGER,
  "created_at" INTEGER NOT NULL,
  "updated_at" INTEGER NOT NULL,
  "version" INTEGER NOT NULL DEFAULT 1 CHECK (typeof("version") = 'integer' AND "version" > 0),
  UNIQUE ("workspace_id", "id"),
  FOREIGN KEY ("workspace_id", "content_id") REFERENCES "content_items" ("workspace_id", "id") ON DELETE RESTRICT,
  FOREIGN KEY ("workspace_id", "requester_id") REFERENCES "workspace_members" ("workspace_id", "user_id") ON DELETE RESTRICT,
  FOREIGN KEY ("workspace_id", "slip_file_id") REFERENCES "files" ("workspace_id", "id") ON DELETE RESTRICT,
  FOREIGN KEY ("workspace_id", "replacement_of") REFERENCES "expenses" ("workspace_id", "id") ON DELETE RESTRICT
);

CREATE INDEX "idx_expenses_ws_content_status_id"
  ON "expenses" ("workspace_id", "content_id", "status", "id");
CREATE INDEX "idx_expenses_ws_status_created_id"
  ON "expenses" ("workspace_id", "status", "created_at", "id");
CREATE INDEX "idx_expenses_ws_requester_id"
  ON "expenses" ("workspace_id", "requester_id", "id");
CREATE INDEX "idx_expenses_ws_slip_file"
  ON "expenses" ("workspace_id", "slip_file_id");
CREATE INDEX "idx_expenses_ws_replacement_of"
  ON "expenses" ("workspace_id", "replacement_of");
CREATE INDEX "idx_expenses_created_by"
  ON "expenses" ("created_by");

CREATE TABLE "expense_revision_slots" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "workspace_id" TEXT NOT NULL REFERENCES "workspaces" ("id") ON DELETE RESTRICT,
  "expense_id" TEXT NOT NULL,
  "revision" INTEGER NOT NULL CHECK (typeof("revision") = 'integer' AND "revision" > 0),
  "slot" INTEGER NOT NULL CHECK (typeof("slot") = 'integer' AND "slot" IN (1, 2)),
  "primary_user_id" TEXT NOT NULL,
  "backup_user_id" TEXT,
  "created_at" INTEGER NOT NULL,
  CHECK ("backup_user_id" IS NULL OR "primary_user_id" != "backup_user_id"),
  UNIQUE ("workspace_id", "id"),
  UNIQUE ("workspace_id", "expense_id", "revision", "slot"),
  FOREIGN KEY ("workspace_id", "expense_id") REFERENCES "expenses" ("workspace_id", "id") ON DELETE RESTRICT,
  FOREIGN KEY ("workspace_id", "primary_user_id") REFERENCES "workspace_members" ("workspace_id", "user_id") ON DELETE RESTRICT,
  FOREIGN KEY ("workspace_id", "backup_user_id") REFERENCES "workspace_members" ("workspace_id", "user_id") ON DELETE RESTRICT
);

CREATE INDEX "idx_expense_rev_slots_primary"
  ON "expense_revision_slots" ("workspace_id", "primary_user_id");
CREATE INDEX "idx_expense_rev_slots_backup"
  ON "expense_revision_slots" ("workspace_id", "backup_user_id");

CREATE TABLE "expense_approvals" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "workspace_id" TEXT NOT NULL REFERENCES "workspaces" ("id") ON DELETE RESTRICT,
  "expense_id" TEXT NOT NULL,
  "revision" INTEGER NOT NULL CHECK (typeof("revision") = 'integer' AND "revision" > 0),
  "slot" INTEGER NOT NULL CHECK (typeof("slot") = 'integer' AND "slot" IN (1, 2)),
  "approver_id" TEXT NOT NULL,
  "decision" TEXT NOT NULL CHECK ("decision" IN ('approved', 'rejected')),
  "comment" TEXT,
  "decided_at" INTEGER NOT NULL,
  CHECK ("decision" != 'rejected' OR ("comment" IS NOT NULL AND length(trim("comment")) > 0)),
  UNIQUE ("workspace_id", "id"),
  UNIQUE ("workspace_id", "expense_id", "revision", "slot"),
  UNIQUE ("workspace_id", "expense_id", "revision", "approver_id"),
  FOREIGN KEY ("workspace_id", "expense_id", "revision", "slot") REFERENCES "expense_revision_slots" ("workspace_id", "expense_id", "revision", "slot") ON DELETE RESTRICT,
  FOREIGN KEY ("workspace_id", "approver_id") REFERENCES "workspace_members" ("workspace_id", "user_id") ON DELETE RESTRICT
);

CREATE INDEX "idx_expense_approvals_approver"
  ON "expense_approvals" ("workspace_id", "approver_id");

CREATE TABLE "finances" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "workspace_id" TEXT NOT NULL REFERENCES "workspaces" ("id") ON DELETE RESTRICT,
  "content_id" TEXT NOT NULL,
  "fee_satang" INTEGER NOT NULL DEFAULT 0 CHECK (typeof("fee_satang") = 'integer' AND "fee_satang" >= 0 AND "fee_satang" <= 9000000000000),
  "commission_income_satang" INTEGER NOT NULL DEFAULT 0 CHECK (typeof("commission_income_satang") = 'integer' AND "commission_income_satang" >= 0 AND "commission_income_satang" <= 9000000000000),
  "withholding_bps" INTEGER NOT NULL DEFAULT 300 CHECK (typeof("withholding_bps") = 'integer' AND "withholding_bps" IN (0, 300)),
  "withholding_base" TEXT NOT NULL DEFAULT 'fee' CHECK ("withholding_base" IN ('fee', 'fee_and_commission')),
  "due_date" TEXT,
  "invoice_file_id" TEXT,
  "created_by" TEXT NOT NULL REFERENCES "users" ("id") ON DELETE RESTRICT,
  "archived_at" INTEGER,
  "created_at" INTEGER NOT NULL,
  "updated_at" INTEGER NOT NULL,
  "version" INTEGER NOT NULL DEFAULT 1 CHECK (typeof("version") = 'integer' AND "version" > 0),
  UNIQUE ("workspace_id", "id"),
  UNIQUE ("workspace_id", "content_id"),
  FOREIGN KEY ("workspace_id", "content_id") REFERENCES "content_items" ("workspace_id", "id") ON DELETE RESTRICT,
  FOREIGN KEY ("workspace_id", "invoice_file_id") REFERENCES "files" ("workspace_id", "id") ON DELETE RESTRICT
);

CREATE INDEX "idx_finances_ws_due_id"
  ON "finances" ("workspace_id", "due_date", "id");
CREATE INDEX "idx_finances_ws_invoice_file"
  ON "finances" ("workspace_id", "invoice_file_id");
CREATE INDEX "idx_finances_created_by"
  ON "finances" ("created_by");

CREATE TABLE "finance_receipts" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "workspace_id" TEXT NOT NULL REFERENCES "workspaces" ("id") ON DELETE RESTRICT,
  "finance_id" TEXT NOT NULL,
  "amount_satang" INTEGER NOT NULL CHECK (typeof("amount_satang") = 'integer' AND "amount_satang" > 0 AND "amount_satang" <= 9000000000000),
  "received_date" TEXT NOT NULL,
  "receive_file_id" TEXT,
  "recorded_by" TEXT NOT NULL REFERENCES "users" ("id") ON DELETE RESTRICT,
  "voided_at" INTEGER,
  "void_reason" TEXT,
  "created_at" INTEGER NOT NULL,
  UNIQUE ("workspace_id", "id"),
  FOREIGN KEY ("workspace_id", "finance_id") REFERENCES "finances" ("workspace_id", "id") ON DELETE RESTRICT,
  FOREIGN KEY ("workspace_id", "receive_file_id") REFERENCES "files" ("workspace_id", "id") ON DELETE RESTRICT
);

CREATE INDEX "idx_finance_receipts_ws_finance_date_id"
  ON "finance_receipts" ("workspace_id", "finance_id", "received_date", "id");
CREATE INDEX "idx_finance_receipts_ws_receive_file"
  ON "finance_receipts" ("workspace_id", "receive_file_id");
CREATE INDEX "idx_finance_receipts_recorded_by"
  ON "finance_receipts" ("recorded_by");

CREATE TABLE "slip_claims" (
  "workspace_id" TEXT NOT NULL REFERENCES "workspaces" ("id") ON DELETE RESTRICT,
  "source_sha256" TEXT NOT NULL,
  "expense_id" TEXT NOT NULL,
  "file_id" TEXT NOT NULL,
  "created_at" INTEGER NOT NULL,
  PRIMARY KEY ("workspace_id", "source_sha256"),
  FOREIGN KEY ("workspace_id", "expense_id") REFERENCES "expenses" ("workspace_id", "id") ON DELETE RESTRICT,
  FOREIGN KEY ("workspace_id", "file_id") REFERENCES "files" ("workspace_id", "id") ON DELETE RESTRICT
);

CREATE INDEX "idx_slip_claims_ws_expense"
  ON "slip_claims" ("workspace_id", "expense_id");
CREATE INDEX "idx_slip_claims_ws_file"
  ON "slip_claims" ("workspace_id", "file_id");

-- =============================================================================
-- 5. Saved Views, Favourites, Templates, Idempotency, Audit, Outbox, Ops (§4.5)
-- =============================================================================

CREATE TABLE "saved_views" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "workspace_id" TEXT NOT NULL REFERENCES "workspaces" ("id") ON DELETE RESTRICT,
  "module_key" TEXT NOT NULL CHECK ("module_key" IN ('summary', 'planner', 'tasks', 'calendar', 'ideas', 'jobs', 'items', 'expenses', 'finance')),
  "owner_user_id" TEXT,
  "visibility" TEXT NOT NULL CHECK ("visibility" IN ('private', 'workspace')),
  "name" TEXT NOT NULL CHECK (length(trim("name")) > 0),
  "view_type" TEXT NOT NULL CHECK ("view_type" IN ('table', 'card', 'kanban', 'calendar')),
  "config_json" TEXT NOT NULL DEFAULT '{}' CHECK (json_valid("config_json")),
  "created_by" TEXT NOT NULL REFERENCES "users" ("id") ON DELETE RESTRICT,
  "archived_at" INTEGER,
  "created_at" INTEGER NOT NULL,
  "updated_at" INTEGER NOT NULL,
  "version" INTEGER NOT NULL DEFAULT 1 CHECK (typeof("version") = 'integer' AND "version" > 0),
  CHECK (("visibility" = 'private' AND "owner_user_id" IS NOT NULL) OR "visibility" = 'workspace'),
  UNIQUE ("workspace_id", "id"),
  FOREIGN KEY ("workspace_id", "owner_user_id") REFERENCES "workspace_members" ("workspace_id", "user_id") ON DELETE RESTRICT
);

CREATE UNIQUE INDEX "uq_saved_views_private"
  ON "saved_views" ("workspace_id", "owner_user_id", "module_key", "name")
  WHERE "visibility" = 'private';

CREATE UNIQUE INDEX "uq_saved_views_workspace"
  ON "saved_views" ("workspace_id", "module_key", "name")
  WHERE "visibility" = 'workspace';

CREATE INDEX "idx_saved_views_ws_module_vis_id"
  ON "saved_views" ("workspace_id", "module_key", "visibility", "id");
CREATE INDEX "idx_saved_views_ws_owner"
  ON "saved_views" ("workspace_id", "owner_user_id");
CREATE INDEX "idx_saved_views_created_by"
  ON "saved_views" ("created_by");

CREATE TABLE "favourites" (
  "workspace_id" TEXT NOT NULL REFERENCES "workspaces" ("id") ON DELETE RESTRICT,
  "user_id" TEXT NOT NULL,
  "target_type" TEXT NOT NULL CHECK ("target_type" IN ('view', 'job', 'content')),
  "target_id" TEXT NOT NULL,
  "sort_order" INTEGER NOT NULL DEFAULT 0 CHECK (typeof("sort_order") = 'integer'),
  PRIMARY KEY ("workspace_id", "user_id", "target_type", "target_id"),
  FOREIGN KEY ("workspace_id", "user_id") REFERENCES "workspace_members" ("workspace_id", "user_id") ON DELETE RESTRICT
);

CREATE INDEX "idx_favourites_ws_user_sort"
  ON "favourites" ("workspace_id", "user_id", "sort_order");

CREATE TABLE "templates" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "workspace_id" TEXT NOT NULL REFERENCES "workspaces" ("id") ON DELETE RESTRICT,
  "module_key" TEXT NOT NULL CHECK ("module_key" IN ('job', 'content', 'task')),
  "audience" TEXT NOT NULL CHECK ("audience" IN ('creator', 'manager', 'kol', 'secretary')),
  "name" TEXT NOT NULL CHECK (length(trim("name")) > 0),
  "defaults_json" TEXT NOT NULL DEFAULT '{}' CHECK (json_valid("defaults_json")),
  "created_by" TEXT NOT NULL REFERENCES "users" ("id") ON DELETE RESTRICT,
  "archived_at" INTEGER,
  "created_at" INTEGER NOT NULL,
  "updated_at" INTEGER NOT NULL,
  "version" INTEGER NOT NULL DEFAULT 1 CHECK (typeof("version") = 'integer' AND "version" > 0),
  UNIQUE ("workspace_id", "id")
);

CREATE INDEX "idx_templates_ws_module_audience_id"
  ON "templates" ("workspace_id", "module_key", "audience", "id");
CREATE INDEX "idx_templates_created_by"
  ON "templates" ("created_by");

CREATE TABLE "mutation_requests" (
  "workspace_id" TEXT NOT NULL REFERENCES "workspaces" ("id") ON DELETE RESTRICT,
  "user_id" TEXT NOT NULL,
  "operation" TEXT NOT NULL,
  "request_key" TEXT NOT NULL,
  "payload_hash" TEXT NOT NULL,
  "resource_id" TEXT,
  "result_json" TEXT CHECK ("result_json" IS NULL OR json_valid("result_json")),
  "created_at" INTEGER NOT NULL,
  "expires_at" INTEGER NOT NULL,
  PRIMARY KEY ("workspace_id", "user_id", "operation", "request_key"),
  FOREIGN KEY ("workspace_id", "user_id") REFERENCES "workspace_members" ("workspace_id", "user_id") ON DELETE RESTRICT
);

CREATE INDEX "idx_mutation_requests_ws_expires"
  ON "mutation_requests" ("workspace_id", "expires_at");

CREATE TABLE "audit_events" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "workspace_id" TEXT REFERENCES "workspaces" ("id") ON DELETE RESTRICT,
  "actor_user_id" TEXT REFERENCES "users" ("id") ON DELETE RESTRICT,
  "actor_type" TEXT NOT NULL CHECK ("actor_type" IN ('user', 'system', 'admin')),
  "action" TEXT NOT NULL,
  "entity_type" TEXT NOT NULL,
  "entity_id" TEXT,
  "request_id" TEXT NOT NULL,
  "safe_diff_json" TEXT NOT NULL DEFAULT '{}' CHECK (json_valid("safe_diff_json")),
  "occurred_at" INTEGER NOT NULL
);

CREATE INDEX "idx_audit_events_ws_occurred_id"
  ON "audit_events" ("workspace_id", "occurred_at", "id");
CREATE INDEX "idx_audit_events_actor_occurred"
  ON "audit_events" ("actor_user_id", "occurred_at");

CREATE TABLE "outbox_events" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "workspace_id" TEXT NOT NULL REFERENCES "workspaces" ("id") ON DELETE RESTRICT,
  "event_key" TEXT NOT NULL,
  "event_type" TEXT NOT NULL,
  "entity_id" TEXT NOT NULL,
  "recipient_user_id" TEXT REFERENCES "users" ("id") ON DELETE RESTRICT,
  "payload_json" TEXT NOT NULL DEFAULT '{}' CHECK (json_valid("payload_json")),
  "state" TEXT NOT NULL DEFAULT 'pending' CHECK ("state" IN ('pending', 'delivered', 'failed')),
  "attempts" INTEGER NOT NULL DEFAULT 0 CHECK (typeof("attempts") = 'integer' AND "attempts" >= 0),
  "next_attempt_at" INTEGER NOT NULL,
  "created_at" INTEGER NOT NULL,
  UNIQUE ("workspace_id", "id"),
  UNIQUE ("workspace_id", "event_key")
);

CREATE INDEX "idx_outbox_events_state_next_id"
  ON "outbox_events" ("state", "next_attempt_at", "id");
CREATE INDEX "idx_outbox_events_ws_state_next"
  ON "outbox_events" ("workspace_id", "state", "next_attempt_at");
CREATE INDEX "idx_outbox_events_recipient"
  ON "outbox_events" ("recipient_user_id");

CREATE TABLE "feature_flag_changes" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "environment" TEXT NOT NULL CHECK ("environment" IN ('preview', 'production')),
  "workspace_id" TEXT REFERENCES "workspaces" ("id") ON DELETE RESTRICT,
  "flag_key" TEXT NOT NULL,
  "enabled" INTEGER NOT NULL CHECK (typeof("enabled") = 'integer' AND "enabled" IN (0, 1)),
  "revision" INTEGER NOT NULL CHECK (typeof("revision") = 'integer' AND "revision" > 0),
  "actor_user_id" TEXT NOT NULL REFERENCES "users" ("id") ON DELETE RESTRICT,
  "applied_at" INTEGER,
  "created_at" INTEGER NOT NULL,
  "state" TEXT NOT NULL DEFAULT 'pending' CHECK ("state" IN ('pending', 'published', 'failed'))
);

CREATE INDEX "idx_feature_flag_changes_env_ws_key_rev"
  ON "feature_flag_changes" ("environment", "workspace_id", "flag_key", "revision");
CREATE INDEX "idx_feature_flag_changes_actor"
  ON "feature_flag_changes" ("actor_user_id");
CREATE INDEX "idx_feature_flag_changes_ws"
  ON "feature_flag_changes" ("workspace_id");

CREATE TABLE "ops_commands" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "environment" TEXT NOT NULL CHECK ("environment" IN ('preview', 'production')),
  "action" TEXT NOT NULL CHECK ("action" IN ('deploy', 'rollback', 'backup')),
  "target_ref" TEXT NOT NULL,
  "idempotency_key" TEXT NOT NULL UNIQUE,
  "requested_by" TEXT NOT NULL REFERENCES "users" ("id") ON DELETE RESTRICT,
  "state" TEXT NOT NULL DEFAULT 'queued' CHECK ("state" IN ('queued', 'running', 'succeeded', 'failed', 'unknown')),
  "external_run_id" TEXT,
  "safe_error" TEXT,
  "created_at" INTEGER NOT NULL,
  "finished_at" INTEGER
);

CREATE INDEX "idx_ops_commands_env_created_id"
  ON "ops_commands" ("environment", "created_at", "id");
CREATE INDEX "idx_ops_commands_requested_by"
  ON "ops_commands" ("requested_by");

CREATE UNIQUE INDEX "uq_ops_commands_active_deploy_rollback"
  ON "ops_commands" ("environment")
  WHERE "action" IN ('deploy', 'rollback') AND "state" IN ('queued', 'running', 'unknown');

-- =============================================================================
-- 6. Atomic D1 Batch Command Guard Table (§5 #4)
-- =============================================================================
-- Conditional writes in D1.batch() insert a guard row with success = CASE WHEN
-- changes() = expected AND <invariants> THEN 1 ELSE 0 END. Any zero-row update
-- or revoked-state violation trips CHECK (success = 1) and aborts the entire
-- batch atomically so no child/audit/outbox rows commit.

CREATE TABLE "batch_command_guards" (
  "guard_key" TEXT NOT NULL PRIMARY KEY,
  "workspace_id" TEXT NOT NULL REFERENCES "workspaces" ("id") ON DELETE RESTRICT,
  "request_id" TEXT NOT NULL,
  "success" INTEGER NOT NULL CHECK (typeof("success") = 'integer' AND "success" = 1),
  "created_at" INTEGER NOT NULL
);

CREATE INDEX "idx_batch_command_guards_ws_created"
  ON "batch_command_guards" ("workspace_id", "created_at");
