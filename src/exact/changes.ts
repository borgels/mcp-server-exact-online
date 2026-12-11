import type { UpstreamClient } from './client.js';
import { createdRecord, eqGuid, eqText, getOne, keyPath, listPage, pathOf, UnexpectedAnswerError, type CollectionName, type Json } from './resources.js';
import { isGuid } from './values.js';

/**
 * Changes in the Exact Online REST API: the everyday work of a bookkeeper,
 * a salesperson, a project manager and the people who write time. After
 * Exact's reference (https://start.exactonline.nl/docs/HlpRestAPIResources.aspx):
 *
 * - `POST /area/Collection` creates a record (with its lines inline, e.g.
 *   `SalesInvoiceLines`) and answers with it; `PUT /area/Collection(guid'..')`
 *   changes header fields and answers with no content, so the record is read
 *   again; `DELETE` removes it.
 * - A sales invoice is 10 draft or 20 open until it is processed (50) with
 *   PrintedSalesInvoices, which books it and, when asked, e-mails it to the
 *   customer's own address in Exact. A quotation is 20 draft, 25 open, 40
 *   printed (sent), 50 accepted. A time entry is 1 draft, 2 rejected, 10
 *   submitted, 20 final.
 *
 * Every change to an existing record reads it first and checks its status;
 * a delete checks it right before the delete and only removes a draft that
 * has had no effect outside the system. No change takes bank details or the
 * division, and no tool names a receiver of money or mail.
 */

/** Values left out of a body: undefined. */
function compact(value: Record<string, unknown>): Json {
  const out: Json = {};
  for (const [key, entry] of Object.entries(value)) if (entry !== undefined) out[key] = entry;
  return out;
}

/** An input value as Exact takes it: a GUID in lower case, everything else as it is. */
function exactValue(value: unknown): unknown {
  return isGuid(value) ? value.toLowerCase() : value;
}

/** A body from input fields by a map of input name to Exact's field name. */
function mapped(input: Record<string, unknown>, map: Readonly<Record<string, string>>): Json {
  const out: Json = {};
  for (const [key, field] of Object.entries(map)) {
    if (input[key] !== undefined) out[field] = exactValue(input[key]);
  }
  return out;
}

/** The Exact fields a change sets. */
function fieldsSet(input: Record<string, unknown>, map: Readonly<Record<string, string>>): string[] {
  return Object.keys(map)
    .filter(key => input[key] !== undefined)
    .map(key => map[key] as string);
}

/** The old values of the fields a change sets, for the answer. */
function before(record: Json, keys: readonly string[]): Json {
  const out: Json = {};
  for (const key of keys) out[key] = record[key] ?? null;
  return out;
}

function statusOf(record: Json, field = 'Status'): number | undefined {
  const value = record[field];
  return typeof value === 'number' && Number.isInteger(value) ? value : undefined;
}

/** Refuse unless the record's status is one of `allowed`. The status is named only as the number Exact gives. */
function requireStatus(record: Json, allowed: Readonly<Record<number, string>>, what: string, action: string, field = 'Status'): void {
  const status = statusOf(record, field);
  if (status === undefined || !Object.hasOwn(allowed, status)) {
    const named = status === undefined ? 'an unknown status' : `status ${status}`;
    const list = Object.entries(allowed)
      .map(([code, label]) => `${code} (${label})`)
      .join(' or ');
    throw new Error(`Refused: the ${what} has ${named}; only a ${what} with status ${list} can be ${action}. Nothing was changed.`);
  }
}

async function changeAndRead(
  client: UpstreamClient,
  name: CollectionName,
  id: string,
  idName: string,
  body: Json,
): Promise<Json> {
  await client.put(keyPath(pathOf(name), id, idName), body);
  return getOne(client, name, id, idName);
}

// ---------------------------------------------------------------------------
// Relations (accounts) and contacts

export const ACCOUNT_STATUS = { none: 'A', suspect: 'S', prospect: 'P', customer: 'C' } as const;

const ACCOUNT_FIELDS = {
  name: 'Name',
  code: 'Code',
  isSupplier: 'IsSupplier',
  isSales: 'IsSales',
  blocked: 'Blocked',
  email: 'Email',
  phone: 'Phone',
  website: 'Website',
  addressLine1: 'AddressLine1',
  addressLine2: 'AddressLine2',
  postcode: 'Postcode',
  city: 'City',
  country: 'Country',
  vatNumber: 'VATNumber',
  chamberOfCommerce: 'ChamberOfCommerce',
  paymentConditionSales: 'PaymentConditionSales',
  paymentConditionPurchase: 'PaymentConditionPurchase',
  salesVatCode: 'SalesVATCode',
  purchaseVatCode: 'PurchaseVATCode',
  salesCurrency: 'SalesCurrency',
  purchaseCurrency: 'PurchaseCurrency',
  language: 'Language',
  remarks: 'Remarks',
} as const;

function accountBody(input: Record<string, unknown>): Json {
  const status = input.status as keyof typeof ACCOUNT_STATUS | undefined;
  return { ...mapped(input, ACCOUNT_FIELDS), ...compact({ Status: status === undefined ? undefined : ACCOUNT_STATUS[status] }) };
}

export async function createAccount(client: UpstreamClient, input: Record<string, unknown>): Promise<Json> {
  return { account: createdRecord(await client.post(pathOf('accounts'), accountBody(input)), 'ID') };
}

export async function updateAccount(client: UpstreamClient, input: Record<string, unknown> & { accountId: string }): Promise<Json> {
  const current = await getOne(client, 'accounts', input.accountId, 'accountId');
  const keys = [...fieldsSet(input, ACCOUNT_FIELDS), ...(input.status === undefined ? [] : ['Status'])];
  const account = await changeAndRead(client, 'accounts', input.accountId, 'accountId', accountBody(input));
  return { before: before(current, keys), account };
}

const CONTACT_FIELDS = {
  accountId: 'Account',
  firstName: 'FirstName',
  lastName: 'LastName',
  initials: 'Initials',
  title: 'Title',
  jobTitle: 'JobTitleDescription',
  email: 'Email',
  phone: 'Phone',
  mobile: 'Mobile',
  businessEmail: 'BusinessEmail',
  businessPhone: 'BusinessPhone',
  language: 'Language',
  notes: 'Notes',
} as const;

export async function createContact(client: UpstreamClient, input: Record<string, unknown>): Promise<Json> {
  return { contact: createdRecord(await client.post(pathOf('contacts'), mapped(input, CONTACT_FIELDS)), 'ID') };
}

export async function updateContact(client: UpstreamClient, input: Record<string, unknown> & { contactId: string }): Promise<Json> {
  const current = await getOne(client, 'contacts', input.contactId, 'contactId');
  const { accountId: _account, ...fields } = input;
  const map = { ...CONTACT_FIELDS } as Record<string, string>;
  delete map.accountId;
  const contact = await changeAndRead(client, 'contacts', input.contactId, 'contactId', mapped(fields, map));
  return { before: before(current, fieldsSet(fields, map)), contact };
}

