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
import { assertKvFlagEnabled } from "@/lib/v1/dal/flags";
import {
  buildIdempotencyStatements,
  checkIdempotencyReplay,
  resolveIdempotencyConflict,
} from "@/lib/v1/dal/idempotency";
import {
  DEFAULT_PAGE_SIZE,
  normalizePageLimit,
  resolveSortSpec,
  type SortColumnSpec,
} from "@/lib/v1/dal/query";
import {
  assertValidScope,
  type Scope,
  type WorkspaceRole,
} from "@/lib/v1/dal/scope";
import {
  assertEnumValue,
  assertExpectedVersion,
  assertHashtagsArray,
  assertNoUnknownKeys,
  assertOptionalText,
  assertRequiredText,
  assertSafeHttpUrl,
} from "@/lib/v1/dal/validation";

export const ITEM_STATUSES = [
  "available",
  "ordered",
  "received",
  "returned",
  "archived",
] as const;
export type ItemStatus = (typeof ITEM_STATUSES)[number];

const ITEM_WRITE_ROLES: readonly WorkspaceRole[] = [
  "owner",
  "manager",
  "secretary",
];

export const ITEM_LIST_SORT_ALLOWLIST: Readonly<Record<string, SortColumnSpec>> = {
  created_at: { columnSql: "i.created_at", nullable: false },
  updated_at: { columnSql: "i.updated_at", nullable: false },
  name: { columnSql: "i.name", nullable: false },
  code: { columnSql: "i.code", nullable: false },
  status: { columnSql: "i.status", nullable: false },
};

export interface ScopedItemDto {
  id: string;
  workspaceId: string;
  code: string;
  name: string;
  brand: string | null;
  productUrl: string | null;
  status: ItemStatus;
  ownerUserId?: string | null;
  hashtags: string[];
  imageFileId: string | null;
  archivedAt: number | null;
  createdAt: number;
  updatedAt: number;
  version: number;
}

export interface ContentLinkedItemDto {
  item: ScopedItemDto;
  quantity: number;
}

export interface FilteredItemsListResult {
  items: ScopedItemDto[];
  totalCount: number;
  page: number;
  pageSize: number;
  totalPages: number;
}

export interface ItemFilterParams {
  search?: string;
  status?: string;
  archived?: "active" | "archived" | "all";
  sortField?: string;
  sortDirection?: string;
  page?: number;
  limit?: number;
}

interface RawItemRow {
  id: string;
  workspace_id: string;
  code: string;
  name: string;
  brand: string | null;
  product_url: string | null;
  status: ItemStatus;
  owner_user_id?: string | null;
  hashtags_json: string;
  image_file_id: string | null;
  archived_at: number | null;
  created_at: number;
  updated_at: number;
  version: number;
}

interface RawLinkedItemRow extends RawItemRow {
  quantity: number;
}

const ITEM_STAFF_SELECT_SQL = `
  i.id, i.workspace_id, i.code, i.name, i.brand, i.product_url,
  i.status, i.owner_user_id, i.hashtags_json, i.image_file_id,
  i.archived_at, i.created_at, i.updated_at, i.version
`;

const ITEM_KOL_SELECT_SQL = `
  i.id, i.workspace_id, i.code, i.name, i.brand, i.product_url,
  i.status, i.hashtags_json, i.image_file_id,
  i.archived_at, i.created_at, i.updated_at, i.version
`;

function buildKolVisibleItemPredicateSql(): string {
  return `EXISTS (
    SELECT 1
    FROM content_items_items cii
    INNER JOIN content_items c
      ON c.workspace_id = cii.workspace_id
     AND c.id = cii.content_id
    INNER JOIN job_assignments ja
      ON ja.workspace_id = c.workspace_id
     AND ja.job_id = c.job_id
     AND ja.user_id = ?
     AND ja.state = 'active'
    WHERE cii.workspace_id = i.workspace_id
      AND cii.item_id = i.id
      AND c.archived_at IS NULL
      AND c.assigned_to = ?
  )`;
}

function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, "\\$&");
}

function parseHashtags(json: string): string[] {
  try {
    const parsed = JSON.parse(json);
    return Array.isArray(parsed)
      ? parsed.filter((v): v is string => typeof v === "string")
      : [];
  } catch {
    return [];
  }
}

