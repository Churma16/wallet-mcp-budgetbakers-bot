import { WALLET_MCP_TOOL_NAMES } from '../constants.js';
import type {
  WalletRecordAggregationQueryPayload,
  ClearableRecordField,
} from '../types.js';

/**
 * Minimal tool caller interface required by the typed MCP wrappers.
 */
export interface WalletToolCaller {
  callMcpTool<TToolOutput = unknown>(
    toolName: string,
    toolArguments?: Record<string, unknown>
  ): Promise<TToolOutput>;
}

// ---------------------------------------------------------------------------
// 1. get_client_profile types
// ---------------------------------------------------------------------------

export interface RawWalletClientProfileResponse {
  readonly grantedScopes?: readonly string[];
  readonly syncState?: string;
  readonly syncError?: string;
  readonly sync?: {
    readonly state?: string;
    readonly error?: string;
  };
  readonly baseCurrency?: string;
  readonly currency?: string;
  readonly profile?: {
    readonly baseCurrency?: string;
    readonly currency?: string;
  };
  readonly usedCurrencies?: readonly string[];
  readonly currencies?: readonly string[];
  readonly system?: string;
  readonly platform?: string;
  readonly toolCount?: number;
  readonly mcpTools?: readonly string[];
  readonly budgetSettings?: {
    readonly defaultPeriod?: string;
    readonly rolloverEnabled?: boolean;
    readonly alertThresholdRatio?: number;
  };
  readonly agentHints?: readonly unknown[];
  readonly rateLimit?: unknown;
  readonly _meta?: unknown;
  readonly [key: string]: unknown;
}

// ---------------------------------------------------------------------------
// 2. get_accounts types
// ---------------------------------------------------------------------------

export interface RawAccountBalanceObject {
  readonly currentBalance?: number;
  readonly rawCurrentBalance?: number;
  readonly amount?: number;
  readonly value?: number;
  readonly current?: number;
  readonly currencyCode?: string;
  readonly currency?: string;
}

export interface RawAccountItem {
  readonly id?: string;
  readonly accountId?: string;
  readonly name?: string;
  readonly accountName?: string;
  readonly currency?: string;
  readonly currencyCode?: string;
  readonly balance?: number | RawAccountBalanceObject;
  readonly accountType?: string;
  readonly type?: string;
  readonly bankAccountNumber?: string;
  readonly accountNumber?: string;
  readonly number?: string;
  readonly isBankSynced?: boolean;
  readonly bankSync?: boolean;
  readonly syncState?: string;
  readonly bankId?: string;
  readonly connectedBank?: string;
}

export interface RawAccountsEnvelope {
  readonly accounts?: readonly RawAccountItem[];
  readonly items?: readonly RawAccountItem[];
}

export type RawAccountsResponse = readonly RawAccountItem[] | RawAccountsEnvelope;

// ---------------------------------------------------------------------------
// 3. get_categories types
// ---------------------------------------------------------------------------

export interface RawCategoryGroupObject {
  readonly id?: string;
  readonly name?: string;
}

export interface RawCategoryItem {
  readonly id?: string;
  readonly categoryId?: string;
  readonly name?: string;
  readonly categoryName?: string;
  readonly icon?: string;
  readonly color?: string;
  readonly parentId?: string;
  readonly parentCategoryId?: string;
  readonly parentName?: string;
  readonly parentCategoryName?: string;
  readonly categoryGroup?: string;
  readonly group?: string | RawCategoryGroupObject;
  readonly systemId?: string;
  readonly cardinality?: string;
  readonly customCategory?: boolean;
  readonly archived?: boolean;
  readonly enabled?: boolean;
  readonly isAssignable?: boolean;
  readonly assignable?: boolean;
  readonly isTransfer?: boolean;
  readonly transfer?: boolean;
}

export interface RawCategoriesEnvelope {
  readonly categories?: readonly RawCategoryItem[];
  readonly items?: readonly RawCategoryItem[];
}

export type RawCategoriesResponse = readonly RawCategoryItem[] | RawCategoriesEnvelope;

// ---------------------------------------------------------------------------
// 4. get_labels types
// ---------------------------------------------------------------------------

export interface RawLabelItem {
  readonly id?: string;
  readonly labelId?: string;
  readonly name?: string;
  readonly labelName?: string;
  readonly title?: string;
  readonly color?: string;
  readonly icon?: string;
}

