import { randomUUID } from "node:crypto";
import { buildAuditEventStatement } from "@/lib/v1/dal/audit";
import {
  ACTIVE_WORKSPACE_EXISTS_SQL,
  buildActiveMemberWithRolesSql,
  buildBatchGuardStatement,
  executeGuardedBatch,
} from "@/lib/v1/dal/batch";
import { getScopedContentDetail } from "@/lib/v1/dal/content";
import { assertNoForbiddenFields, DalError } from "@/lib/v1/dal/errors";
import {
  buildIdempotencyStatements,
  checkIdempotencyReplay,
  resolveIdempotencyConflict,
} from "@/lib/v1/dal/idempotency";
import { buildOutboxEventStatement } from "@/lib/v1/dal/outbox";
import {
  assertValidScope,
  type Scope,
  type WorkspaceRole,
} from "@/lib/v1/dal/scope";
import {
  assertEnumValue,
  assertNoUnknownKeys,
  assertOptionalText,
  assertSafeHttpUrl,
} from "@/lib/v1/dal/validation";

export const REVIEW_DECISIONS = ["approved", "changes_requested"] as const;
export type ReviewDecisionType = (typeof REVIEW_DECISIONS)[number];

const SUBMIT_ROLES: readonly WorkspaceRole[] = [
  "owner",
  "manager",
  "secretary",
  "kol",
];
const REVIEW_DECISION_ROLES: readonly WorkspaceRole[] = ["owner", "manager"];

export interface ReviewDecisionDto {
  id: string;
  submissionId: string;
  decision: ReviewDecisionType;
  comment: string | null;
  reviewerId: string;
  reviewerName: string;
  decidedAt: number;
}

export interface SubmissionDto {
  id: string;
  contentId: string;
  revision: number;
  contentVersion: number;
  url: string;
  note: string | null;
  submittedBy: string;
  submittedByName: string;
  submittedAt: number;
  decision: ReviewDecisionDto | null;
  isCurrentVersion: boolean;
  isLatest: boolean;
}

export interface ContentReviewStateDto {
  contentId: string;
  currentContentVersion: number;
  latestRevision: number;
  isApprovedForCurrentVersion: boolean;
  hasStaleApproval: boolean;
  submissions: SubmissionDto[];
}

interface RawSubmissionWithDecisionRow {
  id: string;
  content_id: string;
  revision: number;
  content_version: number;
  url: string;
  note: string | null;
  submitted_by: string;
  submitted_by_name: string;
  submitted_at: number;
  decision_id: string | null;
  decision: ReviewDecisionType | null;
  decision_comment: string | null;
  reviewer_id: string | null;
  reviewer_name: string | null;
  decided_at: number | null;
}

function projectSubmissionRow(
  row: RawSubmissionWithDecisionRow,
  currentContentVersion: number,
  latestRevision: number
): SubmissionDto {
  return {
    id: row.id,
    contentId: row.content_id,
    revision: row.revision,
    contentVersion: row.content_version,
    url: row.url,
    note: row.note,
    submittedBy: row.submitted_by,
    submittedByName: row.submitted_by_name,
    submittedAt: row.submitted_at,
    decision:
      row.decision_id && row.decision && row.reviewer_id && row.decided_at !== null
        ? {
            id: row.decision_id,
            submissionId: row.id,
            decision: row.decision,
            comment: row.decision_comment,
            reviewerId: row.reviewer_id,
            reviewerName: row.reviewer_name ?? "",
            decidedAt: row.decided_at,
          }
        : null,
    isCurrentVersion: row.content_version === currentContentVersion,
    isLatest: row.revision === latestRevision,
  };
}

/**
 * Lists immutable submission revisions and their review decisions for a visible content item.
 * KOL sees only submissions on own assigned content on active job assignments (SEC05).
 */