// ---------------------------------------------------------------------------
// Lines of invoices, orders and quotations: each takes only the fields Exact has on that kind of line.

const INVOICE_LINE_FIELDS = {
  itemId: 'Item',
  description: 'Description',
  quantity: 'Quantity',
  unitPrice: 'UnitPrice',
  netPrice: 'NetPrice',
  discount: 'Discount',
  vatCode: 'VATCode',
  glAccountId: 'GLAccount',
  projectId: 'Project',
  costCenter: 'CostCenter',
  costUnit: 'CostUnit',
  deliveryDate: 'DeliveryDate',
  notes: 'Notes',
} as const;

const { glAccountId: _orderNoAccount, ...ORDER_LINE_FIELDS } = INVOICE_LINE_FIELDS;

const { projectId: _quotationNoProject, deliveryDate: _quotationNoDelivery, ...QUOTATION_BASE } = ORDER_LINE_FIELDS;
const QUOTATION_LINE_FIELDS = { ...QUOTATION_BASE, optional: 'Optional' } as const;

function linesWith(lines: unknown, fields: Record<string, string>): Json[] | undefined {
  return Array.isArray(lines) ? lines.map(line => mapped(line as Record<string, unknown>, fields)) : undefined;
}

const ENTRY_LINE_FIELDS = {
  glAccountId: 'GLAccount',
  amount: 'AmountFC',
  description: 'Description',
  vatCode: 'VATCode',
  vatAmount: 'VATAmountFC',
  quantity: 'Quantity',
  projectId: 'Project',
  costCenter: 'CostCenter',
  costUnit: 'CostUnit',
  notes: 'Notes',
} as const;

function entryLines(lines: unknown): Json[] | undefined {
  return Array.isArray(lines) ? lines.map(line => mapped(line as Record<string, unknown>, ENTRY_LINE_FIELDS)) : undefined;
}

// ---------------------------------------------------------------------------
// Sales invoices

/** A sales invoice that has not been processed: it is not booked and has not been sent from Exact. */
const INVOICE_UNPROCESSED = { 10: 'draft', 20: 'open' } as const;

const INVOICE_FIELDS = {
  type: 'Type',
  orderedById: 'OrderedBy',
  invoiceToId: 'InvoiceTo',
  journal: 'Journal',
  invoiceDate: 'InvoiceDate',
  dueDate: 'DueDate',
  orderDate: 'OrderDate',
  currency: 'Currency',
  paymentCondition: 'PaymentCondition',
  description: 'Description',
  yourRef: 'YourRef',
  remarks: 'Remarks',
} as const;

export async function createSalesInvoice(client: UpstreamClient, input: Record<string, unknown>): Promise<Json> {
  const body = { ...mapped({ type: 8020, ...input }, INVOICE_FIELDS), SalesInvoiceLines: linesWith(input.lines, INVOICE_LINE_FIELDS) };
  return { salesInvoice: createdRecord(await client.post(pathOf('salesInvoices'), body), 'InvoiceID') };
}

/** Header fields of a sales invoice that may change while it is not processed. */
const INVOICE_UPDATE_FIELDS = {
  invoiceDate: 'InvoiceDate',
  dueDate: 'DueDate',
  orderDate: 'OrderDate',
  paymentCondition: 'PaymentCondition',
  description: 'Description',
  yourRef: 'YourRef',
  remarks: 'Remarks',
} as const;

export async function updateSalesInvoice(client: UpstreamClient, input: Record<string, unknown> & { invoiceId: string }): Promise<Json> {
  const current = await getOne(client, 'salesInvoices', input.invoiceId, 'invoiceId');
  requireStatus(current, INVOICE_UNPROCESSED, 'sales invoice', 'changed');
  const salesInvoice = await changeAndRead(client, 'salesInvoices', input.invoiceId, 'invoiceId', mapped(input, INVOICE_UPDATE_FIELDS));
  return { before: before(current, fieldsSet(input, INVOICE_UPDATE_FIELDS)), salesInvoice };
}

export async function deleteSalesInvoiceDraft(client: UpstreamClient, input: { invoiceId: string }): Promise<Json> {
  // Read right before the delete: only an invoice that is not processed (not booked, not sent from Exact) goes.
  const current = await getOne(client, 'salesInvoices', input.invoiceId, 'invoiceId');
  requireStatus(current, INVOICE_UNPROCESSED, 'sales invoice', 'deleted');
  await client.delete(keyPath(pathOf('salesInvoices'), input.invoiceId, 'invoiceId'));
  return { deleted: true, before: before(current, ['InvoiceNumber', 'Type', 'Status', 'InvoiceDate', 'Currency', 'AmountFC']) };
}

/**
 * Process a sales invoice (PrintedSalesInvoices): Exact books it and makes
 * the invoice document; with `sendEmail` it e-mails it to the customer's own
 * address in Exact. No receiver, sender or layout can be given.
 */
export async function processSalesInvoice(
  client: UpstreamClient,
  input: { invoiceId: string; sendEmail?: boolean; invoiceDate?: string },
): Promise<Json> {
  const current = await getOne(client, 'salesInvoices', input.invoiceId, 'invoiceId');
  requireStatus(current, INVOICE_UNPROCESSED, 'sales invoice', 'processed');
  const answer = await client.post('/salesinvoice/PrintedSalesInvoices', {
    InvoiceID: input.invoiceId.toLowerCase(),
    SendEmailToCustomer: input.sendEmail === true,
    ...compact({ InvoiceDate: input.invoiceDate }),
  });
  const d = answer && typeof answer === 'object' ? ((answer as Json).d as Json | undefined) : undefined;
  if (!d || typeof d !== 'object') throw new UnexpectedAnswerError();
  // Exact reports in texts whether the document and the e-mail were made; only whether each is there is given on.
  const filled = (key: string) => typeof d[key] === 'string' && (d[key] as string).trim() !== '';
  const after = await getOne(client, 'salesInvoices', input.invoiceId, 'invoiceId');
  return {
    processed: statusOf(after) === 50,
    invoiceId: input.invoiceId.toLowerCase(),
    invoiceNumber: after.InvoiceNumber ?? null,
    status: after.Status ?? null,
    documentCreated: filled('DocumentCreationSuccess') && !filled('DocumentCreationError'),
    emailSent: input.sendEmail === true ? filled('EmailCreationSuccess') && !filled('EmailCreationError') : false,
  };
}

// ---------------------------------------------------------------------------
// Sales and purchase entries (bookings)