export interface RawLabelsEnvelope {
  readonly labels?: readonly RawLabelItem[];
  readonly items?: readonly RawLabelItem[];
}

export type RawLabelsResponse = readonly RawLabelItem[] | RawLabelsEnvelope;

// ---------------------------------------------------------------------------
// 5. create_label types
// ---------------------------------------------------------------------------

export interface CreateLabelToolArgs {
  readonly name: string;
}

export type RawCreateLabelResponse =
  | RawLabelItem
  | {
      readonly label?: RawLabelItem;
    };

// ---------------------------------------------------------------------------
// 6. get_budgets types
// ---------------------------------------------------------------------------

export interface RawBudgetSpendingCurrent {
  readonly spent?: number | string;
  readonly totalExpenses?: number | string;
  readonly effectiveLimit?: number | string;
  readonly remaining?: number | string;
  readonly overspent?: number | string;
  readonly period?: string;
  readonly periodStart?: string;
  readonly periodEnd?: string;
}

export interface RawBudgetItem {
  readonly id?: string;
  readonly budgetId?: string;
  readonly name?: string;
  readonly budgetName?: string;
  readonly spending?: {
    readonly current?: RawBudgetSpendingCurrent;
  };
  readonly spent?: number | string;
  readonly currentSpent?: number | string;
  readonly limit?: number | string;
  readonly amount?: number | string;
  readonly currencyCode?: string;
  readonly currency?: string;
  readonly closed?: boolean;
  readonly isClosed?: boolean;
  readonly period?: string;
  readonly recurrence?: string;
  readonly frequency?: string;
  readonly periodType?: string;
  readonly type?: string;
  readonly startDate?: string;
  readonly endDate?: string;
}

export interface RawBudgetsEnvelope {
  readonly budgets?: readonly RawBudgetItem[];
  readonly items?: readonly RawBudgetItem[];
}

export type RawBudgetsResponse = readonly RawBudgetItem[] | RawBudgetsEnvelope;

// ---------------------------------------------------------------------------
// 7. get_records types
// ---------------------------------------------------------------------------

export interface RawRecordTransfer {
  readonly type?: string;
  readonly pairingMode?: string;
  readonly transferId?: string;
  readonly recordId?: string;
  readonly mirrorRecord?: unknown;
}

export interface RawRecordConvertedAmount {
  readonly value?: number;
  readonly ratio?: number;
  readonly currencyCode?: string;
  readonly conversionPair?: string;
  readonly error?: string;
}

export interface RawRecordItem {
  readonly id?: string;
  readonly recordId?: string;
  readonly accountId?: string;
  readonly accountName?: string;
  readonly amount?: number | { readonly value?: number; readonly currencyCode?: string };
  readonly currency?: string;
  readonly currencyCode?: string;
  readonly recordDate?: string;
  readonly recordType?: string;
  readonly type?: string;
  readonly category?: {
    readonly id?: string;
    readonly categoryId?: string;
    readonly name?: string;
    readonly categoryName?: string;
    readonly color?: string;
    readonly group?: string;
  };
  readonly categoryId?: string;
  readonly categoryName?: string;
  readonly labels?: readonly {
    readonly id?: string;
    readonly labelId?: string;
    readonly name?: string;
    readonly title?: string;
    readonly color?: string;
    readonly icon?: string;
  }[];
  readonly labelIds?: readonly string[];
  readonly transfer?: RawRecordTransfer;
  readonly note?: string;
  readonly counterParty?: string;
  readonly payee?: string;
  readonly paymentType?: string;
  readonly recordState?: string;
  readonly source?: string;
  readonly createdAt?: string;
  readonly updatedAt?: string;
  readonly convertedAmount?: RawRecordConvertedAmount;
}

export interface RawRecordsEnvelope {
  readonly records?: readonly RawRecordItem[];
  readonly items?: readonly RawRecordItem[];
  readonly total?: number;
  readonly hasMore?: boolean;
  readonly nextOffset?: number | null;
}

export type RawRecordsResponse = readonly RawRecordItem[] | RawRecordsEnvelope;

export interface GetRecordsToolArgs {
  readonly limit?: number;
  readonly offset?: number;
  readonly sortBy?: readonly string[];
  readonly accountId?: string;
  readonly categoryId?: readonly string[] | 'unknown';
  readonly categoryGroup?: string;
  readonly recordType?: string;
  readonly recordDate?: readonly [string, string] | readonly string[];
  readonly counterParty?: string;
  readonly note?: string;
  readonly query?: string;
  readonly convertTo?: string;
}