export function projectItemForRole(
  row: RawItemRow,
  role: WorkspaceRole
): ScopedItemDto {
  const dto: ScopedItemDto = {
    id: row.id,
    workspaceId: row.workspace_id,
    code: row.code,
    name: row.name,
    brand: row.brand,
    productUrl: row.product_url,
    status: row.status,
    hashtags: parseHashtags(row.hashtags_json),
    imageFileId: row.image_file_id,
    archivedAt: row.archived_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    version: row.version,
  };
  // SEC05: Strip internal owner_user_id from KOL DTOs.
  if (role !== "kol") {
    dto.ownerUserId = row.owner_user_id ?? null;
  }
  return dto;
}

function assertOptionalProductUrl(raw: unknown, requestId: string): string | null {
  if (raw === undefined || raw === null || raw === "") {
    return null;
  }
  return assertSafeHttpUrl(raw, requestId);
}

async function assertReadyItemImageFile(
  scope: Scope,
  fileId: string
): Promise<void> {
  let row: { id: string } | null;
  try {
    row = await scope.bindings.db
      .prepare(
        `SELECT id FROM files
         WHERE workspace_id = ?
           AND id = ?
           AND purpose = 'item_image'
           AND state = 'ready'
         LIMIT 1`
      )
      .bind(scope.workspaceId, fileId)
      .first<{ id: string }>();
  } catch {
    throw new DalError(503, "SERVICE_UNAVAILABLE", scope.requestId);
  }
  if (!row) {
    throw new DalError(
      422,
      "INVALID_INPUT",
      scope.requestId,
      "Image file must be a ready item_image in this workspace"
    );
  }
}

async function assertActiveWorkspaceMember(
  scope: Scope,
  memberUserId: string
): Promise<void> {
  let row: { user_id: string } | null;
  try {
    row = await scope.bindings.db
      .prepare(
        `SELECT wm.user_id
         FROM workspace_members wm
         INNER JOIN users u ON u.id = wm.user_id
         WHERE wm.workspace_id = ?
           AND wm.user_id = ?
           AND wm.state = 'active'
           AND u.state = 'active'
         LIMIT 1`
      )
      .bind(scope.workspaceId, memberUserId)
      .first<{ user_id: string }>();
  } catch {
    throw new DalError(503, "SERVICE_UNAVAILABLE", scope.requestId);
  }
  if (!row) {
    throw new DalError(422, "INVALID_INPUT", scope.requestId, "Owner member is not active");
  }
}

/**
 * Lists items with server-side filtering, whitelisted sorting, and 25/page pagination.
 * KOL sees ONLY items attached to own visible assigned content (without ownerUserId).
 */