const ENTRY_FIELDS = {
  journal: 'Journal',
  entryDate: 'EntryDate',
  dueDate: 'DueDate',
  currency: 'Currency',
  paymentCondition: 'PaymentCondition',
  paymentReference: 'PaymentReference',
  description: 'Description',
  yourRef: 'YourRef',
  reportingYear: 'ReportingYear',
  reportingPeriod: 'ReportingPeriod',
  documentId: 'Document',
} as const;

export async function createSalesEntry(client: UpstreamClient, input: Record<string, unknown>): Promise<Json> {
  const body = {
    ...mapped(input, ENTRY_FIELDS),
    Customer: String(input.customerId).toLowerCase(),
    Type: input.creditNote === true ? 21 : 20,
    SalesEntryLines: entryLines(input.lines),
  };
  return { salesEntry: createdRecord(await client.post(pathOf('salesEntries'), body), 'EntryID') };
}

export async function createPurchaseEntry(client: UpstreamClient, input: Record<string, unknown>): Promise<Json> {
  const body = {
    ...mapped(input, ENTRY_FIELDS),
    Supplier: String(input.supplierId).toLowerCase(),
    Type: input.creditNote === true ? 31 : 30,
    PurchaseEntryLines: entryLines(input.lines),
  };
  return { purchaseEntry: createdRecord(await client.post(pathOf('purchaseEntries'), body), 'EntryID') };
}

// ---------------------------------------------------------------------------
// Sales orders

const ORDER_EDITABLE = { 12: 'open', 20: 'partial' } as const;

const ORDER_FIELDS = {
  orderedById: 'OrderedBy',
  orderDate: 'OrderDate',
  deliveryDate: 'DeliveryDate',
  currency: 'Currency',
  paymentCondition: 'PaymentCondition',
  description: 'Description',
  yourRef: 'YourRef',
  remarks: 'Remarks',
} as const;

export async function createSalesOrder(client: UpstreamClient, input: Record<string, unknown>): Promise<Json> {
  const body = { ...mapped(input, ORDER_FIELDS), SalesOrderLines: linesWith(input.lines, ORDER_LINE_FIELDS) };
  return { salesOrder: createdRecord(await client.post(pathOf('salesOrders'), body), 'OrderID') };
}

const ORDER_UPDATE_FIELDS = {
  orderDate: 'OrderDate',
  deliveryDate: 'DeliveryDate',
  paymentCondition: 'PaymentCondition',
  description: 'Description',
  yourRef: 'YourRef',
  remarks: 'Remarks',
} as const;

export async function updateSalesOrder(client: UpstreamClient, input: Record<string, unknown> & { orderId: string }): Promise<Json> {
  const current = await getOne(client, 'salesOrders', input.orderId, 'orderId');
  requireStatus(current, ORDER_EDITABLE, 'sales order', 'changed');
  const salesOrder = await changeAndRead(client, 'salesOrders', input.orderId, 'orderId', mapped(input, ORDER_UPDATE_FIELDS));
  return { before: before(current, fieldsSet(input, ORDER_UPDATE_FIELDS)), salesOrder };
}

// ---------------------------------------------------------------------------
// Quotations

const QUOTATION_DRAFT = { 20: 'draft' } as const;
const QUOTATION_EDITABLE = { 20: 'draft', 25: 'open' } as const;
const QUOTATION_DECIDABLE = { 20: 'draft', 25: 'open', 40: 'printed' } as const;

const QUOTATION_FIELDS = {
  orderAccountId: 'OrderAccount',
  quotationDate: 'QuotationDate',
  dueDate: 'DueDate',
  closingDate: 'ClosingDate',
  deliveryDate: 'DeliveryDate',
  currency: 'Currency',
  paymentCondition: 'PaymentCondition',
  description: 'Description',
  yourRef: 'YourRef',
  remarks: 'Remarks',
} as const;

export async function createQuotation(client: UpstreamClient, input: Record<string, unknown>): Promise<Json> {
  const body = { ...mapped(input, QUOTATION_FIELDS), QuotationLines: linesWith(input.lines, QUOTATION_LINE_FIELDS) };
  return { quotation: createdRecord(await client.post(pathOf('quotations'), body), 'QuotationID') };
}

const QUOTATION_UPDATE_FIELDS = {
  quotationDate: 'QuotationDate',
  dueDate: 'DueDate',
  closingDate: 'ClosingDate',
  deliveryDate: 'DeliveryDate',
  paymentCondition: 'PaymentCondition',
  description: 'Description',
  yourRef: 'YourRef',
  remarks: 'Remarks',
} as const;

export async function updateQuotation(client: UpstreamClient, input: Record<string, unknown> & { quotationId: string }): Promise<Json> {
  const current = await getOne(client, 'quotations', input.quotationId, 'quotationId');
  requireStatus(current, QUOTATION_EDITABLE, 'quotation', 'changed');
  const quotation = await changeAndRead(client, 'quotations', input.quotationId, 'quotationId', mapped(input, QUOTATION_UPDATE_FIELDS));
  return { before: before(current, fieldsSet(input, QUOTATION_UPDATE_FIELDS)), quotation };
}

export async function deleteQuotationDraft(client: UpstreamClient, input: { quotationId: string }): Promise<Json> {
  // Read right before the delete: only a draft, never one that was printed, sent or decided.
  const current = await getOne(client, 'quotations', input.quotationId, 'quotationId');
  requireStatus(current, QUOTATION_DRAFT, 'quotation', 'deleted');
  await client.delete(keyPath(pathOf('quotations'), input.quotationId, 'quotationId'));
  return { deleted: true, before: before(current, ['QuotationNumber', 'VersionNumber', 'Status', 'QuotationDate', 'Currency', 'AmountFC']) };
}

/** What accepting a quotation makes: nothing more, a sales order or a sales invoice. */
export const ACCEPT_ACTIONS = { none: 0, sales_order: 1, sales_invoice: 2 } as const;

/** The outcome texts of AcceptQuotation and RejectQuotation are Exact's: only whether each is there is given on. */
function outcome(answer: unknown): { succeeded: boolean } {
  const d = answer && typeof answer === 'object' ? ((answer as Json).d as Json | undefined) : undefined;
  if (!d || typeof d !== 'object') throw new UnexpectedAnswerError();
  const error = typeof d.ErrorMessage === 'string' && d.ErrorMessage.trim() !== '';
  return { succeeded: !error };
}

export async function acceptQuotation(
  client: UpstreamClient,
  input: { quotationId: string; action?: keyof typeof ACCEPT_ACTIONS; invoiceJournal?: string },
): Promise<Json> {
  const current = await getOne(client, 'quotations', input.quotationId, 'quotationId');
  requireStatus(current, QUOTATION_DECIDABLE, 'quotation', 'accepted');
  const answer = await client.post('/crm/AcceptQuotation', {
    QuotationID: input.quotationId.toLowerCase(),
    Action: ACCEPT_ACTIONS[input.action ?? 'none'],
    ...compact({ InvoiceJournal: input.invoiceJournal }),
  });
  const after = await getOne(client, 'quotations', input.quotationId, 'quotationId');
  return { ...outcome(answer), quotationId: input.quotationId.toLowerCase(), status: after.Status ?? null };
}