// ---------------------------------------------------------------------------
// 8. create_records types
// ---------------------------------------------------------------------------

export interface SanitizedRecordTransferPayload {
  readonly pairingMode: string;
  readonly accountId?: string;
  readonly recordId?: string;
  readonly counterAmount?: {
    readonly value: number;
    readonly currencyCode: string;
  } | number;
}

export interface SanitizedRecordPayloadItem {
  readonly accountId: string;
  readonly amount: number;
  readonly recordDate: string;
  readonly categoryId?: string;
  readonly note?: string;
  readonly counterParty?: string;
  readonly labelIds?: readonly string[];
  readonly transfer?: SanitizedRecordTransferPayload;
}

export interface CreateRecordsToolArgs {
  readonly records: readonly SanitizedRecordPayloadItem[];
}

export type RawCreateRecordsResponse = unknown;

// ---------------------------------------------------------------------------
// 9. patch_records types
// ---------------------------------------------------------------------------

export interface SanitizedPatchRecordItem {
  readonly id: string;
  readonly accountId?: string;
  readonly amount?: number;
  readonly categoryId?: string;
  readonly labelIds?: readonly string[];
  readonly note?: string;
  readonly counterParty?: string;
  readonly recordDate?: string;
  readonly $clear?: readonly ClearableRecordField[];
  readonly transfer?: SanitizedRecordTransferPayload;
}

export interface PatchRecordsToolArgs {
  readonly records: readonly SanitizedPatchRecordItem[];
  readonly returnData?: boolean;
}

export type RawPatchRecordsResponse = unknown;

// ---------------------------------------------------------------------------
// 9. get_records_aggregation types
// ---------------------------------------------------------------------------

export interface RawRecordAggregationResultItem {
  readonly count?: number;
  readonly currency?: string;
  readonly recordType?: 'expense' | 'income' | string;
  readonly 'amount:sum'?: number;
  readonly 'amount:absSum'?: number;
  readonly 'category:id'?: string;
  readonly 'category:name'?: string;
  readonly 'category:parentId'?: string | null;
  readonly 'category:customCategory'?: boolean;
  readonly accountId?: string;
  readonly [key: string]: unknown;
}

export interface RawRecordAggregationResponse {
  readonly results?: readonly RawRecordAggregationResultItem[];
  readonly limit?: number;
  readonly offset?: number;
  readonly isTransfer?: boolean | null;
  readonly baseCurrency?: string;
  readonly agentHints?: readonly unknown[];
  readonly _meta?: unknown;
  readonly [key: string]: unknown;
}

// ---------------------------------------------------------------------------
// 11. delete_documents types
// ---------------------------------------------------------------------------

export type DeleteDocumentsEntityType =
  | 'records'
  | 'accounts'
  | 'budgets'
  | 'categories'
  | 'labels'
  | 'standing-orders'
  | 'record-rules'
  | string;

export interface DeleteDocumentsToolArgs {
  readonly documentType?: DeleteDocumentsEntityType;
  readonly type?: DeleteDocumentsEntityType;
  readonly ids: readonly string[];
}

export type RawDeleteDocumentsResponse = unknown;

// ---------------------------------------------------------------------------
// 12. get_references types
// ---------------------------------------------------------------------------

/** Entity types supported by the upstream get_references tool. */
export type GetReferencesEntityType =
  | 'records'
  | 'categories'
  | 'accounts'
  | 'labels';

export interface GetReferencesToolArgs {
  readonly type: GetReferencesEntityType;
  readonly ids: readonly string[];
}

/** One referencing entity kind, e.g. records referencing a category. */
export interface RawReferenceResult {
  readonly field?: string;
  readonly ids?: readonly string[];
  readonly total?: number;
  readonly limit?: number;
  readonly hasMore?: boolean;
}

/**
 * References pointing at one requested entity, or a per-ID error entry
 * ('not found' / 'type_mismatch') when the ID could not be resolved.
 * Which reference kinds are present depends on the requested type:
 * categories return records/standingOrders/budgets/recordRules, records
 * return standingOrders, accounts and labels additionally return other.
 */