export async function listScopedItemsFiltered(
  scope: Scope,
  params?: ItemFilterParams
): Promise<FilteredItemsListResult> {
  assertValidScope(scope);
  await assertKvFlagEnabled(scope, "items");

  const pageSize = normalizePageLimit(
    params?.limit ?? DEFAULT_PAGE_SIZE,
    scope.requestId
  );
  const rawPage = params?.page ?? 1;
  if (!Number.isInteger(rawPage) || rawPage < 1 || rawPage > 10000) {
    throw new DalError(422, "INVALID_INPUT", scope.requestId, "Invalid page number");
  }

  const sort = resolveSortSpec(
    params?.sortField,
    params?.sortDirection,
    ITEM_LIST_SORT_ALLOWLIST,
    { field: "created_at", direction: "desc" },
    "i.id",
    scope.requestId
  );

  const whereParts: string[] = ["i.workspace_id = ?"];
  const bindings: unknown[] = [scope.workspaceId];

  const archivedMode = params?.archived ?? "active";
  if (archivedMode === "active") {
    whereParts.push("i.archived_at IS NULL");
  } else if (archivedMode === "archived") {
    whereParts.push("i.archived_at IS NOT NULL");
  } else if (archivedMode !== "all") {
    throw new DalError(422, "INVALID_INPUT", scope.requestId, "Invalid archived filter");
  }

  if (params?.status) {
    const status = assertEnumValue(params.status, ITEM_STATUSES, scope.requestId, "status");
    whereParts.push("i.status = ?");
    bindings.push(status);
  }

  const searchTrimmed = params?.search?.trim() ?? "";
  if (searchTrimmed.length > 0) {
    if (searchTrimmed.length > 100) {
      throw new DalError(422, "INVALID_INPUT", scope.requestId, "Search too long");
    }
    const pattern = `%${escapeLike(searchTrimmed)}%`;
    whereParts.push(
      "(i.name LIKE ? ESCAPE '\\' OR i.code LIKE ? ESCAPE '\\' OR COALESCE(i.brand, '') LIKE ? ESCAPE '\\')"
    );
    bindings.push(pattern, pattern, pattern);
  }

  if (scope.role === "kol") {
    whereParts.push(buildKolVisibleItemPredicateSql());
    bindings.push(scope.userId, scope.userId);
  }

  const whereSql = whereParts.join(" AND ");
  const selectSql =
    scope.role === "kol" ? ITEM_KOL_SELECT_SQL : ITEM_STAFF_SELECT_SQL;

  let totalCount: number;
  try {
    const row = await scope.bindings.db
      .prepare(`SELECT COUNT(*) AS cnt FROM items i WHERE ${whereSql}`)
      .bind(...bindings)
      .first<{ cnt: number }>();
    totalCount = Number(row?.cnt ?? 0);
  } catch {
    throw new DalError(503, "SERVICE_UNAVAILABLE", scope.requestId);
  }

  const totalPages = Math.max(1, Math.ceil(totalCount / pageSize));
  const clampedPage = Math.min(rawPage, totalPages);
  const offset = (clampedPage - 1) * pageSize;

  let rows: RawItemRow[];
  try {
    const res = await scope.bindings.db
      .prepare(
        `SELECT ${selectSql}
         FROM items i
         WHERE ${whereSql}
         ORDER BY ${sort.orderBySql}
         LIMIT ? OFFSET ?`
      )
      .bind(...bindings, pageSize, offset)
      .all<RawItemRow>();
    rows = res.results ?? [];
  } catch {
    throw new DalError(503, "SERVICE_UNAVAILABLE", scope.requestId);
  }

  return {
    items: rows.map((r) => projectItemForRole(r, scope.role)),
    totalCount,
    page: clampedPage,
    pageSize,
    totalPages,
  };
}

export async function getScopedItemDetail(
  scope: Scope,
  itemId: string
): Promise<ScopedItemDto> {
  assertValidScope(scope);
  await assertKvFlagEnabled(scope, "items");

  const id = itemId.trim();
  if (!id) {
    throw new DalError(404, "NOT_FOUND", scope.requestId);
  }

  const selectSql =
    scope.role === "kol" ? ITEM_KOL_SELECT_SQL : ITEM_STAFF_SELECT_SQL;
  const whereParts = ["i.workspace_id = ?", "i.id = ?"];
  const bindings: unknown[] = [scope.workspaceId, id];
  if (scope.role === "kol") {
    whereParts.push(buildKolVisibleItemPredicateSql());
    bindings.push(scope.userId, scope.userId);
  }

  let row: RawItemRow | null;
  try {
    row = await scope.bindings.db
      .prepare(
        `SELECT ${selectSql}
         FROM items i
         WHERE ${whereParts.join(" AND ")}
         LIMIT 1`
      )
      .bind(...bindings)
      .first<RawItemRow>();
  } catch {
    throw new DalError(503, "SERVICE_UNAVAILABLE", scope.requestId);
  }

  if (!row) {
    throw new DalError(404, "NOT_FOUND", scope.requestId);
  }
  return projectItemForRole(row, scope.role);
}

const CREATE_ITEM_ALLOWED_KEYS = new Set([
  "name",
  "brand",
  "productUrl",
  "status",
  "ownerUserId",
  "hashtags",
  "imageFileId",
  "idempotencyKey",
]);

/**
 * Atomically allocates IT0001+ via number_counters (kind='item', year=0, >=4 digits)
 * and inserts the item inside a single guarded D1 batch (§4.3).
 */
