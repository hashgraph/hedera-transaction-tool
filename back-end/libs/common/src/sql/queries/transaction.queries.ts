import { SqlBuilderService, SqlQuery } from '@app/common';
import {
  Transaction,
  UserKey,
  TransactionCachedAccount,
  CachedAccount,
  CachedAccountKey,
  TransactionCachedNode,
  CachedNode,
  CachedNodeAdminKey,
  User,
  TransactionGroupItem,
  TransactionSigner,
  TransactionGroup,
  TransactionStatus,
  TransactionObserver,
  TransactionType,
  TransactionReviewerList,
  TransactionReviewerListMember,
} from '@entities';

type TransactionFilters = {
  statuses: TransactionStatus[];
  types?: TransactionType[];
  mirrorNetwork?: string;
};

type Roles = {
  signer?: boolean;
  creator?: boolean;
  observer?: boolean;
  reviewer?: boolean;
  onlyUnsigned?: boolean;
  onlyUnreviewed?: boolean;
};

interface WhereClauseResult {
  clause: string;
  values: any[];
  addParam: (value: any) => string;
}

// Only EXECUTED and FAILED are world-readable. EXPIRED, CANCELED, and ARCHIVED
// still require a user association check (creator / observer / signer).
const BYPASS_STATUSES = [
  TransactionStatus.EXECUTED,
  TransactionStatus.FAILED,
];

function buildFilterConditions(
  sql: SqlBuilderService,
  filters: TransactionFilters,
  addParam: (value: any) => string
): string[] {
  const conditions: string[] = [];

  conditions.push(`t.${sql.col(Transaction, 'status')} = ANY(${addParam(filters.statuses)})`);

  if (filters.types) {
    conditions.push(`t.${sql.col(Transaction, 'type')} = ANY(${addParam(filters.types)})`);
  }

  if (filters.mirrorNetwork) {
    conditions.push(`t.${sql.col(Transaction, 'mirrorNetwork')} = ${addParam(filters.mirrorNetwork)}`);
  }

  return conditions;
}