export async function listScopedContentReviews(
  scope: Scope,
  contentId: string
): Promise<ContentReviewStateDto> {
  assertValidScope(scope);
  const detail = await getScopedContentDetail(scope, contentId);
  const currentVersion = detail.item.version;

  let rows: RawSubmissionWithDecisionRow[];
  try {
    const res = await scope.bindings.db
      .prepare(
        `SELECT
           s.id, s.content_id, s.revision, s.content_version, s.url, s.note,
           s.submitted_by, su.display_name AS submitted_by_name, s.submitted_at,
           rd.id AS decision_id, rd.decision, rd.comment AS decision_comment,
           rd.reviewer_id, ru.display_name AS reviewer_name, rd.decided_at
         FROM submissions s
         INNER JOIN users su ON su.id = s.submitted_by
         LEFT JOIN review_decisions rd
           ON rd.workspace_id = s.workspace_id
          AND rd.submission_id = s.id
         LEFT JOIN users ru ON ru.id = rd.reviewer_id
         WHERE s.workspace_id = ? AND s.content_id = ?
         ORDER BY s.revision DESC
         LIMIT 100`
      )
      .bind(scope.workspaceId, detail.item.id)
      .all<RawSubmissionWithDecisionRow>();
    rows = res.results ?? [];
  } catch {
    throw new DalError(503, "SERVICE_UNAVAILABLE", scope.requestId);
  }

  const latestRevision = rows.length > 0 ? rows[0].revision : 0;
  const submissions = rows.map((r) =>
    projectSubmissionRow(r, currentVersion, latestRevision)
  );
  const latest = submissions[0] ?? null;
  const isApprovedForCurrentVersion = Boolean(
    latest &&
      latest.decision?.decision === "approved" &&
      latest.contentVersion === currentVersion
  );
  const hasStaleApproval = Boolean(
    !isApprovedForCurrentVersion &&
      submissions.some(
        (s) =>
          s.decision?.decision === "approved" &&
          (s.contentVersion !== currentVersion || !s.isLatest)
      )
  );

  return {
    contentId: detail.item.id,
    currentContentVersion: currentVersion,
    latestRevision,
    isApprovedForCurrentVersion,
    hasStaleApproval,
    submissions,
  };
}

/**
 * Appends an immutable draft/revision submission for a content item (§3.3 #2 / SEC25).
 * - Allowed: Personal owner, Owner, Manager, Secretary, or assigned active KOL (Viewer -> 403).
 * - Captures `content_version = content_items.version` atomically inside guarded D1 batch.
 * - Idempotent retry with same key+payload returns the single created revision (SEC15).
 */