export async function createScopedItem(
  scope: Scope,
  rawBody: unknown,
  meta?: { idempotencyKey?: string | null; nowMs?: number }
): Promise<{ item: ScopedItemDto; replayed: boolean }> {
  assertValidScope(scope);
  await assertKvFlagEnabled(scope, "items");

  if (!ITEM_WRITE_ROLES.includes(scope.role)) {
    throw new DalError(403, "FORBIDDEN", scope.requestId);
  }
  if (!rawBody || typeof rawBody !== "object" || Array.isArray(rawBody)) {
    throw new DalError(422, "INVALID_INPUT", scope.requestId);
  }

  assertNoForbiddenFields(rawBody, scope.requestId, [
    "id",
    "code",
    "version",
    "archived_at",
    "archivedAt",
  ]);
  const body = rawBody as Record<string, unknown>;
  assertNoUnknownKeys(body, CREATE_ITEM_ALLOWED_KEYS, scope.requestId);

  const name = assertRequiredText(body.name, 200, scope.requestId, "name");
  const brand = assertOptionalText(body.brand, 120, scope.requestId, "brand");
  const productUrl = assertOptionalProductUrl(body.productUrl, scope.requestId);
  const status: ItemStatus =
    body.status === undefined
      ? "available"
      : assertEnumValue(body.status, ITEM_STATUSES, scope.requestId, "status");
  const ownerUserId = assertOptionalText(
    body.ownerUserId,
    64,
    scope.requestId,
    "ownerUserId"
  );
  const hashtags = assertHashtagsArray(body.hashtags, scope.requestId);
  const imageFileId = assertOptionalText(
    body.imageFileId,
    64,
    scope.requestId,
    "imageFileId"
  );

  const nowMs = meta?.nowMs ?? Date.now();
  const idempotencyKey =
    meta?.idempotencyKey?.trim() ||
    (typeof body.idempotencyKey === "string" ? body.idempotencyKey.trim() : "") ||
    null;

  const canonicalPayload = {
    name,
    brand,
    productUrl,
    status,
    ownerUserId,
    hashtags,
    imageFileId,
  };

  let idemMeta: { requestKey: string; payloadHash: string } | null = null;
  if (idempotencyKey) {
    const replay = await checkIdempotencyReplay<{ id: string }>(scope, {
      operation: "item.create.v1",
      requestKey: idempotencyKey,
      payload: canonicalPayload,
      nowMs,
      verifyReplayAccess: async (resourceId) => {
        if (!ITEM_WRITE_ROLES.includes(scope.role)) {
          throw new DalError(403, "FORBIDDEN", scope.requestId);
        }
        await getScopedItemDetail(scope, resourceId);
      },
    });
    if (replay.replayed && replay.resourceId) {
      const item = await getScopedItemDetail(scope, replay.resourceId);
      return { item, replayed: true };
    }
    if (!replay.replayed) {
      idemMeta = { requestKey: replay.requestKey, payloadHash: replay.payloadHash };
    }
  }

  if (ownerUserId) {
    await assertActiveWorkspaceMember(scope, ownerUserId);
  }
  if (imageFileId) {
    await assertReadyItemImageFile(scope, imageFileId);
  }

  const itemId = randomUUID();
  const db = scope.bindings.db;

  const extraSqlParts: string[] = [];
  const extraBinds: unknown[] = [];
  if (ownerUserId) {
    extraSqlParts.push(
      `EXISTS (SELECT 1 FROM workspace_members owm INNER JOIN users ou ON ou.id = owm.user_id WHERE owm.workspace_id = ? AND owm.user_id = ? AND owm.state = 'active' AND ou.state = 'active')`
    );
    extraBinds.push(scope.workspaceId, ownerUserId);
  }
  if (imageFileId) {
    extraSqlParts.push(
      `EXISTS (SELECT 1 FROM files f WHERE f.workspace_id = ? AND f.id = ? AND f.purpose = 'item_image' AND f.state = 'ready')`
    );
    extraBinds.push(scope.workspaceId, imageFileId);
  }
  const extraWhere =
    extraSqlParts.length > 0 ? ` AND ${extraSqlParts.join(" AND ")}` : "";

  const statements: D1PreparedStatement[] = [
    db
      .prepare(
        `INSERT INTO number_counters (workspace_id, kind, year, next_value)
         VALUES (?, 'item', 0, 2)
         ON CONFLICT(workspace_id, kind, year) DO UPDATE SET
           next_value = number_counters.next_value + 1`
      )
      .bind(scope.workspaceId),
    db
      .prepare(
        `INSERT INTO items (
           id, workspace_id, code, name, brand, product_url,
           status, owner_user_id, hashtags_json, image_file_id,
           created_by, created_at, updated_at, version
         )
         SELECT
           ?, ?, 'IT' || printf('%04d', nc.next_value - 1), ?, ?, ?,
           ?, ?, ?, ?,
           ?, ?, ?, 1
         FROM number_counters nc
         WHERE nc.workspace_id = ?
           AND nc.kind = 'item'
           AND nc.year = 0
           AND ${ACTIVE_WORKSPACE_EXISTS_SQL}
           AND ${buildActiveMemberWithRolesSql(ITEM_WRITE_ROLES)}${extraWhere}`
      )
      .bind(
        itemId,
        scope.workspaceId,
        name,
        brand,
        productUrl,
        status,
        ownerUserId,
        JSON.stringify(hashtags),
        imageFileId,
        scope.userId,
        nowMs,
        nowMs,
        scope.workspaceId,
        scope.workspaceId,
        scope.workspaceId,
        scope.userId,
        ...extraBinds
      ),
    buildBatchGuardStatement(db, {
      workspaceId: scope.workspaceId,
      requestId: scope.requestId,
      expectedChanges: 1,
      nowMs,
    }),
    buildAuditEventStatement(scope, {
      action: "item.create",
      entityType: "item",
      entityId: itemId,
      diff: { name, status },
      occurredAt: nowMs,
    }),
  ];

  if (idemMeta) {
    statements.push(
      ...buildIdempotencyStatements(scope, {
        operation: "item.create.v1",
        requestKey: idemMeta.requestKey,
        payloadHash: idemMeta.payloadHash,
        resourceId: itemId,
        result: { id: itemId },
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
          operation: "item.create.v1",
          requestKey: idemMeta.requestKey,
          payload: canonicalPayload,
          nowMs,
          verifyReplayAccess: async (resourceId) => {
            if (!ITEM_WRITE_ROLES.includes(scope.role)) {
              throw new DalError(403, "FORBIDDEN", scope.requestId);
            }
            await getScopedItemDetail(scope, resourceId);
          },
        }
      );
      if (resolved.resourceId) {
        const item = await getScopedItemDetail(scope, resolved.resourceId);
        return { item, replayed: true };
      }
    }
    throw error;
  }

  const item = await getScopedItemDetail(scope, itemId);
  return { item, replayed: false };
}

