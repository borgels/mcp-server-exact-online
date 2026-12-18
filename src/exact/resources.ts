import { ExactHttpError, ExactTokenError } from '../errors.js';
import type { QueryValue, UpstreamClient } from './client.js';
import { fromODataDate, isGuid, odataDate, odataGuid, odataString } from './values.js';

/**
 * Reads from the Exact Online REST API, after Exact's reference
 * (https://start.exactonline.nl/docs/HlpRestAPIResources.aspx). From it:
 *
 * - Every request is made in one division (`/api/v1/{division}/...`); the
 *   client puts the instance's own division in front, no input here can.
 * - The API speaks OData v2: answers wrap records in `{ "d": { "results":
 *   [...] } }`, a list gives at most 60 records and a `__next` link with a
 *   `$skiptoken` for the next page, one record is addressed as
 *   `Collection(guid'...')`, dates are `/Date(1518685950940)/`.
 * - `$filter` is only ever built here from validated GUIDs, numbers, dates
 *   and enums; a search text is a quoted OData string without quotes,
 *   backslashes or control characters (see values.ts, odataString).
 *
 * Every answer is cleaned the same way before it is given on: OData's
 * `__metadata` and links to related records (`__deferred`) are left out,
 * bank details and personal identification numbers are left out, and Exact's
 * dates become ISO dates (`YYYY-MM-DD`, or a timestamp when there is a time).
 */

export type Json = Record<string, unknown>;

/** An answer that is not shaped as documented: our own text, nothing of the answer. */
export class UnexpectedAnswerError extends Error {
  constructor() {
    super('Exact Online answered without the expected data. Nothing in the answer was used.');
    this.name = 'UnexpectedAnswerError';
  }
}

/** Keys never given on from an answer, at any depth: bank details and personal identification numbers. */
export const HIDDEN_KEY = /iban|bic|bankaccount|bankname|^bsn$|socialsecuritynumber|nationalidnumber/i;

/** Lists of problems a successful answer may carry; only their number is given on. */
const VENDOR_MESSAGE_LISTS: ReadonlySet<string> = new Set(['ValidationErrors', 'Warnings', 'Errors']);

/** Clean one value from an answer (see the module comment). Depth-limited. */
export function clean(value: unknown, depth = 0): unknown {
  if (depth > 30) return null;
  if (Array.isArray(value)) return value.map(entry => clean(entry, depth + 1));
  if (value && typeof value === 'object') {
    const out: Json = {};
    for (const [key, entry] of Object.entries(value)) {
      if (key === '__metadata' || HIDDEN_KEY.test(key)) continue;
      // A list of problems inside a successful answer: the messages are the vendor's text and may quote input.
      if (VENDOR_MESSAGE_LISTS.has(key)) {
        out[`${key}Count`] = Array.isArray(entry) ? entry.length : 0;
        continue;
      }
      // A link to related records that were not asked for.
      if (entry && typeof entry === 'object' && !Array.isArray(entry) && '__deferred' in entry) continue;
      // Related records given inline: { results: [...] } becomes the list.
      if (entry && typeof entry === 'object' && !Array.isArray(entry) && Array.isArray((entry as Json).results)) {
        out[key] = clean((entry as Json).results, depth + 1);
        continue;
      }
      out[key] = clean(entry, depth + 1);
    }
    return out;
  }
  return fromODataDate(value);
}