export async function createScopedSubmission(
  scope: Scope,
  contentId: string,
  rawBody: unknown,
  meta?: { idempotencyKey?: string | null; nowMs?: number }
): Promise<{ submission: SubmissionDto; replayed: boolean }> {
  assertValidScope(scope);
  if (!SUBMIT_ROLES.includes(scope.role)) {
    throw new DalError(403, "FORBIDDEN", scope.requestId);
  }
  const id = contentId.trim();
  if (!id) {
    throw new DalError(404, "NOT_FOUND", scope.requestId);
  }
  if (!rawBody || typeof rawBody !== "object" || Array.isArray(rawBody)) {
    throw new DalError(422, "INVALID_INPUT", scope.requestId);
  }

  assertNoForbiddenFields(rawBody, scope.requestId, [
    "id",
    "revision",
    "content_version",
    "contentVersion",
    "submitted_by",
    "submittedBy",
    "decision",
    "approved",
  ]);
  const body = rawBody as Record<string, unknown>;
  assertNoUnknownKeys(
    body,
    new Set(["url", "note", "idempotencyKey"]),
    scope.requestId
  );

  const url = assertSafeHttpUrl(body.url, scope.requestId);
  const note = assertOptionalText(body.note, 2000, scope.requestId, "note");
  const nowMs = meta?.nowMs ?? Date.now();
  const idempotencyKey =
    meta?.idempotencyKey?.trim() ||
    (typeof body.idempotencyKey === "string" ? body.idempotencyKey.trim() : "") ||
    null;

  // Verify access to content (KOL gets 404 on unassigned/removed job assignment).
  const currentDetail = await getScopedContentDetail(scope, id);
  if (currentDetail.item.archivedAt !== null) {
    throw new DalError(404, "NOT_FOUND", scope.requestId);
  }

  const opName = `content.submission.create.v1:${id}`;
  const canonicalPayload = { url, note };

  let idemMeta: { requestKey: string; payloadHash: string } | null = null;
  if (idempotencyKey) {
    const replay = await checkIdempotencyReplay<{ id: string }>(scope, {
      operation: opName,
      requestKey: idempotencyKey,
      payload: canonicalPayload,
      nowMs,
      verifyReplayAccess: async () => {
        if (!SUBMIT_ROLES.includes(scope.role)) {
          throw new DalError(403, "FORBIDDEN", scope.requestId);
        }
        await getScopedContentDetail(scope, id);
      },
    });
    if (replay.replayed && replay.resourceId) {
      const reviewState = await listScopedContentReviews(scope, id);
      const found = reviewState.submissions.find((s) => s.id === replay.resourceId);
      if (found) {
        return { submission: found, replayed: true };
      }
    }
    if (!replay.replayed) {
      idemMeta = { requestKey: replay.requestKey, payloadHash: replay.payloadHash };
    }
  }

  const submissionId = randomUUID();
  const db = scope.bindings.db;
  const isKol = scope.role === "kol";

  const roleGuardSql = isKol
    ? `${buildActiveMemberWithRolesSql(["kol"])} AND c.assigned_to = ? AND c.job_id IS NOT NULL AND EXISTS (
         SELECT 1 FROM job_assignments ja
         WHERE ja.workspace_id = c.workspace_id
           AND ja.job_id = c.job_id
           AND ja.user_id = ?
           AND ja.state = 'active'
       )`
    : buildActiveMemberWithRolesSql(["owner", "manager", "secretary"]);

  const insertBindings: unknown[] = [
    submissionId,
    scope.workspaceId,
    url,
    note,
    scope.userId,
    nowMs,
    scope.workspaceId,
    id,
    scope.workspaceId,
    scope.workspaceId,
    scope.userId,
  ];
  if (isKol) {
    insertBindings.push(scope.userId, scope.userId);
  }

  const statements: D1PreparedStatement[] = [
    db
      .prepare(
        `INSERT INTO submissions (
           id, workspace_id, content_id, revision, content_version,
           url, note, submitted_by, submitted_at
         )
         SELECT
           ?, ?, c.id,
           COALESCE((SELECT MAX(s2.revision) FROM submissions s2 WHERE s2.workspace_id = c.workspace_id AND s2.content_id = c.id), 0) + 1,
           c.version, ?, ?, ?, ?
         FROM content_items c
         WHERE c.workspace_id = ?
           AND c.id = ?
           AND c.archived_at IS NULL
           AND ${ACTIVE_WORKSPACE_EXISTS_SQL}
           AND ${roleGuardSql}`
      )
      .bind(...insertBindings),
    buildBatchGuardStatement(db, {
      workspaceId: scope.workspaceId,
      requestId: scope.requestId,
      expectedChanges: 1,
      nowMs,
    }),
    // Move draft content into 'reviewing' without bumping content_items.version so content_version stays aligned.
    db
      .prepare(
        `UPDATE content_items
         SET status = 'reviewing', updated_at = ?
         WHERE workspace_id = ?
           AND id = ?
           AND archived_at IS NULL
           AND status IN ('idea', 'researching', 'scripting', 'recording', 'editing')`
      )
      .bind(nowMs, scope.workspaceId, id),
    buildAuditEventStatement(scope, {
      action: "submission.create",
      entityType: "content_item",
      entityId: id,
      diff: { submissionId, contentVersion: currentDetail.item.version },
      occurredAt: nowMs,
    }),
    buildOutboxEventStatement(scope, {
      eventKey: `submission.created:${submissionId}`,
      eventType: "submission.created",
      entityId: id,
      payload: { submissionId },
      nowMs,
    }),
  ];

  if (idemMeta) {
    statements.push(
      ...buildIdempotencyStatements(scope, {
        operation: opName,
        requestKey: idemMeta.requestKey,
        payloadHash: idemMeta.payloadHash,
        resourceId: submissionId,
        result: { id: submissionId },
        nowMs,
      })
    );
  }

  try {
    await executeGuardedBatch(scope, statements, {
      onGuardFailStatus: 403,
      onGuardFailCode: "FORBIDDEN",
    });
  } catch (error) {
    if (idemMeta) {
      const resolved = await resolveIdempotencyConflict<{ id: string }>(
        scope,
        error,
        {
          operation: opName,
          requestKey: idemMeta.requestKey,
          payload: canonicalPayload,
          nowMs,
          verifyReplayAccess: async () => {
            if (!SUBMIT_ROLES.includes(scope.role)) {
              throw new DalError(403, "FORBIDDEN", scope.requestId);
            }
            await getScopedContentDetail(scope, id);
          },
        }
      );
      if (resolved.resourceId) {
        const reviewState = await listScopedContentReviews(scope, id);
        const found = reviewState.submissions.find((s) => s.id === resolved.resourceId);
        if (found) {
          return { submission: found, replayed: true };
        }
      }
    }
    throw error;
  }

  const reviewState = await listScopedContentReviews(scope, id);
  const created = reviewState.submissions.find((s) => s.id === submissionId);
  if (!created) {
    throw new DalError(503, "SERVICE_UNAVAILABLE", scope.requestId);
  }
  return { submission: created, replayed: false };
}