const UPDATE_ITEM_ALLOWED_KEYS = new Set([
  ...CREATE_ITEM_ALLOWED_KEYS,
  "expectedVersion",
]);

export async function updateScopedItem(
  scope: Scope,
  itemId: string,
  rawBody: unknown,
  meta?: { expectedVersion?: number; nowMs?: number }
): Promise<{ item: ScopedItemDto }> {
  assertValidScope(scope);
  await assertKvFlagEnabled(scope, "items");

  if (!ITEM_WRITE_ROLES.includes(scope.role)) {
    throw new DalError(403, "FORBIDDEN", scope.requestId);
  }
  const id = itemId.trim();
  if (!id) {
    throw new DalError(404, "NOT_FOUND", scope.requestId);
  }
  if (!rawBody || typeof rawBody !== "object" || Array.isArray(rawBody)) {
    throw new DalError(422, "INVALID_INPUT", scope.requestId);
  }

  assertNoForbiddenFields(rawBody, scope.requestId, [
    "id",
    "code",
    "version",
    "archived_at",
    "archivedAt",
  ]);
  const body = rawBody as Record<string, unknown>;
  assertNoUnknownKeys(body, UPDATE_ITEM_ALLOWED_KEYS, scope.requestId);

  const expectedVersion = assertExpectedVersion(
    meta?.expectedVersion ?? body.expectedVersion,
    scope.requestId
  );
  const nowMs = meta?.nowMs ?? Date.now();

  const current = await getScopedItemDetail(scope, id);
  if (current.archivedAt !== null) {
    throw new DalError(404, "NOT_FOUND", scope.requestId);
  }

  const nextName =
    body.name !== undefined
      ? assertRequiredText(body.name, 200, scope.requestId, "name")
      : current.name;
  const nextBrand =
    body.brand !== undefined
      ? assertOptionalText(body.brand, 120, scope.requestId, "brand")
      : current.brand;
  const nextProductUrl =
    body.productUrl !== undefined
      ? assertOptionalProductUrl(body.productUrl, scope.requestId)
      : current.productUrl;
  const nextStatus: ItemStatus =
    body.status !== undefined
      ? assertEnumValue(body.status, ITEM_STATUSES, scope.requestId, "status")
      : current.status;
  const nextOwnerUserId =
    body.ownerUserId !== undefined
      ? assertOptionalText(body.ownerUserId, 64, scope.requestId, "ownerUserId")
      : (current.ownerUserId ?? null);
  const nextHashtags =
    body.hashtags !== undefined
      ? assertHashtagsArray(body.hashtags, scope.requestId)
      : current.hashtags;
  const nextImageFileId =
    body.imageFileId !== undefined
      ? assertOptionalText(body.imageFileId, 64, scope.requestId, "imageFileId")
      : current.imageFileId;

  if (nextOwnerUserId && nextOwnerUserId !== current.ownerUserId) {
    await assertActiveWorkspaceMember(scope, nextOwnerUserId);
  }
  if (nextImageFileId && nextImageFileId !== current.imageFileId) {
    await assertReadyItemImageFile(scope, nextImageFileId);
  }

  const extraSqlParts: string[] = [];
  const extraBinds: unknown[] = [];
  if (nextOwnerUserId) {
    extraSqlParts.push(
      `EXISTS (SELECT 1 FROM workspace_members owm INNER JOIN users ou ON ou.id = owm.user_id WHERE owm.workspace_id = ? AND owm.user_id = ? AND owm.state = 'active' AND ou.state = 'active')`
    );
    extraBinds.push(scope.workspaceId, nextOwnerUserId);
  }
  if (nextImageFileId) {
    extraSqlParts.push(
      `EXISTS (SELECT 1 FROM files f WHERE f.workspace_id = ? AND f.id = ? AND f.purpose = 'item_image' AND f.state = 'ready')`
    );
    extraBinds.push(scope.workspaceId, nextImageFileId);
  }
  const extraWhere =
    extraSqlParts.length > 0 ? ` AND ${extraSqlParts.join(" AND ")}` : "";

  const db = scope.bindings.db;
  await executeGuardedBatch(
    scope,
    [
      db
        .prepare(
          `UPDATE items
           SET name = ?, brand = ?, product_url = ?, status = ?,
               owner_user_id = ?, hashtags_json = ?, image_file_id = ?,
               updated_at = ?, version = version + 1
           WHERE workspace_id = ?
             AND id = ?
             AND version = ?
             AND archived_at IS NULL
             AND ${ACTIVE_WORKSPACE_EXISTS_SQL}
             AND ${buildActiveMemberWithRolesSql(ITEM_WRITE_ROLES)}${extraWhere}`
        )
        .bind(
          nextName,
          nextBrand,
          nextProductUrl,
          nextStatus,
          nextOwnerUserId,
          JSON.stringify(nextHashtags),
          nextImageFileId,
          nowMs,
          scope.workspaceId,
          id,
          expectedVersion,
          scope.workspaceId,
          scope.workspaceId,
          scope.userId,
          ...extraBinds
        ),
      buildBatchGuardStatement(db, {
        workspaceId: scope.workspaceId,
        requestId: scope.requestId,
        expectedChanges: 1,
        nowMs,
      }),
      buildAuditEventStatement(scope, {
        action: "item.update",
        entityType: "item",
        entityId: id,
        diff: { name: nextName, status: nextStatus, version: expectedVersion + 1 },
        occurredAt: nowMs,
      }),
    ],
    {
      onGuardFailStatus: 409,
      onGuardFailCode: "VERSION_CONFLICT",
    }
  );

  const item = await getScopedItemDetail(scope, id);
  return { item };
}