export async function rejectQuotation(client: UpstreamClient, input: { quotationId: string; reasonCodeId?: string }): Promise<Json> {
  const current = await getOne(client, 'quotations', input.quotationId, 'quotationId');
  requireStatus(current, QUOTATION_DECIDABLE, 'quotation', 'rejected');
  // No notification layout: Exact sends no e-mail.
  const answer = await client.post('/crm/RejectQuotation', {
    QuotationID: input.quotationId.toLowerCase(),
    ...compact({ ReasonCode: input.reasonCodeId?.toLowerCase() }),
  });
  const after = await getOne(client, 'quotations', input.quotationId, 'quotationId');
  return { ...outcome(answer), quotationId: input.quotationId.toLowerCase(), status: after.Status ?? null };
}

// ---------------------------------------------------------------------------
// General journal entries

export async function createGeneralJournalEntry(
  client: UpstreamClient,
  input: {
    journalCode: string;
    date: string;
    financialYear?: number;
    financialPeriod?: number;
    currency?: string;
    lines: Array<Record<string, unknown>>;
  },
): Promise<Json> {
  const body = {
    ...compact({
      JournalCode: input.journalCode,
      FinancialYear: input.financialYear,
      FinancialPeriod: input.financialPeriod,
      Currency: input.currency,
    }),
    GeneralJournalEntryLines: input.lines.map(line => ({
      Date: input.date,
      ...mapped(line, {
        glAccountId: 'GLAccount',
        amount: 'AmountFC',
        accountId: 'Account',
        description: 'Description',
        vatCode: 'VATCode',
        quantity: 'Quantity',
        projectId: 'Project',
        costCenter: 'CostCenter',
        costUnit: 'CostUnit',
        notes: 'Notes',
      }),
    })),
  };
  return { generalJournalEntry: createdRecord(await client.post(pathOf('generalJournalEntries'), body), 'EntryID') };
}

// ---------------------------------------------------------------------------
// Items

const ITEM_FIELDS = {
  code: 'Code',
  description: 'Description',
  extraDescription: 'ExtraDescription',
  isSalesItem: 'IsSalesItem',
  isPurchaseItem: 'IsPurchaseItem',
  isStockItem: 'IsStockItem',
  unit: 'Unit',
  salesVatCode: 'SalesVatCode',
  barcode: 'Barcode',
  itemGroupId: 'ItemGroup',
  glRevenueId: 'GLRevenue',
  glCostsId: 'GLCosts',
  costPriceNew: 'CostPriceNew',
  startDate: 'StartDate',
  endDate: 'EndDate',
  notes: 'Notes',
} as const;

export async function createItem(client: UpstreamClient, input: Record<string, unknown>): Promise<Json> {
  return { item: createdRecord(await client.post(pathOf('items'), mapped(input, ITEM_FIELDS)), 'ID') };
}

export async function updateItem(client: UpstreamClient, input: Record<string, unknown> & { itemId: string }): Promise<Json> {
  const current = await getOne(client, 'items', input.itemId, 'itemId');
  const item = await changeAndRead(client, 'items', input.itemId, 'itemId', mapped(input, ITEM_FIELDS));
  return { before: before(current, fieldsSet(input, ITEM_FIELDS)), item };
}

// ---------------------------------------------------------------------------
// Projects

const PROJECT_FIELDS = {
  code: 'Code',
  description: 'Description',
  type: 'Type',
  accountId: 'Account',
  managerId: 'Manager',
  classificationId: 'Classification',
  startDate: 'StartDate',
  endDate: 'EndDate',
  budgetedAmount: 'BudgetedAmount',
  budgetedCosts: 'BudgetedCosts',
  budgetedRevenue: 'BudgetedRevenue',
  salesTimeQuantity: 'SalesTimeQuantity',
  customerPOnumber: 'CustomerPOnumber',
  paymentCondition: 'PaymentCondition',
  blockEntry: 'BlockEntry',
  blockInvoicing: 'BlockInvoicing',
  notes: 'Notes',
} as const;

export async function createProject(client: UpstreamClient, input: Record<string, unknown>): Promise<Json> {
  return { project: createdRecord(await client.post(pathOf('projects'), mapped(input, PROJECT_FIELDS)), 'ID') };
}

export async function updateProject(client: UpstreamClient, input: Record<string, unknown> & { projectId: string }): Promise<Json> {
  const current = await getOne(client, 'projects', input.projectId, 'projectId');
  const project = await changeAndRead(client, 'projects', input.projectId, 'projectId', mapped(input, PROJECT_FIELDS));
  return { before: before(current, fieldsSet(input, PROJECT_FIELDS)), project };
}

// ---------------------------------------------------------------------------
// Time entries

/** A time entry that is not submitted or final: it can be changed or deleted. */
const TIME_EDITABLE = { 1: 'draft', 2: 'rejected' } as const;
// A rejected entry has been through approval and has history: only a draft is deleted.
const TIME_DELETABLE = { 1: 'draft' } as const;
export const HOUR_STATUS = { draft: 1, submitted: 10 } as const;

const TIME_FIELDS = {
  itemId: 'Item',
  quantity: 'Quantity',
  date: 'Date',
  accountId: 'Account',
  projectId: 'Project',
  employeeId: 'Employee',
  activityId: 'Activity',
  notes: 'Notes',
} as const;

function timeBody(input: Record<string, unknown>): Json {
  const status = input.status as keyof typeof HOUR_STATUS | undefined;
  return { ...mapped(input, TIME_FIELDS), ...compact({ HourStatus: status === undefined ? undefined : HOUR_STATUS[status] }) };
}

export async function createTimeTransaction(client: UpstreamClient, input: Record<string, unknown>): Promise<Json> {
  return { timeTransaction: createdRecord(await client.post(pathOf('timeTransactions'), timeBody(input)), 'ID') };
}

export async function updateTimeTransaction(
  client: UpstreamClient,
  input: Record<string, unknown> & { timeTransactionId: string },
): Promise<Json> {
  const current = await getOne(client, 'timeTransactions', input.timeTransactionId, 'timeTransactionId');
  requireStatus(current, TIME_EDITABLE, 'time entry', 'changed', 'HourStatus');
  const keys = [...fieldsSet(input, TIME_FIELDS), ...(input.status === undefined ? [] : ['HourStatus'])];
  const timeTransaction = await changeAndRead(client, 'timeTransactions', input.timeTransactionId, 'timeTransactionId', timeBody(input));
  return { before: before(current, keys), timeTransaction };
}