function buildEligibilityConditions(
  sql: SqlBuilderService,
  user: User,
  roles: Roles,
  addParam: (value: any) => string,
): string[] {
  const eligibilityConditions: string[] = [];
  const onlyUnsigned = roles.onlyUnsigned ?? false;
  let keyIds: number[] | null = null;
  let keyIdsParam: string | null = null;

  const getKeyIdsParam = (): string => {
    if (!keyIds) {
      keyIds = user.keys.map(key => key.id);
    }
    if (!keyIdsParam) {
      keyIdsParam = addParam(keyIds);
    }
    return keyIdsParam;
  };

  if (roles.signer) {
    const branches: string[] = [];

    // Branch 1: Cached Account Keys
    const cachedAccountBranch = `
      EXISTS (
        SELECT 1
        FROM ${sql.table(TransactionCachedAccount)} ta
        JOIN ${sql.table(CachedAccount)} ca
          ON ca.${sql.col(CachedAccount, 'id')} = ta.${sql.col(TransactionCachedAccount, 'cachedAccountId')}
        JOIN ${sql.table(CachedAccountKey)} cak
          ON cak.${sql.col(CachedAccountKey, 'cachedAccountId')} = ca.${sql.col(CachedAccount, 'id')}
        JOIN ${sql.table(UserKey)} uk
          ON uk.${sql.col(UserKey, 'publicKey')} = cak.${sql.col(CachedAccountKey, 'publicKey')}
        ${onlyUnsigned ? `
        LEFT JOIN ${sql.table(TransactionSigner)} ts
          ON ts.${sql.col(TransactionSigner, 'transactionId')} = t.${sql.col(Transaction, 'id')}
         AND ts.${sql.col(TransactionSigner, 'userKeyId')} = uk.${sql.col(UserKey, 'id')}
        ` : ''}
        WHERE ta.${sql.col(TransactionCachedAccount, 'transactionId')} = t.${sql.col(Transaction, 'id')}
          AND uk.${sql.col(UserKey, 'id')} = ANY(${getKeyIdsParam()})
          AND (ta.${sql.col(TransactionCachedAccount, 'isReceiver')} = false OR ca.${sql.col(CachedAccount, 'receiverSignatureRequired')} = true)
          ${onlyUnsigned ? `AND ts.${sql.col(TransactionSigner, 'userKeyId')} IS NULL` : ''}
      )
    `;
    branches.push(cachedAccountBranch);

    // Branch 2: Cached Node Keys
    const cachedNodeBranch = `
      EXISTS (
        SELECT 1
        FROM ${sql.table(TransactionCachedNode)} tn
        JOIN ${sql.table(CachedNode)} cn
          ON cn.${sql.col(CachedNode, 'id')} = tn.${sql.col(TransactionCachedNode, 'cachedNodeId')}
        JOIN ${sql.table(CachedNodeAdminKey)} cnak
          ON cnak.${sql.col(CachedNodeAdminKey, 'cachedNodeId')} = cn.${sql.col(CachedNode, 'id')}
        JOIN ${sql.table(UserKey)} uk
          ON uk.${sql.col(UserKey, 'publicKey')} = cnak.${sql.col(CachedNodeAdminKey, 'publicKey')}
        ${onlyUnsigned ? `
        LEFT JOIN ${sql.table(TransactionSigner)} ts
          ON ts.${sql.col(TransactionSigner, 'transactionId')} = t.${sql.col(Transaction, 'id')}
         AND ts.${sql.col(TransactionSigner, 'userKeyId')} = uk.${sql.col(UserKey, 'id')}
        ` : ''}
        WHERE tn.${sql.col(TransactionCachedNode, 'transactionId')} = t.${sql.col(Transaction, 'id')}
          AND uk.${sql.col(UserKey, 'id')} = ANY(${getKeyIdsParam()})
          ${onlyUnsigned ? `AND ts.${sql.col(TransactionSigner, 'userKeyId')} IS NULL` : ''}
      )
    `;
    branches.push(cachedNodeBranch);

    // Branch 3: Transaction Public Keys
    const publicKeysBranch = `
      EXISTS (
        SELECT 1
        FROM ${sql.table(UserKey)} uk
        ${onlyUnsigned ? `
        LEFT JOIN ${sql.table(TransactionSigner)} ts
          ON ts.${sql.col(TransactionSigner, 'transactionId')} = t.${sql.col(Transaction, 'id')}
         AND ts.${sql.col(TransactionSigner, 'userKeyId')} = uk.${sql.col(UserKey, 'id')}
        ` : ''}
        WHERE uk.${sql.col(UserKey, 'id')} = ANY(${getKeyIdsParam()})
          AND uk.${sql.col(UserKey, 'publicKey')} = ANY(t.${sql.col(Transaction, 'publicKeys')})
          ${onlyUnsigned ? `AND ts.${sql.col(TransactionSigner, 'userKeyId')} IS NULL` : ''}
      )
    `;
    branches.push(publicKeysBranch);

    eligibilityConditions.push(`(${branches.join(' OR ')})`);
  }

  if (roles.creator) {
    eligibilityConditions.push(`t.${sql.col(Transaction, 'creatorKeyId')} = ANY(${getKeyIdsParam()})`);
  }

  if (roles.observer) {
    const userParam = addParam(user.id);
    eligibilityConditions.push(`
      EXISTS (
        SELECT 1
        FROM ${sql.table(TransactionObserver)} tobs
        WHERE tobs.${sql.col(TransactionObserver, 'transactionId')} = t.${sql.col(Transaction, 'id')}
          AND tobs.${sql.col(TransactionObserver, 'userId')} = ${userParam}
      )
    `);
  }

  if (roles.reviewer) {
    const userParam = addParam(user.id);
    const onlyUnreviewed = roles.onlyUnreviewed ?? false;
    eligibilityConditions.push(`
      EXISTS (
        SELECT 1
        FROM ${sql.table(TransactionReviewerList)} trl
        JOIN ${sql.table(TransactionReviewerListMember)} trlm
          ON trlm.${sql.col(TransactionReviewerListMember, 'listId')} = trl.${sql.col(TransactionReviewerList, 'id')}
        WHERE trl.${sql.col(TransactionReviewerList, 'transactionId')} = t.${sql.col(Transaction, 'id')}
          AND trlm.${sql.col(TransactionReviewerListMember, 'userId')} = ${userParam}
          ${onlyUnreviewed ? `AND trlm.${sql.col(TransactionReviewerListMember, 'accepted')} IS NULL` : ''}
      )
    `);
  }

  return eligibilityConditions;
}