export interface RawEntityReferences {
  readonly records?: RawReferenceResult;
  readonly standingOrders?: RawReferenceResult;
  readonly budgets?: RawReferenceResult;
  readonly recordRules?: RawReferenceResult;
  readonly other?: RawReferenceResult;
  readonly error?: string;
  readonly message?: string;
  readonly actualType?: string;
  readonly [key: string]: unknown;
}

/** Map keyed by requested entity ID. */
export type RawGetReferencesResponse = Readonly<
  Record<string, RawEntityReferences>
>;

/** An entity that cannot be deleted yet because references remain. */
export interface EntityReferenceBlocker {
  readonly id: string;
  readonly totalReferences: number;
  readonly referencesByKind: Readonly<Record<string, number>>;
  readonly message: string;
}

/** An entity whose references could not be verified. */
export interface EntityReferenceUnresolved {
  readonly id: string;
  readonly error: string;
  readonly message: string;
  readonly actualType?: string;
}

/** Pre-flight verdict for deleting entities of one type. */
export interface EntityReferenceCheckResult {
  readonly type: GetReferencesEntityType;
  readonly ids: readonly string[];
  readonly references: RawGetReferencesResponse;
  readonly blockers: readonly EntityReferenceBlocker[];
  readonly unresolved: readonly EntityReferenceUnresolved[];
  readonly hasActiveReferences: boolean;
  readonly canDelete: boolean;
  readonly message?: string;
}

const REFERENCE_KIND_LABELS: Readonly<Record<string, string>> = {
  records: 'record(s)',
  standingOrders: 'standing order(s)',
  budgets: 'budget(s)',
  recordRules: 'record rule(s)',
  other: 'other reference(s)',
};

const REFERENCE_ENTITY_LABELS: Readonly<Record<GetReferencesEntityType, string>> = {
  records: 'record',
  categories: 'category',
  accounts: 'account',
  labels: 'label',
};

/**
 * Parses one reference kind's count, or null when the payload carries no
 * usable count (missing/invalid total and no ids array). A present but
 * invalid total is malformed even if ids look usable.
 */
function parseReferenceCount(result: unknown): number | null {
  if (!result || typeof result !== 'object' || Array.isArray(result)) {
    return null;
  }
  const { total, ids } = result as RawReferenceResult;
  if (ids !== undefined && (!Array.isArray(ids) || ids.some(id => typeof id !== 'string'))) {
    return null;
  }
  if (total !== undefined) {
    if (typeof total !== 'number' || !Number.isInteger(total) || total < 0) {
      return null;
    }
    return Math.max(total, ids?.length ?? 0);
  }
  return ids ? ids.length : null;
}

/** Reference kinds the upstream contract returns per entity type. */
const EXPECTED_REFERENCE_KINDS: Readonly<
  Record<GetReferencesEntityType, readonly string[]>
> = {
  records: ['standingOrders'],
  categories: ['records', 'standingOrders', 'budgets', 'recordRules'],
  accounts: ['records', 'standingOrders', 'budgets', 'recordRules', 'other'],
  labels: ['records', 'standingOrders', 'budgets', 'recordRules', 'other'],
};

/**
 * Evaluates a get_references response into a delete pre-flight verdict.
 * Entities with active references become blockers with an actionable
 * message; per-ID errors, IDs missing from the response, and malformed
 * entries are unresolved, so canDelete stays false until every requested
 * ID is verified clean. The guard fails closed: an entry missing any
 * reference kind expected for its type, or carrying a kind without a
 * usable count, is not treated as reference-free.
 */
