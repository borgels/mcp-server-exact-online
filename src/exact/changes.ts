import type { UpstreamClient } from './client.js';
import { createdRecord, getOne, keyPath, pathOf, UnexpectedAnswerError, type CollectionName, type Json } from './resources.js';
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