/**
 * Builds a parameterized SQL WHERE clause for filtering and authorizing transaction queries.
 *
 * The resulting clause is structured as:
 * `(filter conditions) AND ((eligibility conditions) OR (bypass status check))`
 *
 * EXPIRED, CANCELED, and ARCHIVED require a user association (creator, observer or signer).
 *
 * @param sql - The SQL builder service used to resolve table and column names.
 * @param filters - Optional filters to apply, such as status, type, and mirror network.
 * @param userContext - Optional user and roles to scope results to.
 * @returns A `WhereClauseResult` containing the SQL clause string, parameter values, and the addParam function for further use.
 */
function buildWhereClause(
  sql: SqlBuilderService,
  filters?: TransactionFilters,
  userContext?: { user: User; roles: Roles },
): WhereClauseResult {
  const conditions: string[] = [];
  const values: any[] = [];
  let paramIndex = 1;

  const addParam = (value: any): string => {
    values.push(value);
    return `$${paramIndex++}`;
  };

  if (filters) {
    conditions.push(...buildFilterConditions(sql, filters, addParam));
  }

  const eligibilityConditions: string[] = [];

  if (userContext) {
    const { user, roles } = userContext;
    eligibilityConditions.push(...buildEligibilityConditions(sql, user, roles, addParam));
  }

  const statusParam = addParam(BYPASS_STATUSES);
  eligibilityConditions.push(`t.${sql.col(Transaction, 'status')} = ANY(${statusParam})`);

  conditions.push(`(${eligibilityConditions.join(' OR ')})`);

  return { clause: conditions.join(' AND '), values, addParam };
}