export async function deleteTimeTransactionDraft(client: UpstreamClient, input: { timeTransactionId: string }): Promise<Json> {
  // Read right before the delete: only a draft or a rejected entry, never one submitted or final.
  const current = await getOne(client, 'timeTransactions', input.timeTransactionId, 'timeTransactionId');
  requireStatus(current, TIME_DELETABLE, 'time entry', 'deleted', 'HourStatus');
  await client.delete(keyPath(pathOf('timeTransactions'), input.timeTransactionId, 'timeTransactionId'));
  return { deleted: true, before: before(current, ['Date', 'Quantity', 'HourStatus', 'Project', 'Item']) };
}

// ---------------------------------------------------------------------------
// Documents and attachments

const DOCUMENT_FIELDS = {
  subject: 'Subject',
  type: 'Type',
  documentDate: 'DocumentDate',
  accountId: 'Account',
  contactId: 'Contact',
  projectId: 'Project',
  body: 'Body',
} as const;

export async function createDocument(client: UpstreamClient, input: Record<string, unknown>): Promise<Json> {
  return { document: createdRecord(await client.post(pathOf('documents'), mapped(input, DOCUMENT_FIELDS)), 'ID') };
}

/** The file types a file may be attached as, with the extensions that go with each. */
export const ATTACHMENT_EXTENSIONS = ['pdf', 'png', 'jpg', 'jpeg', 'gif', 'tif', 'tiff', 'txt', 'csv', 'xml', 'xlsx', 'docx'] as const;

/** Standard base64 (with padding), decoded strictly: anything that does not encode back to the same text is refused. */
export function decodeBase64(value: string): Uint8Array | undefined {
  const text = value.replace(/\s+/g, '');
  if (text.length === 0 || text.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(text)) return undefined;
  const bytes = Buffer.from(text, 'base64');
  return bytes.toString('base64') === text ? new Uint8Array(bytes) : undefined;
}

export async function attachFile(
  client: UpstreamClient,
  input: { documentId: string; fileName: string; contentBase64: string },
): Promise<Json> {
  const bytes = decodeBase64(input.contentBase64);
  if (!bytes) throw new Error('contentBase64 is not valid base64. Nothing was sent.');
  const extension = input.fileName.split('.').pop()?.toLowerCase() ?? '';
  if (!(ATTACHMENT_EXTENSIONS as readonly string[]).includes(extension)) {
    throw new Error(`The file name must end in one of ${ATTACHMENT_EXTENSIONS.join(', ')}. Nothing was sent.`);
  }
  // The document must exist in this administration before a file is put on it.
  await getOne(client, 'documents', input.documentId, 'documentId');
  const answer = await client.post(pathOf('documentAttachments'), {
    Document: input.documentId.toLowerCase(),
    FileName: input.fileName,
    Attachment: Buffer.from(bytes).toString('base64'),
  });
  const attachment = createdRecord(answer, 'ID');
  // The file itself is not given back; only what names it.
  return { attachment: { ID: attachment.ID, Document: attachment.Document ?? null, FileName: attachment.FileName ?? null, FileSize: attachment.FileSize ?? null } };
}

// ---------------------------------------------------------------------------
// Payments registered in the books

/** Which open item a payment settles: what a customer owes (a receivable) or what is owed to a supplier (a payable). */
export const OPEN_ITEM_KINDS = { receivable: 'receivables', payable: 'payments' } as const satisfies Record<string, CollectionName>;
export type OpenItemKind = keyof typeof OPEN_ITEM_KINDS;

/** An open item that is still open: not selected for collection or payment, not processed, not matched. */
const OPEN_ITEM_OPEN = { 20: 'open' } as const;

/** The journal types a payment is entered in, with the collection the entry goes to. */
const PAYMENT_JOURNALS: Readonly<Record<number, { path: string; lines: string }>> = {
  10: { path: '/financialtransaction/CashEntries', lines: 'CashEntryLines' },
  12: { path: '/financialtransaction/BankEntries', lines: 'BankEntryLines' },
};

const CURRENCY_CODE = /^[A-Z]{3}$/;

/**
 * Register in the books that an open invoice was paid (Exact's BankEntries or
 * CashEntries, after its reference): one entry line in a bank or cash journal
 * on the relation and the receivables or payables account of the open item,
 * with the invoice number in OurRef, so Exact can match it to the invoice.
 *
 * It records a payment that has happened; it moves no money. The relation,
 * the account and the currency come from the open item in Exact, never from
 * the input, and no bank account or receiver can be given. The open item is
 * read right before the entry and must be open (status 20); the amount is at
 * most what is open. A receivable is money in (a positive line), a payable
 * money out (a negative line). The entry is sent once and never again.
 */
export async function registerPayment(
  client: UpstreamClient,
  input: { kind: OpenItemKind; openItemId: string; journalCode: string; date: string; amount?: number; description?: string },
): Promise<Json> {
  const collection = OPEN_ITEM_KINDS[input.kind];
  const item = await getOne(client, collection, input.openItemId, 'openItemId');
  requireStatus(item, OPEN_ITEM_OPEN, input.kind, 'registered as paid');
  if (item.IsFullyPaid === true) throw new Error(`Refused: the ${input.kind} is already fully paid. Nothing was changed.`);
  if (!isGuid(item.Account) || !isGuid(item.GLAccount) || typeof item.AmountFC !== 'number' || !Number.isFinite(item.AmountFC)) {
    throw new UnexpectedAnswerError();
  }
  const openCents = Math.abs(Math.round(item.AmountFC * 100));
  if (openCents === 0) throw new Error(`Refused: nothing is open on the ${input.kind}. Nothing was changed.`);
  const cents = input.amount === undefined ? openCents : Math.round(input.amount * 100);
  if (cents <= 0) throw new Error('Refused: the amount must be more than 0. Nothing was changed.');
  if (cents > openCents) throw new Error(`Refused: the amount is more than what is open on the ${input.kind}. Nothing was changed.`);

  const { rows } = await listPage(client, 'journals', [eqText('Code', input.journalCode)]);
  const journal = rows.find(row => row.Code === input.journalCode);
  const type = journal && typeof journal.Type === 'number' ? journal.Type : undefined;
  const target = type === undefined ? undefined : PAYMENT_JOURNALS[type];
  if (!target) throw new Error('Refused: the journal is not a bank or cash journal of this administration (list_journals, type 10 or 12). Nothing was changed.');

  const currency = typeof item.Currency === 'string' && CURRENCY_CODE.test(item.Currency) ? item.Currency : undefined;
  const signed = (input.kind === 'receivable' ? cents : -cents) / 100;
  const invoiceNumber = typeof item.InvoiceNumber === 'number' && Number.isSafeInteger(item.InvoiceNumber) ? item.InvoiceNumber : undefined;
  const body = {
    JournalCode: input.journalCode,
    ...compact({ Currency: currency }),
    [target.lines]: [
      {
        Date: input.date,
        Account: item.Account.toLowerCase(),
        GLAccount: item.GLAccount.toLowerCase(),
        AmountFC: signed,
        ...compact({ OurRef: invoiceNumber, Description: input.description }),
      },
    ],
  };
  const entry = createdRecord(await client.post(target.path, body), 'EntryID');
  // The entry is made: a failed read afterwards does not undo it, so the status is then unknown, never an error.
  let status: unknown = null;
  try {
    status = (await getOne(client, collection, input.openItemId, 'openItemId')).Status ?? null;
  } catch {
    status = null;
  }
  return {
    registered: true,
    kind: input.kind,
    openItemId: input.openItemId.toLowerCase(),
    invoiceNumber: invoiceNumber ?? null,
    entryId: entry.EntryID,
    entryNumber: entry.EntryNumber ?? null,
    journalCode: input.journalCode,
    date: input.date,
    amount: cents / 100,
    currency: currency ?? null,
    openItemStatusAfter: status,
  };
}