export async function archiveScopedItem(
  scope: Scope,
  itemId: string,
  meta: { expectedVersion: number; nowMs?: number }
): Promise<{ id: string; archivedAt: number; version: number }> {
  assertValidScope(scope);
  await assertKvFlagEnabled(scope, "items");

  if (!ITEM_WRITE_ROLES.includes(scope.role)) {
    throw new DalError(403, "FORBIDDEN", scope.requestId);
  }
  const id = itemId.trim();
  if (!id) {
    throw new DalError(404, "NOT_FOUND", scope.requestId);
  }
  const expectedVersion = assertExpectedVersion(meta.expectedVersion, scope.requestId);
  const nowMs = meta.nowMs ?? Date.now();

  const current = await getScopedItemDetail(scope, id);
  if (current.archivedAt !== null) {
    throw new DalError(404, "NOT_FOUND", scope.requestId);
  }

  const db = scope.bindings.db;
  await executeGuardedBatch(
    scope,
    [
      db
        .prepare(
          `UPDATE items
           SET archived_at = ?, status = 'archived', updated_at = ?, version = version + 1
           WHERE workspace_id = ?
             AND id = ?
             AND version = ?
             AND archived_at IS NULL
             AND ${ACTIVE_WORKSPACE_EXISTS_SQL}
             AND ${buildActiveMemberWithRolesSql(ITEM_WRITE_ROLES)}`
        )
        .bind(
          nowMs,
          nowMs,
          scope.workspaceId,
          id,
          expectedVersion,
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
      buildAuditEventStatement(scope, {
        action: "item.archive",
        entityType: "item",
        entityId: id,
        diff: { archivedAt: nowMs, version: expectedVersion + 1 },
        occurredAt: nowMs,
      }),
    ],
    {
      onGuardFailStatus: 409,
      onGuardFailCode: "VERSION_CONFLICT",
    }
  );

  return { id, archivedAt: nowMs, version: expectedVersion + 1 };
}

/**
 * Lists items attached to a visible content item (re-verifies content access & KOL visibility).
 */
export async function listContentLinkedItems(
  scope: Scope,
  contentId: string
): Promise<ContentLinkedItemDto[]> {
  assertValidScope(scope);
  await assertKvFlagEnabled(scope, "items");

  const detail = await getScopedContentDetail(scope, contentId);
  const selectSql =
    scope.role === "kol" ? ITEM_KOL_SELECT_SQL : ITEM_STAFF_SELECT_SQL;

  try {
    const res = await scope.bindings.db
      .prepare(
        `SELECT ${selectSql}, cii.quantity
         FROM content_items_items cii
         INNER JOIN items i
           ON i.workspace_id = cii.workspace_id
          AND i.id = cii.item_id
         WHERE cii.workspace_id = ?
           AND cii.content_id = ?
           AND i.archived_at IS NULL
         ORDER BY i.code ASC, i.id ASC
         LIMIT 100`
      )
      .bind(scope.workspaceId, detail.item.id)
      .all<RawLinkedItemRow>();
    return (res.results ?? []).map((row) => ({
      item: projectItemForRole(row, scope.role),
      quantity: Number(row.quantity),
    }));
  } catch {
    throw new DalError(503, "SERVICE_UNAVAILABLE", scope.requestId);
  }
}

/**
 * Attaches or updates quantity of an item on a content_item (`content_items_items`).
 * Rejects cross-tenant (404 SEC04), archived parent/item (404/422 SEC28), and quantity <= 0 (422).
 */
export async function attachItemToContent(
  scope: Scope,
  contentId: string,
  rawBody: unknown,
  meta?: { nowMs?: number }
): Promise<{ items: ContentLinkedItemDto[] }> {
  assertValidScope(scope);
  await assertKvFlagEnabled(scope, "items");

  if (!ITEM_WRITE_ROLES.includes(scope.role)) {
    throw new DalError(403, "FORBIDDEN", scope.requestId);
  }
  const cid = contentId.trim();
  if (!cid) {
    throw new DalError(404, "NOT_FOUND", scope.requestId);
  }
  if (!rawBody || typeof rawBody !== "object" || Array.isArray(rawBody)) {
    throw new DalError(422, "INVALID_INPUT", scope.requestId);
  }

  assertNoForbiddenFields(rawBody, scope.requestId);
  const body = rawBody as Record<string, unknown>;
  assertNoUnknownKeys(body, new Set(["itemId", "quantity"]), scope.requestId);

  const itemId = assertRequiredText(body.itemId, 64, scope.requestId, "itemId");
  const quantity = body.quantity === undefined ? 1 : body.quantity;
  if (
    typeof quantity !== "number" ||
    !Number.isInteger(quantity) ||
    quantity < 1 ||
    quantity > 10000
  ) {
    throw new DalError(422, "INVALID_INPUT", scope.requestId, "quantity must be 1..10000");
  }

  const nowMs = meta?.nowMs ?? Date.now();
  const contentDetail = await getScopedContentDetail(scope, cid);
  if (contentDetail.item.archivedAt !== null) {
    throw new DalError(404, "NOT_FOUND", scope.requestId);
  }
  const itemDetail = await getScopedItemDetail(scope, itemId);
  if (itemDetail.archivedAt !== null) {
    throw new DalError(404, "NOT_FOUND", scope.requestId);
  }

  const db = scope.bindings.db;
  await executeGuardedBatch(
    scope,
    [
      db
        .prepare(
          `INSERT INTO content_items_items (workspace_id, content_id, item_id, quantity)
           SELECT ?, ?, ?, ?
           WHERE EXISTS (
             SELECT 1 FROM content_items c
             WHERE c.workspace_id = ? AND c.id = ? AND c.archived_at IS NULL
           )
             AND EXISTS (
               SELECT 1 FROM items i
               WHERE i.workspace_id = ? AND i.id = ? AND i.archived_at IS NULL
             )
             AND ${ACTIVE_WORKSPACE_EXISTS_SQL}
             AND ${buildActiveMemberWithRolesSql(ITEM_WRITE_ROLES)}
           ON CONFLICT(workspace_id, content_id, item_id)
           DO UPDATE SET quantity = excluded.quantity`
        )
        .bind(
          scope.workspaceId,
          cid,
          itemId,
          quantity,
          scope.workspaceId,
          cid,
          scope.workspaceId,
          itemId,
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
      buildAuditEventStatement(scope, {
        action: "content_item.attach_item",
        entityType: "content_item",
        entityId: cid,
        diff: { itemId, quantity },
        occurredAt: nowMs,
      }),
    ],
    {
      onGuardFailStatus: 409,
      onGuardFailCode: "CONFLICT",
    }
  );

  const items = await listContentLinkedItems(scope, cid);
  return { items };
}

export async function detachItemFromContent(
  scope: Scope,
  contentId: string,
  itemId: string,
  meta?: { nowMs?: number }
): Promise<{ items: ContentLinkedItemDto[] }> {
  assertValidScope(scope);
  await assertKvFlagEnabled(scope, "items");

  if (!ITEM_WRITE_ROLES.includes(scope.role)) {
    throw new DalError(403, "FORBIDDEN", scope.requestId);
  }
  const cid = contentId.trim();
  const iid = itemId.trim();
  if (!cid || !iid) {
    throw new DalError(404, "NOT_FOUND", scope.requestId);
  }
  const nowMs = meta?.nowMs ?? Date.now();
  await getScopedContentDetail(scope, cid);

  const db = scope.bindings.db;
  await executeGuardedBatch(
    scope,
    [
      db
        .prepare(
          `DELETE FROM content_items_items
           WHERE workspace_id = ?
             AND content_id = ?
             AND item_id = ?
             AND ${ACTIVE_WORKSPACE_EXISTS_SQL}
             AND ${buildActiveMemberWithRolesSql(ITEM_WRITE_ROLES)}`
        )
        .bind(
          scope.workspaceId,
          cid,
          iid,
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
      buildAuditEventStatement(scope, {
        action: "content_item.detach_item",
        entityType: "content_item",
        entityId: cid,
        diff: { itemId: iid },
        occurredAt: nowMs,
      }),
    ],
    {
      onGuardFailStatus: 404,
      onGuardFailCode: "NOT_FOUND",
    }
  );

  const items = await listContentLinkedItems(scope, cid);
  return { items };
}