export function getTransactionNodesQuery(
  sql: SqlBuilderService,
  filters: TransactionFilters,
  user?: User,
  roles?: Roles,
): SqlQuery {
  const { clause, values } = buildWhereClause(
    sql,
    filters,
    user && roles ? { user, roles } : undefined,
  );

  const text = `
      WITH eligible_transactions AS (
          SELECT
              t.${sql.col(Transaction, 'id')} AS transaction_id,
              gi.${sql.col(TransactionGroupItem, 'groupId')} AS group_id,
              t.${sql.col(Transaction, 'description')} AS tx_description,
              t.${sql.col(Transaction, 'createdAt')} AS tx_created_at,
              t.${sql.col(Transaction, 'validStart')} AS tx_valid_start,
              t.${sql.col(Transaction, 'updatedAt')} AS tx_updated_at,
              t.${sql.col(Transaction, 'executedAt')} AS tx_executed_at,
              t.${sql.col(Transaction, 'status')} AS tx_status,
              t.${sql.col(Transaction, 'statusCode')} AS tx_status_code,
              t.${sql.col(Transaction, 'transactionId')} AS sdk_transaction_id,
              t.${sql.col(Transaction, 'type')} AS transaction_type,
              t.${sql.col(Transaction, 'isManual')} AS is_manual,
              ROW_NUMBER() OVER (
                PARTITION BY gi.${sql.col(TransactionGroupItem, 'groupId')}
                ORDER BY t.${sql.col(Transaction, 'createdAt')} DESC
              ) AS rn
          FROM ${sql.table(Transaction)} t
                   LEFT JOIN ${sql.table(TransactionGroupItem)} gi
                             ON gi.${sql.col(TransactionGroupItem, 'transactionId')} = t.${sql.col(Transaction, 'id')}
          WHERE ${clause}
      ),
           group_aggregates AS (
               SELECT
                   group_id,
                   COUNT(DISTINCT tx_status) AS distinct_statuses,
                   MAX(tx_status) AS uniform_status,
                   BOOL_OR(tx_status = '${TransactionStatus.READY_FOR_REVIEW}') AS has_in_review,
                   BOOL_OR(tx_status = '${TransactionStatus.WAITING_FOR_SIGNATURES}') AS has_waiting_for_signatures,
                   BOOL_OR(tx_status = '${TransactionStatus.WAITING_FOR_EXECUTION}') AS has_waiting_for_execution,
                   COUNT(DISTINCT tx_status_code) AS distinct_status_codes,
                   MAX(tx_status_code) AS uniform_status_code,
                   MIN(tx_valid_start) AS min_valid_start,
                   MAX(tx_updated_at) AS max_updated_at,
                   MAX(tx_executed_at) AS max_executed_at
               FROM eligible_transactions
               WHERE group_id IS NOT NULL
               GROUP BY group_id
           ),
           representative_transactions AS (
               SELECT
                   transaction_id,
                   group_id,
                   tx_description,
                   tx_created_at,
                   tx_valid_start,
                   tx_updated_at,
                   tx_executed_at,
                   tx_status,
                   tx_status_code,
                   sdk_transaction_id,
                   transaction_type,
                   is_manual
               FROM eligible_transactions
               WHERE group_id IS NULL OR rn = 1
           )
      SELECT
          CASE WHEN rt.group_id IS NULL THEN rt.transaction_id END AS transaction_id,
          rt.group_id AS group_id,
          COALESCE(tg.${sql.col(TransactionGroup, 'description')}, rt.tx_description) AS description,
          COALESCE(tg.${sql.col(TransactionGroup, 'createdAt')}, rt.tx_created_at) AS created_at,
          COALESCE(ga.min_valid_start, rt.tx_valid_start) AS valid_start,
          COALESCE(ga.max_updated_at, rt.tx_updated_at) AS updated_at,
          COALESCE(ga.max_executed_at, rt.tx_executed_at) AS executed_at,
          CASE
              WHEN rt.group_id IS NULL THEN rt.tx_status
              WHEN ga.distinct_statuses = 1 THEN ga.uniform_status
              -- Review only finishes for some items of a group (a reviewer may check just a few of
              -- 100+), so one item past review is enough to treat the group as past review; the
              -- items still in review are marked on the group page.
              WHEN ga.has_waiting_for_signatures THEN '${TransactionStatus.WAITING_FOR_SIGNATURES}'
              WHEN ga.has_waiting_for_execution THEN '${TransactionStatus.WAITING_FOR_EXECUTION}'
              WHEN ga.has_in_review THEN '${TransactionStatus.READY_FOR_REVIEW}'
              ELSE NULL
              END AS status,
          CASE
              WHEN rt.group_id IS NULL THEN rt.tx_status_code
              WHEN ga.distinct_status_codes = 1 THEN ga.uniform_status_code
              ELSE NULL
              END AS status_code,
          CASE WHEN rt.group_id IS NULL THEN rt.sdk_transaction_id END AS sdk_transaction_id,
          CASE WHEN rt.group_id IS NULL THEN rt.transaction_type END AS transaction_type,
          CASE WHEN rt.group_id IS NULL THEN rt.is_manual END AS is_manual,
          (
              SELECT COUNT(*)::int
              FROM ${sql.table(TransactionGroupItem)} gi_all
              WHERE gi_all.${sql.col(TransactionGroupItem, 'groupId')} = rt.group_id
          ) AS group_item_count,
          (
              SELECT COUNT(DISTINCT transaction_id)::int
              FROM eligible_transactions et_inner
              WHERE et_inner.group_id = rt.group_id
          ) AS group_collected_count,
          CASE
              WHEN rt.group_id IS NULL THEN EXISTS (
                  SELECT 1
                  FROM ${sql.table(TransactionReviewerList)} trl
                  JOIN ${sql.table(TransactionReviewerListMember)} trlm
                    ON trlm.${sql.col(TransactionReviewerListMember, 'listId')} = trl.${sql.col(TransactionReviewerList, 'id')}
                  WHERE trl.${sql.col(TransactionReviewerList, 'transactionId')} = rt.transaction_id
                    AND trlm.${sql.col(TransactionReviewerListMember, 'accepted')} = false
              )
              ELSE EXISTS (
                  -- Scoped to every transaction in the group via TransactionGroupItem, not
                  -- eligible_transactions: that CTE can exclude group members the current
                  -- signer has already signed (onlyUnsigned), which would otherwise make a
                  -- rejection disappear once the signer acts on the rejected item itself.
                  SELECT 1
                  FROM ${sql.table(TransactionGroupItem)} gi_rejections
                  JOIN ${sql.table(TransactionReviewerList)} trl
                    ON trl.${sql.col(TransactionReviewerList, 'transactionId')} = gi_rejections.${sql.col(TransactionGroupItem, 'transactionId')}
                  JOIN ${sql.table(TransactionReviewerListMember)} trlm
                    ON trlm.${sql.col(TransactionReviewerListMember, 'listId')} = trl.${sql.col(TransactionReviewerList, 'id')}
                  WHERE gi_rejections.${sql.col(TransactionGroupItem, 'groupId')} = rt.group_id
                    AND trlm.${sql.col(TransactionReviewerListMember, 'accepted')} = false
              )
              END AS has_rejection
      FROM representative_transactions rt
               LEFT JOIN ${sql.table(TransactionGroup)} tg
                         ON tg.${sql.col(TransactionGroup, 'id')} = rt.group_id
               LEFT JOIN group_aggregates ga
                         ON ga.group_id = rt.group_id
      ORDER BY rt.tx_created_at DESC
  `;

  return { text, values };
}