// ---------------------------------------------------------------------------
// Lines of a sales invoice, a sales order or a quotation (issue #6)

/**
 * What a line change touches: the lines' collection, the field that ties a
 * line to its document, the document's own collection, the statuses the
 * document must have, and the fields a line takes.
 */
interface LineTarget {
  readonly what: string;
  readonly lines: CollectionName;
  readonly parentField: string;
  readonly parent: CollectionName;
  readonly parentIdName: string;
  readonly editable: Readonly<Record<number, string>>;
  readonly statusField?: string;
  readonly fields: Readonly<Record<string, string>>;
  /** Fields of a line that say it was delivered, received or invoiced, wholly or in part. */
  readonly historyFields?: readonly string[];
}

export const LINE_TARGETS = {
  sales_invoice: {
    what: 'sales invoice',
    lines: 'salesInvoiceLines',
    parentField: 'InvoiceID',
    parent: 'salesInvoices',
    parentIdName: 'invoiceId',
    editable: INVOICE_UNPROCESSED,
    fields: INVOICE_LINE_FIELDS,
  },
  sales_order: {
    what: 'sales order',
    lines: 'salesOrderLines',
    parentField: 'OrderID',
    parent: 'salesOrders',
    parentIdName: 'orderId',
    editable: ORDER_EDITABLE,
    fields: ORDER_LINE_FIELDS,
    historyFields: ['QuantityDelivered', 'QuantityInvoiced'],
  },
  quotation: {
    what: 'quotation',
    lines: 'quotationLines',
    parentField: 'QuotationID',
    parent: 'quotations',
    parentIdName: 'quotationId',
    editable: QUOTATION_EDITABLE,
    fields: QUOTATION_LINE_FIELDS,
  },
} as const satisfies Record<string, LineTarget>;

export type LineTargetName = keyof typeof LINE_TARGETS;

const nonZero = (value: unknown): boolean => typeof value === 'number' && Number.isFinite(value) && value !== 0;

async function linesOfParent(client: UpstreamClient, target: LineTarget, parentId: string): Promise<Json[]> {
  const rows: Json[] = [];
  let pageToken: string | undefined;
  for (let page = 0; page < 10; page += 1) {
    const answer = await listPage(client, target.lines, [eqGuid(target.parentField, parentId)], { pageToken });
    rows.push(...answer.rows);
    if (!answer.nextPageToken) break;
    pageToken = answer.nextPageToken;
  }
  return rows;
}

/**
 * Add, change and remove lines of one document that is still open for
 * changes, in that order. The document is read first and its status checked;
 * every line named by update or remove must belong to it, and a line with
 * history (delivered, received or invoiced) is refused. Each change is sent
 * once. When one fails, what was done before it stays done and the error says
 * so; nothing after it is sent.
 */
async function changeLinesOf(
  client: UpstreamClient,
  target: LineTarget,
  input: {
    parentId: string;
    add?: Array<Record<string, unknown>>;
    update?: Array<Record<string, unknown> & { lineId: string }>;
    remove?: string[];
  },
): Promise<Json> {
  const parent = await getOne(client, target.parent, input.parentId, target.parentIdName);
  requireStatus(parent, target.editable, target.what, 'changed', target.statusField);
  const lines = await linesOfParent(client, target, input.parentId);
  const byId = new Map(lines.map(line => [String(line.ID).toLowerCase(), line]));
  const named = [...(input.update ?? []).map(line => line.lineId), ...(input.remove ?? [])].map(id => id.toLowerCase());
  if (new Set(named).size !== named.length) throw new Error('Refused: a line is named twice. Nothing was changed.');
  for (const id of named) {
    const line = byId.get(id);
    if (!line) throw new Error(`Refused: line ${id} is not a line of this ${target.what}. Nothing was changed.`);
    if ((target.historyFields ?? []).some(field => nonZero(line[field]))) {
      throw new Error(`Refused: line ${id} was delivered, received or invoiced, wholly or in part. Nothing was changed.`);
    }
  }
  const removing = new Set((input.remove ?? []).map(id => id.toLowerCase()));
  if ((input.add?.length ?? 0) === 0 && removing.size > 0 && lines.every(line => removing.has(String(line.ID).toLowerCase()))) {
    throw new Error(`Refused: a ${target.what} keeps at least one line. Nothing was changed.`);
  }

  const done: string[] = [];
  const step = async (label: string, work: () => Promise<unknown>) => {
    try {
      await work();
      done.push(label);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      const earlier = done.length === 0 ? 'Nothing was changed before it.' : `Done before it: ${done.join(', ')}.`;
      throw new Error(`${reason} The ${label} may or may not have been made. ${earlier} Nothing after it was sent.`);
    }
  };
  const lineKey = (id: string) => keyPath(pathOf(target.lines), id, 'lineId');
  for (const [index, line] of (input.add ?? []).entries()) {
    await step(`new line ${index + 1}`, () =>
      client.post(pathOf(target.lines), { [target.parentField]: input.parentId.toLowerCase(), ...mapped(line, target.fields) }),
    );
  }
  for (const line of input.update ?? []) {
    const { lineId, ...fields } = line;
    await step(`change of line ${lineId.toLowerCase()}`, () => client.put(lineKey(lineId), mapped(fields, target.fields)));
  }
  for (const id of input.remove ?? []) {
    await step(`removal of line ${id.toLowerCase()}`, async () => {
      // Read right before each delete: the document must still be open for changes, and the line still on it and
      // without history (delivered, received or invoiced). The checks above were made before the earlier changes.
      const now = await getOne(client, target.parent, input.parentId, target.parentIdName);
      requireStatus(now, target.editable, target.what, 'changed', target.statusField);
      const line = await getOne(client, target.lines, id, 'lineId');
      if (String(line[target.parentField] ?? '').toLowerCase() !== input.parentId.toLowerCase()) {
        throw new Error(`Refused: line ${id.toLowerCase()} is not a line of this ${target.what}.`);
      }
      if ((target.historyFields ?? []).some(field => nonZero(line[field]))) {
        throw new Error(`Refused: line ${id.toLowerCase()} was delivered, received or invoiced, wholly or in part.`);
      }
      return client.delete(lineKey(id));
    });
  }
  const after = await getOne(client, target.parent, input.parentId, target.parentIdName);
  return {
    [target.parentIdName]: input.parentId.toLowerCase(),
    added: input.add?.length ?? 0,
    changed: input.update?.length ?? 0,
    removed: input.remove?.length ?? 0,
    status: after[target.statusField ?? 'Status'] ?? null,
    amount: after.AmountFC ?? null,
    currency: after.Currency ?? null,
    lines: await linesOfParent(client, target, input.parentId),
  };
}