/**
 * Records an immutable review decision (`approved` | `changes_requested`) on a submission (SEC25).
 * - Owner / Manager / Personal owner only (403 for Secretary, KOL, Viewer).
 * - Requires `comment` when `changes_requested`.
 * - Atomically enforces in SQL WHERE: latest revision, `s.content_version = c.version`,
 *   active content, no prior decision (`UNIQUE (workspace_id, submission_id)`), and active reviewer role.
 * - Simultaneous reviewers resolve to exactly 1 winner and 1 `409 CONFLICT`.
 */
export async function createScopedReviewDecision(
  scope: Scope,
  contentId: string,
  rawBody: unknown,
  meta?: { idempotencyKey?: string | null; nowMs?: number }
): Promise<{ decision: ReviewDecisionDto; replayed: boolean }> {
  assertValidScope(scope);
  if (!REVIEW_DECISION_ROLES.includes(scope.role)) {
    throw new DalError(
      403,
      "FORBIDDEN",
      scope.requestId,
      "Only owner or manager can decide content reviews"
    );
  }
  const id = contentId.trim();
  if (!id) {
    throw new DalError(404, "NOT_FOUND", scope.requestId);
  }
  if (!rawBody || typeof rawBody !== "object" || Array.isArray(rawBody)) {
    throw new DalError(422, "INVALID_INPUT", scope.requestId);
  }

  assertNoForbiddenFields(rawBody, scope.requestId, [
    "id",
    "reviewer_id",
    "reviewerId",
    "decided_at",
    "decidedAt",
  ]);
  const body = rawBody as Record<string, unknown>;
  assertNoUnknownKeys(
    body,
    new Set(["submissionId", "decision", "comment", "idempotencyKey"]),
    scope.requestId
  );

  const submissionId =
    typeof body.submissionId === "string" && body.submissionId.trim().length > 0
      ? body.submissionId.trim()
      : "";
  if (!submissionId) {
    throw new DalError(422, "INVALID_INPUT", scope.requestId, "submissionId is required");
  }

  const decision = assertEnumValue(
    body.decision,
    REVIEW_DECISIONS,
    scope.requestId,
    "decision"
  );
  const comment = assertOptionalText(body.comment, 2000, scope.requestId, "comment");
  if (decision === "changes_requested" && !comment) {
    throw new DalError(
      422,
      "INVALID_INPUT",
      scope.requestId,
      "comment is required when requesting changes"
    );
  }

  const nowMs = meta?.nowMs ?? Date.now();
  const idempotencyKey =
    meta?.idempotencyKey?.trim() ||
    (typeof body.idempotencyKey === "string" ? body.idempotencyKey.trim() : "") ||
    null;

  const opName = `content.review.decide.v1:${id}:${submissionId}`;
  const canonicalPayload = { submissionId, decision, comment };

  let idemMeta: { requestKey: string; payloadHash: string } | null = null;
  if (idempotencyKey) {
    const replay = await checkIdempotencyReplay<{ id: string }>(scope, {
      operation: opName,
      requestKey: idempotencyKey,
      payload: canonicalPayload,
      nowMs,
      verifyReplayAccess: async () => {
        if (!REVIEW_DECISION_ROLES.includes(scope.role)) {
          throw new DalError(403, "FORBIDDEN", scope.requestId);
        }
        await getScopedContentDetail(scope, id);
      },
    });
    if (replay.replayed) {
      const reviewState = await listScopedContentReviews(scope, id);
      const sub = reviewState.submissions.find((s) => s.id === submissionId);
      if (sub?.decision) {
        return { decision: sub.decision, replayed: true };
      }
    }
    if (!replay.replayed) {
      idemMeta = { requestKey: replay.requestKey, payloadHash: replay.payloadHash };
    }
  }

  // Pre-check content & submission existence + freshness for clear 404 vs 409 status.
  const reviewState = await listScopedContentReviews(scope, id);
  const targetSub = reviewState.submissions.find((s) => s.id === submissionId);
  if (!targetSub) {
    throw new DalError(404, "NOT_FOUND", scope.requestId);
  }
  if (targetSub.decision) {
    throw new DalError(
      409,
      "CONFLICT",
      scope.requestId,
      "Submission already has a review decision"
    );
  }
  if (!targetSub.isLatest || !targetSub.isCurrentVersion) {
    throw new DalError(
      409,
      "CONFLICT",
      scope.requestId,
      "Only the latest submission matching the current content version can be reviewed"
    );
  }

  const decisionId = randomUUID();
  const db = scope.bindings.db;

  const statements: D1PreparedStatement[] = [
    db
      .prepare(
        `INSERT INTO review_decisions (
           id, workspace_id, submission_id, decision, comment, reviewer_id, decided_at
         )
         SELECT ?, ?, s.id, ?, ?, ?, ?
         FROM submissions s
         INNER JOIN content_items c
           ON c.workspace_id = s.workspace_id
          AND c.id = s.content_id
         WHERE s.workspace_id = ?
           AND s.content_id = ?
           AND s.id = ?
           AND c.archived_at IS NULL
           AND s.content_version = c.version
           AND s.revision = (
             SELECT MAX(s2.revision)
             FROM submissions s2
             WHERE s2.workspace_id = s.workspace_id
               AND s2.content_id = s.content_id
           )
           AND NOT EXISTS (
             SELECT 1 FROM review_decisions rd
             WHERE rd.workspace_id = s.workspace_id
               AND rd.submission_id = s.id
           )
           AND ${ACTIVE_WORKSPACE_EXISTS_SQL}
           AND ${buildActiveMemberWithRolesSql(REVIEW_DECISION_ROLES)}`
      )
      .bind(
        decisionId,
        scope.workspaceId,
        decision,
        comment,
        scope.userId,
        nowMs,
        scope.workspaceId,
        id,
        submissionId,
        scope.workspaceId,
        scope.workspaceId,
        scope.userId
      ),
    buildBatchGuardStatement(db, {
      workspaceId: scope.workspaceId,
      requestId: scope.requestId,
      expectedChanges: 1,
      nowMs,
    }),
  ];

  if (decision === "changes_requested") {
    statements.push(
      db
        .prepare(
          `UPDATE content_items
           SET status = 'editing', updated_at = ?
           WHERE workspace_id = ? AND id = ? AND archived_at IS NULL AND status = 'reviewing'`
        )
        .bind(nowMs, scope.workspaceId, id)
    );
  }

  statements.push(
    buildAuditEventStatement(scope, {
      action: `review.${decision}`,
      entityType: "content_item",
      entityId: id,
      diff: {
        submissionId,
        revision: targetSub.revision,
        contentVersion: targetSub.contentVersion,
        decision,
      },
      occurredAt: nowMs,
    }),
    buildOutboxEventStatement(scope, {
      eventKey: `review.decided:${submissionId}`,
      eventType: `review.${decision}`,
      entityId: id,
      recipientUserId: targetSub.submittedBy !== scope.userId ? targetSub.submittedBy : null,
      payload: { submissionId, decision },
      nowMs,
    })
  );

  if (idemMeta) {
    statements.push(
      ...buildIdempotencyStatements(scope, {
        operation: opName,
        requestKey: idemMeta.requestKey,
        payloadHash: idemMeta.payloadHash,
        resourceId: decisionId,
        result: { id: decisionId },
        nowMs,
      })
    );
  }

  try {
    await executeGuardedBatch(scope, statements, {
      onGuardFailStatus: 409,
      onGuardFailCode: "CONFLICT",
    });
  } catch (error) {
    if (idemMeta) {
      const resolved = await resolveIdempotencyConflict<{ id: string }>(
        scope,
        error,
        {
          operation: opName,
          requestKey: idemMeta.requestKey,
          payload: canonicalPayload,
          nowMs,
          verifyReplayAccess: async () => {
            if (!REVIEW_DECISION_ROLES.includes(scope.role)) {
              throw new DalError(403, "FORBIDDEN", scope.requestId);
            }
            await getScopedContentDetail(scope, id);
          },
        }
      );
      if (resolved.resourceId) {
        const refreshed = await listScopedContentReviews(scope, id);
        const sub = refreshed.submissions.find((s) => s.id === submissionId);
        if (sub?.decision) {
          return { decision: sub.decision, replayed: true };
        }
      }
    }
    throw error;
  }

  const updated = await listScopedContentReviews(scope, id);
  const sub = updated.submissions.find((s) => s.id === submissionId);
  if (!sub?.decision) {
    throw new DalError(503, "SERVICE_UNAVAILABLE", scope.requestId);
  }
  return { decision: sub.decision, replayed: false };
}