export interface TransactionGroupItemsRow {
  gi_seq: number;
  tx_id: number;
  tx_name: string;
  tx_description: string;
  sdk_transaction_id: string;
  tx_transaction_hash: string;
  tx_transaction_bytes: Buffer;
  tx_unsigned_transaction_bytes: Buffer;
  tx_creator_key_id: number;
  tx_signature: Buffer;
  tx_mirror_network: string;
  tx_cutoff_at: Date | undefined;
  tx_created_at: Date;
  tx_valid_start: Date;
  tx_updated_at: Date;
  tx_executed_at: Date | undefined;
  tx_status: TransactionStatus;
  tx_status_code: number | undefined;
  tx_type: TransactionType;
  tx_is_manual: boolean;
  tx_creator_key_user_id: number;
  tx_creator_email: string;
  has_rejection: boolean;
  has_pending_review: boolean;
}

export function getTransactionGroupItemsQuery(
  sql: SqlBuilderService,
  groupId: number,
  user?: User,
): SqlQuery {
  const { clause, values, addParam } = buildWhereClause(
    sql,
    undefined,
    user
      ? { user, roles: { signer: true, creator: true, observer: true, reviewer: true } }
      : undefined,
  );

  const groupIdParam = addParam(groupId);

  // Only the current user's own review counts; without a user there is nothing pending
  const hasPendingReview = user
    ? `EXISTS (
          SELECT 1
          FROM ${sql.table(TransactionReviewerList)} prl
          JOIN ${sql.table(TransactionReviewerListMember)} prlm
            ON prlm.${sql.col(TransactionReviewerListMember, 'listId')} = prl.${sql.col(TransactionReviewerList, 'id')}
          WHERE prl.${sql.col(TransactionReviewerList, 'transactionId')} = t.${sql.col(Transaction, 'id')}
            AND prlm.${sql.col(TransactionReviewerListMember, 'userId')} = ${addParam(user.id)}
            AND prlm.${sql.col(TransactionReviewerListMember, 'actionedAt')} IS NULL
            AND t.${sql.col(Transaction, 'status')} = '${TransactionStatus.READY_FOR_REVIEW}'
      )`
    : 'false';

  const text = `
    SELECT
      gi.${sql.col(TransactionGroupItem, 'seq')} AS gi_seq,
      t.${sql.col(Transaction, 'id')} AS tx_id,
      t.${sql.col(Transaction, 'name')} AS tx_name,
      t.${sql.col(Transaction, 'description')} AS tx_description,
      t.${sql.col(Transaction, 'transactionId')} AS sdk_transaction_id,
      t.${sql.col(Transaction, 'transactionHash')} AS tx_transaction_hash,
      t.${sql.col(Transaction, 'transactionBytes')} AS tx_transaction_bytes,
      t.${sql.col(Transaction, 'unsignedTransactionBytes')} AS tx_unsigned_transaction_bytes,
      t.${sql.col(Transaction, 'creatorKeyId')} AS tx_creator_key_id,
      t.${sql.col(Transaction, 'signature')} AS tx_signature,
      t.${sql.col(Transaction, 'mirrorNetwork')} AS tx_mirror_network,
      t.${sql.col(Transaction, 'cutoffAt')} AS tx_cutoff_at,
      t.${sql.col(Transaction, 'createdAt')} AS tx_created_at,
      t.${sql.col(Transaction, 'validStart')} AS tx_valid_start,
      t.${sql.col(Transaction, 'updatedAt')} AS tx_updated_at,
      t.${sql.col(Transaction, 'executedAt')} AS tx_executed_at,
      t.${sql.col(Transaction, 'status')} AS tx_status,
      t.${sql.col(Transaction, 'statusCode')} AS tx_status_code,
      t.${sql.col(Transaction, 'type')} AS tx_type,
      t.${sql.col(Transaction, 'isManual')} AS tx_is_manual,
      ck.${sql.col(UserKey, 'userId')} AS tx_creator_key_user_id,
      c.${sql.col(User, 'email')} AS tx_creator_email,
      EXISTS (
          SELECT 1
          FROM ${sql.table(TransactionReviewerList)} trl
          JOIN ${sql.table(TransactionReviewerListMember)} trlm
            ON trlm.${sql.col(TransactionReviewerListMember, 'listId')} = trl.${sql.col(TransactionReviewerList, 'id')}
          WHERE trl.${sql.col(TransactionReviewerList, 'transactionId')} = t.${sql.col(Transaction, 'id')}
            AND trlm.${sql.col(TransactionReviewerListMember, 'accepted')} = false
      ) AS has_rejection,
      ${hasPendingReview} AS has_pending_review
    FROM ${sql.table(Transaction)} t
    INNER JOIN ${sql.table(TransactionGroupItem)} gi
      ON gi.${sql.col(TransactionGroupItem, 'transactionId')} = t.${sql.col(Transaction, 'id')}
      AND gi.${sql.col(TransactionGroupItem, 'groupId')} = ${groupIdParam}
    LEFT JOIN ${sql.table(UserKey)} ck
      ON ck.${sql.col(UserKey, 'id')} = t.${sql.col(Transaction, 'creatorKeyId')}
    LEFT JOIN ${sql.table(User)} c
      ON c.${sql.col(User, 'id')} = ck.${sql.col(UserKey, 'userId')}
    WHERE ${clause}
    ORDER BY gi.${sql.col(TransactionGroupItem, 'seq')}
  `;

  return { text, values };
}