function isRecord(value: unknown): value is Json {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

/** The `$skiptoken` of a `__next` link, when it has the form Exact gives it (a GUID key or a number). */
export function skipTokenFrom(next: unknown): string | undefined {
  if (typeof next !== 'string') return undefined;
  const match = /[?&]\$skiptoken=([^&]+)/.exec(next);
  if (!match) return undefined;
  let token: string;
  try {
    token = decodeURIComponent(match[1] as string);
  } catch {
    return undefined;
  }
  return PAGE_TOKEN.test(token) ? token : undefined;
}

/** A page token: what Exact gives in `$skiptoken`, a GUID key or a number. */
export const PAGE_TOKEN = /^(?:guid'[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}'|\d{1,19}L?)$/;

/** The records of a list answer, cleaned, and the token of the next page when there is one. */
export function records(answer: unknown): { rows: Json[]; nextPageToken?: string } {
  if (!isRecord(answer)) throw new UnexpectedAnswerError();
  const d = answer.d;
  const list = Array.isArray(d) ? d : isRecord(d) && Array.isArray(d.results) ? d.results : undefined;
  if (!list || list.some(row => !isRecord(row))) throw new UnexpectedAnswerError();
  const next = isRecord(d) ? skipTokenFrom(d.__next) : undefined;
  return { rows: list.map(row => clean(row) as Json), ...(next ? { nextPageToken: next } : {}) };
}

/** The one record of an answer (`{ d: {...} }` or a list of one) with the id that was asked for, cleaned. */
export function oneRecord(answer: unknown, idKey: string, id: string): Json {
  if (!isRecord(answer)) throw new UnexpectedAnswerError();
  const d = answer.d;
  const candidates = Array.isArray(d) ? d : isRecord(d) && Array.isArray(d.results) ? d.results : [d];
  const found = candidates.find(
    row => isRecord(row) && typeof row[idKey] === 'string' && (row[idKey] as string).toLowerCase() === id.toLowerCase(),
  );
  if (!isRecord(found)) throw new UnexpectedAnswerError();
  return clean(found) as Json;
}

/** The record a POST answered with (`{ d: {...} }`), cleaned; it must carry an id under idKey. */
export function createdRecord(answer: unknown, idKey: string): Json {
  if (!isRecord(answer) || !isRecord(answer.d)) throw new UnexpectedAnswerError();
  const record = clean(answer.d) as Json;
  if (!isGuid(record[idKey])) throw new UnexpectedAnswerError();
  return record;
}

/** The path of one record: `/area/Collection(guid'...')`. */
export function keyPath(collection: string, id: string, name: string): string {
  if (!isGuid(id)) throw new Error(`${name} must be a GUID.`);
  return `${collection}(${odataGuid(id)})`;
}

// ---------------------------------------------------------------------------
// The collections, with the fields a list gives

export interface Collection {
  /** Path relative to /api/v1/{division}. */
  readonly path: string;
  /** The key field. */
  readonly key: string;
  /** The fields of a list ($select). A single record is read whole. */
  readonly list: readonly string[];
}

const c = (path: string, key: string, list: string): Collection => ({ path, key, list: list.split(',') });

export const COLLECTIONS = {
  divisions: c('/system/Divisions', 'Code', 'Code,Description,Country,Currency,Status,Current,StartDate,VATNumber,ChamberOfCommerceNumber'),
  accounts: c(
    '/crm/Accounts',
    'ID',
    'ID,Code,Name,Status,IsSales,IsSupplier,Blocked,Email,Phone,City,Country,VATNumber,ChamberOfCommerce,PaymentConditionSales,PaymentConditionPurchase,Modified',
  ),
  contacts: c('/crm/Contacts', 'ID', 'ID,Account,AccountName,FullName,FirstName,LastName,Email,Phone,Mobile,JobTitleDescription,IsMainContact,Modified'),
  salesInvoices: c(
    '/salesinvoice/SalesInvoices',
    'InvoiceID',
    'InvoiceID,InvoiceNumber,Type,TypeDescription,Status,StatusDescription,InvoiceDate,DueDate,OrderedBy,OrderedByName,InvoiceTo,InvoiceToName,Currency,AmountFC,AmountFCExclVat,VATAmountFC,AmountDC,Journal,Description,YourRef,PaymentReference,Modified',
  ),
  salesInvoiceLines: c(
    '/salesinvoice/SalesInvoiceLines',
    'ID',
    'ID,InvoiceID,LineNumber,Item,ItemCode,ItemDescription,Description,Quantity,UnitCode,UnitPrice,NetPrice,Discount,AmountFC,VATCode,VATPercentage,VATAmountFC,GLAccount,Project,CostCenter,CostUnit,Notes',
  ),
  salesEntries: c(
    '/salesentry/SalesEntries',
    'EntryID',
    'EntryID,EntryNumber,InvoiceNumber,Type,TypeDescription,Status,StatusDescription,EntryDate,DueDate,Customer,CustomerName,Journal,Currency,AmountFC,VATAmountFC,AmountDC,Description,YourRef,PaymentReference,ReportingYear,ReportingPeriod,Document,DocumentSubject,Modified',
  ),
  salesEntryLines: c(
    '/salesentry/SalesEntryLines',
    'ID',
    'ID,EntryID,LineNumber,GLAccount,GLAccountCode,GLAccountDescription,Description,AmountFC,AmountDC,VATCode,VATPercentage,VATAmountFC,Quantity,Project,CostCenter,CostUnit,Notes',
  ),
  purchaseEntries: c(
    '/purchaseentry/PurchaseEntries',
    'EntryID',
    'EntryID,EntryNumber,InvoiceNumber,Type,TypeDescription,Status,StatusDescription,EntryDate,DueDate,Supplier,SupplierName,Journal,Currency,AmountFC,VATAmountFC,AmountDC,Description,YourRef,PaymentReference,ReportingYear,ReportingPeriod,Document,DocumentSubject,Modified',
  ),
  purchaseEntryLines: c(
    '/purchaseentry/PurchaseEntryLines',
    'ID',
    'ID,EntryID,LineNumber,GLAccount,GLAccountCode,GLAccountDescription,Description,AmountFC,AmountDC,VATCode,VATPercentage,VATAmountFC,Quantity,Project,CostCenter,CostUnit,Notes',
  ),
  salesOrders: c(
    '/salesorder/SalesOrders',
    'OrderID',
    'OrderID,OrderNumber,Status,StatusDescription,DeliveryStatus,DeliveryStatusDescription,InvoiceStatus,InvoiceStatusDescription,OrderDate,DeliveryDate,OrderedBy,OrderedByName,Currency,AmountFC,AmountFCExclVat,Description,YourRef,Modified',
  ),
  salesOrderLines: c(
    '/salesorder/SalesOrderLines',
    'ID',
    'ID,OrderID,LineNumber,Item,ItemCode,ItemDescription,Description,Quantity,QuantityDelivered,QuantityInvoiced,UnitCode,UnitPrice,NetPrice,Discount,AmountFC,VATCode,VATAmount,DeliveryDate,Project,Notes',
  ),
  quotations: c(
    '/crm/Quotations',
    'QuotationID',
    'QuotationID,QuotationNumber,VersionNumber,Status,StatusDescription,QuotationDate,DueDate,ClosingDate,OrderAccount,OrderAccountName,Currency,AmountFC,VATAmountFC,Description,YourRef,Modified',
  ),
  quotationLines: c(
    '/crm/QuotationLines',
    'ID',
    'ID,QuotationID,LineNumber,Item,ItemDescription,Description,Quantity,UnitCode,UnitPrice,NetPrice,Discount,AmountFC,VATCode,VATPercentage,VATAmountFC,Optional,Notes',
  ),
  purchaseOrders: c(
    '/purchaseorder/PurchaseOrders',
    'PurchaseOrderID',
    'PurchaseOrderID,OrderNumber,OrderStatus,ReceiptStatus,InvoiceStatus,ApprovalStatus,OrderDate,ReceiptDate,Supplier,SupplierCode,SupplierName,Currency,AmountFC,VATAmount,Description,YourRef,Modified',
  ),
  payments: c(
    '/cashflow/Payments',
    'ID',
    'ID,Account,AccountCode,AccountName,InvoiceNumber,InvoiceDate,DueDate,Currency,AmountFC,AmountDC,Status,Description,EntryNumber,PaymentCondition,PaymentDays,PaymentMethod,PaymentReference,TransactionDueDate,TransactionAmountFC,TransactionIsReversal,YourRef,Modified',
  ),
  receivables: c(
    '/cashflow/Receivables',
    'ID',
    'ID,Account,AccountCode,AccountName,InvoiceNumber,InvoiceDate,DueDate,Currency,AmountFC,AmountDC,Status,Description,EntryNumber,PaymentCondition,PaymentDays,PaymentMethod,PaymentReference,TransactionDueDate,TransactionAmountFC,TransactionIsReversal,YourRef,Modified',
  ),
  transactionLines: c(
    '/financialtransaction/TransactionLines',
    'ID',
    'ID,EntryID,EntryNumber,Date,DueDate,FinancialYear,FinancialPeriod,JournalCode,JournalDescription,GLAccount,GLAccountCode,GLAccountDescription,Account,AccountCode,AccountName,Description,AmountDC,AmountFC,AmountVATBaseFC,AmountVATFC,VATCode,VATPercentage,Currency,InvoiceNumber,PaymentReference,Type,Status,Project,ProjectCode,CostCenter,CostUnit,Document,DocumentSubject',
  ),
  bankEntries: c(
    '/financialtransaction/BankEntries',
    'EntryID',
    'EntryID,EntryNumber,FinancialYear,FinancialPeriod,JournalCode,JournalDescription,Currency,OpeningBalanceFC,ClosingBalanceFC,Status,StatusDescription,Created,Modified',
  ),
  generalJournalEntries: c(
    '/generaljournalentry/GeneralJournalEntries',
    'EntryID',
    'EntryID,EntryNumber,FinancialYear,FinancialPeriod,JournalCode,JournalDescription,Currency,Status,StatusDescription,Type,TypeDescription,Reversal,Created,Modified',
  ),
  generalJournalEntryLines: c(
    '/generaljournalentry/GeneralJournalEntryLines',
    'ID',
    'ID,EntryID,Date,GLAccount,GLAccountCode,GLAccountDescription,Account,AccountName,Description,AmountDC,AmountFC,VATCode,AmountVATFC,VATPercentage,Project,CostCenter,CostUnit,Notes',
  ),
  glAccounts: c('/financial/GLAccounts', 'ID', 'ID,Code,Description,Type,TypeDescription,BalanceType,BalanceSide,VATCode,IsBlocked'),
  vatCodes: c('/vat/VATCodes', 'ID', 'ID,Code,Description,Percentage,Type,VATTransactionType,Charged,IsBlocked'),
  journals: c('/financial/Journals', 'ID', 'ID,Code,Description,Type,Currency,GLAccount,GLAccountCode,IsBlocked'),
  paymentConditions: c('/cashflow/PaymentConditions', 'ID', 'ID,Code,Description,PaymentDays,DiscountPercentage,DiscountPaymentDays,PaymentMethod'),
  items: c(
    '/logistics/Items',
    'ID',
    'ID,Code,Description,IsSalesItem,IsPurchaseItem,IsStockItem,Unit,UnitDescription,SalesVatCode,CostPriceStandard,Barcode,ItemGroup,ItemGroupDescription,StandardSalesPrice,StartDate,EndDate,Modified',
  ),
  projects: c(
    '/project/Projects',
    'ID',
    'ID,Code,Description,Type,TypeDescription,Account,AccountName,Manager,ManagerFullname,StartDate,EndDate,BudgetedAmount,BudgetedCosts,BudgetedRevenue,SalesTimeQuantity,Classification,Modified',
  ),
  timeTransactions: c(
    '/project/TimeTransactions',
    'ID',
    'ID,Date,Employee,Account,AccountName,Project,ProjectCode,ProjectDescription,Item,ItemDescription,Quantity,AmountFC,Notes,HourStatus,Type,Activity,ActivityDescription,Modified',
  ),
  documents: c(
    '/documents/Documents',
    'ID',
    'ID,Subject,Type,TypeDescription,DocumentDate,Account,AccountName,Contact,ContactFullName,FinancialTransactionEntryID,SalesInvoiceNumber,Project,HasEmptyBody,Created,Modified',
  ),
  documentAttachments: c('/documents/DocumentAttachments', 'ID', 'ID,Document,FileName,FileSize'),
  documentTypes: c('/documents/DocumentTypes', 'ID', 'ID,Description,TypeCategory,DocumentIsCreatable'),
  agingReceivables: c('/read/financial/AgingReceivablesList', 'AccountId', 'AccountId,AccountCode,AccountName,CurrencyCode,TotalAmount,AgeGroup1Description,AgeGroup1Amount,AgeGroup2Description,AgeGroup2Amount,AgeGroup3Description,AgeGroup3Amount,AgeGroup4Description,AgeGroup4Amount'),
  agingPayables: c('/read/financial/AgingPayablesList', 'AccountId', 'AccountId,AccountCode,AccountName,CurrencyCode,TotalAmount,AgeGroup1Description,AgeGroup1Amount,AgeGroup2Description,AgeGroup2Amount,AgeGroup3Description,AgeGroup3Amount,AgeGroup4Description,AgeGroup4Amount'),
  reportingBalance: c(
    '/financial/ReportingBalance',
    'ID',
    'ID,ReportingYear,ReportingPeriod,BalanceType,GLAccount,GLAccountCode,GLAccountDescription,Amount,AmountDebit,AmountCredit,Count,Status,Type,CostCenterCode,CostUnitCode',
  ),
  financialPeriods: c('/financial/FinancialPeriods', 'ID', 'ID,FinYear,FinPeriod,StartDate,EndDate'),
  purchaseOrderLines: c(
    '/purchaseorder/PurchaseOrderLines',
    'ID',
    'ID,PurchaseOrderID,LineNumber,Item,ItemCode,ItemDescription,Description,QuantityInPurchaseUnits,Quantity,Unit,UnitPrice,NetPrice,Discount,AmountFC,VATCode,VATPercentage,VATAmount,ReceiptDate,ReceivedQuantity,InvoicedQuantity,Project,CostCenter,CostUnit,Notes',
  ),
  purchaseInvoices: c(
    '/purchase/PurchaseInvoices',
    'ID',
    'ID,EntryNumber,Type,Status,Source,Supplier,InvoiceDate,DueDate,Currency,Amount,AmountFCExclVat,VATAmount,Journal,Description,YourRef,PaymentReference,FinancialYear,FinancialPeriod,Document,Modified',
  ),
  purchaseInvoiceLines: c(
    '/purchase/PurchaseInvoiceLines',
    'ID',
    'ID,InvoiceID,LineNumber,Item,Description,Quantity,Unit,UnitPrice,NetPrice,Discount,Amount,Currency,VATCode,VATPercentage,VATAmount,PurchaseOrderLine,Project,CostCenter,CostUnit,Notes',
  ),
  bankEntryLines: c(
    '/financialtransaction/BankEntryLines',
    'ID',
    'ID,EntryID,LineNumber,Date,GLAccount,GLAccountCode,GLAccountDescription,Account,AccountCode,AccountName,Description,OurRef,AmountFC,AmountDC,AmountVATFC,VATCode,VATPercentage,Project,CostCenter,CostUnit,Document,Notes',
  ),
  cashEntries: c(
    '/financialtransaction/CashEntries',
    'EntryID',
    'EntryID,EntryNumber,FinancialYear,FinancialPeriod,JournalCode,JournalDescription,Currency,OpeningBalanceFC,ClosingBalanceFC,Status,StatusDescription,Created,Modified',
  ),
  cashEntryLines: c(
    '/financialtransaction/CashEntryLines',
    'ID',
    'ID,EntryID,LineNumber,Date,GLAccount,GLAccountCode,GLAccountDescription,Account,AccountCode,AccountName,Description,OurRef,AmountFC,AmountDC,AmountVATFC,VATCode,VATPercentage,Project,CostCenter,CostUnit,Document,Notes',
  ),
  salesItemPrices: c(
    '/logistics/SalesItemPrices',
    'ID',
    'ID,Item,ItemCode,ItemDescription,Account,AccountName,Project,ProjectDescription,Currency,Price,Quantity,Unit,NumberOfItemsPerUnit,StartDate,EndDate,Modified',
  ),
  subscriptions: c(
    '/subscription/Subscriptions',
    'EntryID',
    'EntryID,Number,Description,SubscriptionType,SubscriptionTypeDescription,OrderedBy,OrderedByName,InvoiceTo,InvoiceToName,Currency,StartDate,EndDate,CancellationDate,InvoicingStartDate,InvoicedTo,InvoiceDay,PaymentCondition,Project,Printed,BlockEntry,Modified',
  ),
  subscriptionLines: c(
    '/subscription/SubscriptionLines',
    'ID',
    'ID,EntryID,LineNumber,LineType,LineTypeDescription,Item,ItemDescription,Description,Quantity,UnitCode,UnitPrice,NetPrice,Discount,AmountFC,VATCode,FromDate,ToDate,Notes',
  ),
  variableMutations: c(
    '/payroll/VariableMutations',
    'ID',
    'ID,EmployeeID,EmployeeHID,PayrollYear,PayrollPeriod,Type,EntryFieldType,PayrollComponent,PayrollComponentID,Value,Description,Notes',
  ),
  employees: c('/payroll/Employees', 'ID', 'ID,Code,FullName,FirstName,LastName,BusinessEmail,BusinessPhone,StartDate,EndDate,IsActive,Manager,LocationDescription'),
  employments: c('/payroll/Employments', 'ID', 'ID,Employee,EmployeeFullName,EmploymentNumber,StartDate,EndDate,ReasonEndDescription,Modified'),
} as const satisfies Record<string, Collection>;

export type CollectionName = keyof typeof COLLECTIONS;

/** The OData path of a collection relative to /api/v1/{division}. */
export const pathOf = (name: CollectionName): string => COLLECTIONS[name].path;

// ---------------------------------------------------------------------------
// Filters, built from validated values only

export type Condition = string | undefined;

export const eqGuid = (field: string, id: string | undefined): Condition => (id === undefined ? undefined : `${field} eq ${odataGuid(id)}`);
export const eqNumber = (field: string, value: number | undefined): Condition =>
  value === undefined ? undefined : `${field} eq ${Math.trunc(value)}`;
export const eqText = (field: string, value: string | undefined): Condition =>
  value === undefined ? undefined : `${field} eq ${odataString(value)}`;
export const eqBool = (field: string, value: boolean | undefined): Condition => (value === undefined ? undefined : `${field} eq ${value}`);
export const dateFrom = (field: string, date: string | undefined): Condition => (date === undefined ? undefined : `${field} ge ${odataDate(date)}`);
export const dateTo = (field: string, date: string | undefined): Condition => (date === undefined ? undefined : `${field} le ${odataDate(date)}`);
/** A search in one or more text fields: substringof, joined with or. */
export function search(fields: readonly string[], text: string | undefined): Condition {
  if (text === undefined) return undefined;
  const literal = odataString(text);
  return `(${fields.map(field => `substringof(${literal},${field}) eq true`).join(' or ')})`;
}

function filterOf(conditions: readonly Condition[]): string | undefined {
  const given = conditions.filter((entry): entry is string => entry !== undefined);
  return given.length > 0 ? given.join(' and ') : undefined;
}

export interface PageInput {
  pageSize?: number;
  pageToken?: string;
}

/** One page of a collection: the list fields, a filter, at most 60 records. */
export async function listPage(
  client: UpstreamClient,
  name: CollectionName,
  conditions: readonly Condition[],
  page: PageInput = {},
  extra: Record<string, QueryValue> = {},
): Promise<{ rows: Json[]; nextPageToken?: string }> {
  const collection: Collection = COLLECTIONS[name];
  if (page.pageToken !== undefined && !PAGE_TOKEN.test(page.pageToken)) throw new Error('pageToken is not a page token from an earlier answer.');
  return records(
    await client.get(collection.path, {
      $select: collection.list.join(','),
      $filter: filterOf(conditions),
      $top: page.pageSize ?? 60,
      $skiptoken: page.pageToken,
      ...extra,
    }),
  );
}

/** A list answer under its name, with the next page's token when there is one. */
export async function listAs(
  key: string,
  client: UpstreamClient,
  name: CollectionName,
  conditions: readonly Condition[],
  page: PageInput = {},
): Promise<Json> {
  const { rows, nextPageToken } = await listPage(client, name, conditions, page);
  return { [key]: rows, ...(nextPageToken ? { nextPageToken } : {}) };
}

/** One record of a collection, read whole. */
export async function getOne(client: UpstreamClient, name: CollectionName, id: string, idName: string): Promise<Json> {
  const collection: Collection = COLLECTIONS[name];
  return oneRecord(await client.get(keyPath(collection.path, id, idName)), collection.key, id);
}

/** All lines of a document (at most 600, ten pages). */
export async function linesOf(client: UpstreamClient, name: CollectionName, parentField: string, parentId: string): Promise<Json[]> {
  const rows: Json[] = [];
  let pageToken: string | undefined;
  for (let page = 0; page < 10; page += 1) {
    const answer = await listPage(client, name, [eqGuid(parentField, parentId)], { pageToken });
    rows.push(...answer.rows);
    if (!answer.nextPageToken) break;
    pageToken = answer.nextPageToken;
  }
  return rows;
}

// ---------------------------------------------------------------------------
// Connection

/** Why the connection check failed: a fixed code, with our own text. */
const CONNECTION_REASONS = {
  access_refused:
    "Exact Online refused the app's access: the connection was withdrawn, or has expired (a refresh token not used for 30 days). Connect the administration again.",
  division_not_accessible:
    'The administration is not among those the connected user can open in Exact Online: the user lost access to it, or it is archived. Connect again with a user who has access.',
  no_permission: 'Exact Online refused to show the administration: the connected user lacks the rights. Connect again with a user who has them.',
  throttled: 'Exact Online is throttling calls for this administration (60 a minute, 5,000 a day). Retry later.',
  unavailable: 'Exact Online is not available right now. Retry later.',
  failed: 'The check could not reach Exact Online. Retry later.',
} as const;

export type ConnectionReason = keyof typeof CONNECTION_REASONS;

function connectionFailure(error: unknown): { reason: ConnectionReason; httpStatus?: number } {
  if (error instanceof ExactTokenError) return { reason: 'access_refused', httpStatus: error.status };
  if (error instanceof ExactHttpError) {
    const status = error.status;
    if (status === 401) return { reason: 'access_refused', httpStatus: status };
    if (status === 403) return { reason: 'no_permission', httpStatus: status };
    if (status === 429) return { reason: 'throttled', httpStatus: status };
    if (status >= 500) return { reason: 'unavailable', httpStatus: status };
    return { reason: 'failed', httpStatus: status };
  }
  return { reason: 'failed' };
}

/** The instance's own division, as the Divisions list gives it, or undefined when the user cannot open it. */
export async function ownDivision(client: UpstreamClient): Promise<Json | undefined> {
  const { rows } = await listPage(client, 'divisions', [eqNumber('Code', client.division)]);
  return rows.find(row => row.Code === client.division);
}

/**
 * Whether the connection works for this instance's division: the token is
 * accepted, and the division is among those the connected user can open. On
 * failure the answer has `connected: false`, a fixed `reason` code and our
 * own `message`, never Exact's text. Only the instance's own division is
 * named.
 */
export async function checkConnection(client: UpstreamClient): Promise<Json> {
  try {
    await client.me({ $select: 'CurrentDivision' });
  } catch (error) {
    const failure = connectionFailure(error);
    return { connected: false, ...failure, message: CONNECTION_REASONS[failure.reason] };
  }
  try {
    const division = await ownDivision(client);
    if (!division) {
      return { connected: false, reason: 'division_not_accessible', message: CONNECTION_REASONS.division_not_accessible };
    }
    return {
      connected: true,
      division: {
        Code: division.Code ?? null,
        Description: division.Description ?? null,
        Country: division.Country ?? null,
        Currency: division.Currency ?? null,
        Status: division.Status ?? null,
      },
    };
  } catch (error) {
    if (error instanceof UnexpectedAnswerError) throw error;
    const failure = connectionFailure(error);
    if (error instanceof ExactHttpError && (error.status === 401 || error.status === 403 || error.status === 404)) {
      return { connected: false, reason: 'division_not_accessible', httpStatus: error.status, message: CONNECTION_REASONS.division_not_accessible };
    }
    return { connected: false, ...failure, message: CONNECTION_REASONS[failure.reason] };
  }
}

export async function getDivision(client: UpstreamClient): Promise<Json> {
  const division = await ownDivision(client);
  if (!division) throw new UnexpectedAnswerError();
  return { division };
}