export function evaluateEntityReferences(
  type: GetReferencesEntityType,
  ids: readonly string[],
  response: unknown
): EntityReferenceCheckResult {
  const referencesById = (
    response && typeof response === 'object' && !Array.isArray(response)
      ? response
      : {}
  ) as Record<string, RawEntityReferences>;

  const blockers: EntityReferenceBlocker[] = [];
  const unresolved: EntityReferenceUnresolved[] = [];
  const references: Record<string, RawEntityReferences> = Object.create(null);

  for (const id of ids) {
    const entry = referencesById[id];
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      unresolved.push({
        id,
        error: 'not found',
        message: `No reference result was returned for ${REFERENCE_ENTITY_LABELS[type]} ${id}. Check the ID and entity type, then retry.`,
      });
      continue;
    }
    references[id] = entry;

    if (entry.error !== undefined) {
      const hasUsableError = typeof entry.error === 'string' && entry.error.length > 0;
      unresolved.push({
        id,
        error: hasUsableError ? (entry.error as string) : 'malformed response',
        message:
          hasUsableError && typeof entry.message === 'string'
            ? entry.message
            : `Could not verify references for ${REFERENCE_ENTITY_LABELS[type]} ${id}${hasUsableError ? ` (${entry.error as string})` : ''}. Check the ID and entity type, then retry.`,
        ...(typeof entry.actualType === 'string'
          ? { actualType: entry.actualType }
          : {}),
      });
      continue;
    }

    const expectedKinds = EXPECTED_REFERENCE_KINDS[type];
    const referencesByKind: Record<string, number> = {};
    let isMalformed = false;
    for (const kind of expectedKinds) {
      const count = parseReferenceCount(entry[kind]);
      if (count === null) {
        isMalformed = true;
        break;
      }
      if (count > 0) {
        referencesByKind[kind] = count;
      }
    }
    if (isMalformed) {
      unresolved.push({
        id,
        error: 'malformed response',
        message: `Reference result for ${REFERENCE_ENTITY_LABELS[type]} ${id} did not contain recognizable reference data, so deletion cannot be verified as safe. Retry the check before deleting.`,
      });
      continue;
    }
    // Count any additional kind upstream may add, so new reference
    // sources block deletion instead of being silently ignored.
    for (const [kind, result] of Object.entries(entry)) {
      if (expectedKinds.includes(kind) || kind === 'message' || kind === 'actualType') {
        continue;
      }
      const count = parseReferenceCount(result);
      if (count !== null && count > 0) {
        referencesByKind[kind] = count;
      }
    }
    const totalReferences = Object.values(referencesByKind).reduce(
      (sum, count) => sum + count,
      0
    );
    if (totalReferences > 0) {
      const detail = Object.entries(referencesByKind)
        .map(([kind, count]) => `${count} ${REFERENCE_KIND_LABELS[kind] ?? `${kind} reference(s)`}`)
        .join(', ');
      blockers.push({
        id,
        totalReferences,
        referencesByKind,
        message: `${REFERENCE_ENTITY_LABELS[type]} ${id} has active references: ${detail}. Remove or reassign those references first, then retry.`,
      });
    }
  }

  const messageParts: string[] = [];
  if (blockers.length > 0) {
    messageParts.push(
      `Cannot delete ${type} yet: ${blockers.map(blocker => blocker.message).join(' ')}`
    );
  }
  if (unresolved.length > 0) {
    messageParts.push(
      `Cannot verify references before deleting ${type}: ${unresolved.map(item => item.message).join(' ')}`
    );
  }
  const message = messageParts.length > 0 ? messageParts.join(' ') : undefined;

  return {
    type,
    ids,
    references,
    blockers,
    unresolved,
    hasActiveReferences: blockers.length > 0,
    canDelete: blockers.length === 0 && unresolved.length === 0,
    ...(message ? { message } : {}),
  };
}

// ---------------------------------------------------------------------------
// Internal Helper & Array Extractor
// ---------------------------------------------------------------------------

function serializeToolArguments<TArgs extends object>(args: TArgs): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(args)) {
    if (value !== undefined) {
      result[key] = value;
    }
  }
  return result;
}

/**
 * Safely extracts a typed item array from either a raw array or an envelope object.
 */
export function extractRawArray<TItem>(
  response: unknown,
  ...keys: string[]
): readonly TItem[] {
  if (Array.isArray(response)) {
    return response as readonly TItem[];
  }
  if (response && typeof response === 'object') {
    const record = response as Record<string, unknown>;
    for (const key of keys) {
      const candidate = record[key];
      if (Array.isArray(candidate)) {
        return candidate as readonly TItem[];
      }
    }
  }
  return [];
}

// ---------------------------------------------------------------------------
// Strongly Typed Wrapper Functions
// ---------------------------------------------------------------------------

/**
 * Dispatches get_client_profile to the Wallet MCP server.
 */
export async function callGetClientProfile(
  client: WalletToolCaller
): Promise<RawWalletClientProfileResponse> {
  return client.callMcpTool<RawWalletClientProfileResponse>(
    WALLET_MCP_TOOL_NAMES.GET_CLIENT_PROFILE
  );
}

/**
 * Dispatches get_accounts to the Wallet MCP server.
 */
export async function callGetAccounts(
  client: WalletToolCaller
): Promise<RawAccountsResponse> {
  return client.callMcpTool<RawAccountsResponse>(
    WALLET_MCP_TOOL_NAMES.GET_ACCOUNTS
  );
}