export async function changeLines(
  client: UpstreamClient,
  targetName: LineTargetName,
  input: { parentId: string; add?: Array<Record<string, unknown>>; update?: Array<Record<string, unknown> & { lineId: string }>; remove?: string[] },
): Promise<Json> {
  return changeLinesOf(client, LINE_TARGETS[targetName], input);
}

// ---------------------------------------------------------------------------
// Purchase orders (issue #7)

/** A purchase order nothing has happened to yet: open, nothing received or invoiced. */
const PURCHASE_ORDER_OPEN = { 10: 'open' } as const;
/** A purchase order that is open or partly received: header fields may still change. */
const PURCHASE_ORDER_EDITABLE = { 10: 'open', 20: 'partial' } as const;

const PURCHASE_ORDER_FIELDS = {
  supplierId: 'Supplier',
  orderDate: 'OrderDate',
  receiptDate: 'ReceiptDate',
  currency: 'Currency',
  paymentCondition: 'PaymentCondition',
  description: 'Description',
  yourRef: 'YourRef',
  remarks: 'Remarks',
  warehouseId: 'Warehouse',
  documentId: 'Document',
} as const;

const PURCHASE_ORDER_UPDATE_FIELDS = {
  orderDate: 'OrderDate',
  receiptDate: 'ReceiptDate',
  paymentCondition: 'PaymentCondition',
  description: 'Description',
  yourRef: 'YourRef',
  remarks: 'Remarks',
} as const;

const PURCHASE_ORDER_LINE_FIELDS = {
  itemId: 'Item',
  quantity: 'QuantityInPurchaseUnits',
  description: 'Description',
  netPrice: 'NetPrice',
  unitPrice: 'UnitPrice',
  discount: 'Discount',
  vatCode: 'VATCode',
  receiptDate: 'ReceiptDate',
  projectId: 'Project',
  costCenter: 'CostCenter',
  costUnit: 'CostUnit',
  notes: 'Notes',
} as const;

export async function createPurchaseOrder(client: UpstreamClient, input: Record<string, unknown>): Promise<Json> {
  const body = { ...mapped(input, PURCHASE_ORDER_FIELDS), PurchaseOrderLines: linesWith(input.lines, PURCHASE_ORDER_LINE_FIELDS) };
  return { purchaseOrder: createdRecord(await client.post(pathOf('purchaseOrders'), body), 'PurchaseOrderID') };
}

export async function updatePurchaseOrder(client: UpstreamClient, input: Record<string, unknown> & { purchaseOrderId: string }): Promise<Json> {
  const current = await getOne(client, 'purchaseOrders', input.purchaseOrderId, 'purchaseOrderId');
  requireStatus(current, PURCHASE_ORDER_EDITABLE, 'purchase order', 'changed', 'OrderStatus');
  const purchaseOrder = await changeAndRead(client, 'purchaseOrders', input.purchaseOrderId, 'purchaseOrderId', mapped(input, PURCHASE_ORDER_UPDATE_FIELDS));
  return { before: before(current, fieldsSet(input, PURCHASE_ORDER_UPDATE_FIELDS)), purchaseOrder };
}

/**
 * Change or remove lines of a purchase order that is open (status 10); a line
 * that was received or invoiced, wholly or in part, is refused. Exact takes
 * no new line on its own (lines are posted with the order), so a new line
 * goes on a new order.
 */
export async function changePurchaseOrderLines(
  client: UpstreamClient,
  input: { purchaseOrderId: string; update?: Array<Record<string, unknown> & { lineId: string }>; remove?: string[] },
): Promise<Json> {
  const { purchaseOrderId, ...rest } = input;
  return changeLinesOf(
    client,
    {
      what: 'purchase order',
      lines: 'purchaseOrderLines',
      parentField: 'PurchaseOrderID',
      parent: 'purchaseOrders',
      parentIdName: 'purchaseOrderId',
      editable: PURCHASE_ORDER_OPEN,
      statusField: 'OrderStatus',
      fields: PURCHASE_ORDER_LINE_FIELDS,
      historyFields: ['ReceivedQuantity', 'InvoicedQuantity'],
    },
    { parentId: purchaseOrderId, ...rest },
  );
}

// ---------------------------------------------------------------------------
// Bank and cash entries (issue #8)

const BANK_LINE_FIELDS = {
  date: 'Date',
  glAccountId: 'GLAccount',
  amount: 'AmountFC',
  accountId: 'Account',
  description: 'Description',
  ourRef: 'OurRef',
  vatCode: 'VATCode',
  projectId: 'Project',
  costCenter: 'CostCenter',
  costUnit: 'CostUnit',
  documentId: 'Document',
  notes: 'Notes',
} as const;

/**
 * Book a bank or cash statement (BankEntries or CashEntries, after Exact's
 * reference): the journal decides which, read right before. When an opening
 * and a closing balance are given, the opening balance plus the lines must
 * make the closing balance, to the cent. No bank account number is taken or
 * sent; the lines name general ledger accounts and relations only. It books
 * what happened on the account and moves no money. Sent once.
 */
export async function createBankEntry(
  client: UpstreamClient,
  input: {
    journalCode: string;
    openingBalance?: number;
    closingBalance?: number;
    currency?: string;
    financialYear?: number;
    financialPeriod?: number;
    lines: Array<Record<string, unknown> & { amount: number }>;
  },
): Promise<Json> {
  if ((input.openingBalance === undefined) !== (input.closingBalance === undefined)) {
    throw new Error('Refused: give both openingBalance and closingBalance, or neither. Nothing was sent.');
  }
  if (input.openingBalance !== undefined && input.closingBalance !== undefined) {
    const sum = input.lines.reduce((total, line) => total + Math.round(line.amount * 100), 0);
    if (Math.round(input.openingBalance * 100) + sum !== Math.round(input.closingBalance * 100)) {
      throw new Error('Refused: the opening balance plus the lines does not make the closing balance. Nothing was sent.');
    }
  }
  const { rows } = await listPage(client, 'journals', [eqText('Code', input.journalCode)]);
  const journal = rows.find(row => row.Code === input.journalCode);
  const type = journal && typeof journal.Type === 'number' ? journal.Type : undefined;
  const target = type === undefined ? undefined : PAYMENT_JOURNALS[type];
  if (!target) throw new Error('Refused: the journal is not a bank or cash journal of this administration (list_journals, type 10 or 12). Nothing was sent.');
  const body = {
    JournalCode: input.journalCode,
    ...compact({
      Currency: input.currency,
      FinancialYear: input.financialYear,
      FinancialPeriod: input.financialPeriod,
      OpeningBalanceFC: input.openingBalance,
      ClosingBalanceFC: input.closingBalance,
    }),
    [target.lines]: input.lines.map(line => mapped(line, BANK_LINE_FIELDS)),
  };
  const entry = createdRecord(await client.post(target.path, body), 'EntryID');
  return { kind: type === 12 ? 'bank' : 'cash', entry };
}