/**
 * Dispatches get_categories to the Wallet MCP server.
 */
export async function callGetCategories(
  client: WalletToolCaller
): Promise<RawCategoriesResponse> {
  return client.callMcpTool<RawCategoriesResponse>(
    WALLET_MCP_TOOL_NAMES.GET_CATEGORIES
  );
}

/**
 * Dispatches get_labels to the Wallet MCP server.
 */
export async function callGetLabels(
  client: WalletToolCaller
): Promise<RawLabelsResponse> {
  return client.callMcpTool<RawLabelsResponse>(
    WALLET_MCP_TOOL_NAMES.GET_LABELS
  );
}

/**
 * Dispatches create_label to the Wallet MCP server with typed label name payload.
 */
export async function callCreateLabel(
  client: WalletToolCaller,
  args: CreateLabelToolArgs
): Promise<RawCreateLabelResponse> {
  return client.callMcpTool<RawCreateLabelResponse>(
    WALLET_MCP_TOOL_NAMES.CREATE_LABEL,
    serializeToolArguments(args)
  );
}

/**
 * Dispatches get_budgets to the Wallet MCP server.
 */
export async function callGetBudgets(
  client: WalletToolCaller
): Promise<RawBudgetsResponse> {
  return client.callMcpTool<RawBudgetsResponse>(
    WALLET_MCP_TOOL_NAMES.GET_BUDGETS
  );
}

/**
 * Dispatches get_records to the Wallet MCP server with strictly typed query parameters.
 */
export async function callGetRecords(
  client: WalletToolCaller,
  args: GetRecordsToolArgs
): Promise<RawRecordsResponse> {
  return client.callMcpTool<RawRecordsResponse>(
    WALLET_MCP_TOOL_NAMES.GET_RECORDS,
    serializeToolArguments(args)
  );
}

/**
 * Dispatches create_records to the Wallet MCP server with strictly typed records payload.
 */
export async function callCreateRecords(
  client: WalletToolCaller,
  args: CreateRecordsToolArgs
): Promise<RawCreateRecordsResponse> {
  return client.callMcpTool<RawCreateRecordsResponse>(
    WALLET_MCP_TOOL_NAMES.CREATE_RECORDS,
    serializeToolArguments(args)
  );
}

/**
 * Dispatches patch_records to the Wallet MCP server with strictly typed patch payload.
 */
export async function callPatchRecords(
  client: WalletToolCaller,
  args: PatchRecordsToolArgs
): Promise<RawPatchRecordsResponse> {
  return client.callMcpTool<RawPatchRecordsResponse>(
    WALLET_MCP_TOOL_NAMES.PATCH_RECORDS,
    serializeToolArguments(args)
  );
}

/**
 * Dispatches get_records_aggregation to the Wallet MCP server with strictly typed query options.
 */
export async function callGetRecordsAggregation(
  client: WalletToolCaller,
  args: WalletRecordAggregationQueryPayload
): Promise<RawRecordAggregationResponse> {
  return client.callMcpTool<RawRecordAggregationResponse>(
    WALLET_MCP_TOOL_NAMES.GET_RECORDS_AGGREGATION,
    serializeToolArguments(args)
  );
}


/**
 * Dispatches delete_documents to the Wallet MCP server with strictly typed payload.
 */
export async function callDeleteDocuments(
  client: WalletToolCaller,
  args: DeleteDocumentsToolArgs
): Promise<RawDeleteDocumentsResponse> {
  const documentType = args.documentType ?? args.type ?? 'records';
  return client.callMcpTool<RawDeleteDocumentsResponse>(
    WALLET_MCP_TOOL_NAMES.DELETE_DOCUMENTS,
    serializeToolArguments({
      documentType,
      ids: args.ids,
    })
  );
}

/**
 * Dispatches get_references to the Wallet MCP server with strictly typed
 * entity type and batch ID payload, as a pre-flight check before deleting
 * records, categories, accounts, or labels.
 */
export async function callGetReferences(
  client: WalletToolCaller,
  args: GetReferencesToolArgs
): Promise<RawGetReferencesResponse> {
  return client.callMcpTool<RawGetReferencesResponse>(
    WALLET_MCP_TOOL_NAMES.GET_REFERENCES,
    serializeToolArguments({
      type: args.type,
      ids: args.ids,
    })
  );
}