// ---------------------------------------------------------------------------
// Sales item prices (issue #11)

const PRICE_FIELDS = {
  itemId: 'Item',
  accountId: 'Account',
  projectId: 'Project',
  currency: 'Currency',
  price: 'Price',
  quantity: 'Quantity',
  unit: 'Unit',
  startDate: 'StartDate',
  endDate: 'EndDate',
} as const;

const PRICE_UPDATE_FIELDS = { price: 'Price', quantity: 'Quantity', startDate: 'StartDate', endDate: 'EndDate' } as const;

export async function createSalesItemPrice(client: UpstreamClient, input: Record<string, unknown>): Promise<Json> {
  return { salesItemPrice: createdRecord(await client.post(pathOf('salesItemPrices'), mapped(input, PRICE_FIELDS)), 'ID') };
}

export async function updateSalesItemPrice(client: UpstreamClient, input: Record<string, unknown> & { priceId: string }): Promise<Json> {
  const current = await getOne(client, 'salesItemPrices', input.priceId, 'priceId');
  const salesItemPrice = await changeAndRead(client, 'salesItemPrices', input.priceId, 'priceId', mapped(input, PRICE_UPDATE_FIELDS));
  return { before: before(current, fieldsSet(input, PRICE_UPDATE_FIELDS)), salesItemPrice };
}

// ---------------------------------------------------------------------------
// Variable payroll entries (issue #11)

/**
 * The kinds of variable payroll entry the tools write (Type in Exact's
 * VariableMutations): days and hours worked, ill and on leave. Type 7, a
 * payroll component such as a bonus or an allowance, sets an amount paid to a
 * person and is never written or changed here.
 */
export const VARIABLE_MUTATION_TYPES = {
  days_worked: 1,
  hours_worked: 2,
  days_ill: 3,
  hours_ill: 4,
  days_leave: 5,
  hours_leave: 6,
  days_care_leave: 8,
  hours_care_leave: 9,
  days_extended_partner_leave: 10,
  hours_extended_partner_leave: 11,
  days_unpaid_leave: 12,
  hours_unpaid_leave: 13,
  days_paid_parental_leave: 14,
  hours_paid_parental_leave: 15,
  average_days_worked: 16,
  average_hours_worked: 17,
  days_unpaid_parental_leave: 18,
  hours_unpaid_parental_leave: 19,
  days_maternity_leave: 20,
  hours_maternity_leave: 21,
} as const;

export type VariableMutationType = keyof typeof VARIABLE_MUTATION_TYPES;

const WRITABLE_MUTATION_TYPES: ReadonlySet<number> = new Set(Object.values(VARIABLE_MUTATION_TYPES));

/** The employee's number (EmployeeHID) from the employee record in this administration: never from the input. */
async function employeeNumber(client: UpstreamClient, employeeId: string): Promise<number> {
  const employee = await getOne(client, 'employees', employeeId, 'employeeId');
  const hid = employee.EmployeeHID ?? employee.HID;
  if (typeof hid !== 'number' || !Number.isSafeInteger(hid)) throw new UnexpectedAnswerError();
  return hid;
}

export async function createVariableMutation(
  client: UpstreamClient,
  input: { employeeId: string; payrollYear: number; payrollPeriod: number; type: VariableMutationType; value: number; description?: string; notes?: string },
): Promise<Json> {
  const body = {
    EmployeeID: input.employeeId.toLowerCase(),
    EmployeeHID: await employeeNumber(client, input.employeeId),
    PayrollYear: input.payrollYear,
    PayrollPeriod: input.payrollPeriod,
    Type: VARIABLE_MUTATION_TYPES[input.type],
    Value: input.value,
    ...compact({ Description: input.description, Notes: input.notes }),
  };
  return { variableMutation: createdRecord(await client.post(pathOf('variableMutations'), body), 'ID') };
}

export async function updateVariableMutation(
  client: UpstreamClient,
  input: { mutationId: string; value?: number; description?: string; notes?: string },
): Promise<Json> {
  const current = await getOne(client, 'variableMutations', input.mutationId, 'mutationId');
  if (typeof current.Type !== 'number' || !WRITABLE_MUTATION_TYPES.has(current.Type)) {
    throw new Error('Refused: only entries of days or hours worked, ill or on leave are changed here, never a payroll component. Nothing was changed.');
  }
  const map = { value: 'Value', description: 'Description', notes: 'Notes' } as const;
  const variableMutation = await changeAndRead(client, 'variableMutations', input.mutationId, 'mutationId', mapped(input, map));
  return { before: before(current, fieldsSet(input, map)), variableMutation };
}

// ---------------------------------------------------------------------------
// The content of an attached file (issue #11)

/** The largest file the tool fetches; a larger one is refused before it is fetched. */
export const MAX_ATTACHMENT_BYTES = 5 * 1024 * 1024;

/**
 * The content of one file attached to a document in this administration, as
 * base64: the attachment record is read first (it must exist in this
 * division, and its size must be within the limit), then the file is fetched
 * from Exact's own download address for that attachment, which the client
 * builds itself. Nothing is kept.
 */
export async function getAttachmentFile(client: UpstreamClient, input: { attachmentId: string }): Promise<Json> {
  const attachment = await getOne(client, 'documentAttachments', input.attachmentId, 'attachmentId');
  const declared = typeof attachment.FileSize === 'number' ? attachment.FileSize : undefined;
  if (declared !== undefined && declared > MAX_ATTACHMENT_BYTES) {
    throw new Error(`Refused: the file is larger than ${MAX_ATTACHMENT_BYTES / 1024 / 1024} MB. Open it in Exact Online. Nothing was fetched.`);
  }
  const file = await client.downloadAttachment(input.attachmentId, MAX_ATTACHMENT_BYTES);
  return {
    attachmentId: input.attachmentId.toLowerCase(),
    documentId: isGuid(attachment.Document) ? attachment.Document.toLowerCase() : null,
    fileName: typeof attachment.FileName === 'string' ? attachment.FileName : null,
    contentType: file.contentType,
    size: file.bytes.byteLength,
    contentBase64: Buffer.from(file.bytes).toString('base64'),
  };
}
