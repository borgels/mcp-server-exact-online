import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { createHmac, createHash } from 'node:crypto';
import { z } from 'zod/v4';
import {
  DELETE_TOOL_ANNOTATIONS,
  READ_TOOL_ANNOTATIONS,
  UNTRUSTED_CONTENT_NOTE,
  UNTRUSTED_RESULT_NOTE,
  WRITE_TOOL_ANNOTATIONS,
} from '../exact/annotations.js';
import { assertAuditLogWritable, auditTarget, newRequestId, writeAuditEvent } from '../exact/audit.js';
import { readOnlyClient, type UpstreamClient } from '../exact/client.js';
import { formatUnknownError, redactDeep, type SecretRedactor } from '../errors.js';
import { withheldResult } from '../fallbacks.js';
import { leaksSecret } from '../key-admission.js';
import {
  checkConnection,
  dateFrom,
  dateTo,
  eqBool,
  eqGuid,
  eqNumber,
  eqText,
  getDivision,
  getOne,
  linesOf,
  listAs,
  PAGE_TOKEN,
  search,
  type CollectionName,
  type Condition,
  type Json,
} from '../exact/resources.js';
import {
  ACCEPT_ACTIONS,
  ACCOUNT_STATUS,
  acceptQuotation,
  changeLines,
  changePurchaseOrderLines,
  createAccount,
  createBankEntry,
  createPurchaseOrder,
  createSalesItemPrice,
  createVariableMutation,
  updatePurchaseOrder,
  updateSalesItemPrice,
  updateVariableMutation,
  VARIABLE_MUTATION_TYPES,
  type VariableMutationType,
  createContact,
  createDocument,
  createGeneralJournalEntry,
  createItem,
  createProject,
  createPurchaseEntry,
  createQuotation,
  createSalesEntry,
  createSalesInvoice,
  createSalesOrder,
  createTimeTransaction,
  deleteQuotationDraft,
  deleteSalesInvoiceDraft,
  deleteTimeTransactionDraft,
  HOUR_STATUS,
  OPEN_ITEM_KINDS,
  processSalesInvoice,
  registerPayment,
  rejectQuotation,
  updateAccount,
  updateContact,
  updateItem,
  updateProject,
  updateQuotation,
  updateSalesInvoice,
  updateSalesOrder,
  updateTimeTransaction,
} from '../exact/changes.js';
import {
  checkInputPolicy,
  checkToolPolicy,
  currentInstancePolicy,
  isToolDisabled,
  redactInScope,
  runInCallScope,
  validatePolicyConfig,
} from '../exact/policy.js';
import { ISO_COUNTRY_CODES, titled } from '../exact/field-titles.js';
import {
  ATTACHMENT_EXTENSIONS,
  ATTACHMENT_FILE_TYPES,
  ATTACHMENT_MAX_BASE64,
  ATTACHMENT_MAX_BYTES,
  attachFile,
  getAttachmentFile,
  MAX_ATTACHMENT_BYTES,
  openAttachmentFile,
  type OpenedUpstreamFile,
} from '../exact/files.js';
import { agingReport, reportingBalanceReport, trialBalanceReport } from '../exact/reports.js';
import {
  agedPayablesShape,
  agedReceivablesShape,
  balanceSheetShape,
  customerOverview,
  customerOverviewShape,
  cashPosition,
  cashPositionShape,
  debtorFollowUp,
  debtorFollowUpShape,
  financialOverview,
  financialOverviewShape,
  profitAndLossShape,
  projectOverview,
  projectOverviewShape,
  trialBalanceShape,
} from '../exact/overviews.js';
import { daysBetween, GUID_PATTERN, isGuid, isIsoDate } from '../exact/values.js';

type ToolAnnotations = typeof READ_TOOL_ANNOTATIONS | typeof WRITE_TOOL_ANNOTATIONS | typeof DELETE_TOOL_ANNOTATIONS;

/**
 * One upstream request a tool may make: `read` or `write`, the HTTP method
 * and the path template relative to the base URL (`{name}` marks a
 * caller-supplied segment, `{division}` the instance's own division, which no
 * input can set). Published in the gateway tool catalog so a host can see
 * what each tool touches; keep it in step with the handler.
 */
export interface UpstreamOperation {
  access: 'read' | 'write';
  method: 'GET' | 'POST' | 'PUT' | 'DELETE';
  path: string;
}

/** A client that carries the redactor of its instance (ExactClient does). */
export interface RedactingClient extends UpstreamClient {
  readonly redactor: SecretRedactor;
}

/**
 * What a write tool does. `process` books a sales invoice (and e-mails it to
 * the customer's own address when asked); `book` enters a sales, purchase or
 * general journal entry; `register` records in the books that an open invoice
 * was paid. None moves money.
 */
export type ExactChangeAction = 'create' | 'update' | 'delete' | 'process' | 'book' | 'register' | 'accept' | 'reject' | 'attach';

/** The kind of record a write tool touches. */
export type ExactChangeRecord =
  | 'account'
  | 'contact'
  | 'sales_invoice'
  | 'sales_entry'
  | 'purchase_entry'
  | 'sales_order'
  | 'quotation'
  | 'general_journal_entry'
  | 'item'
  | 'project'
  | 'time_transaction'
  | 'document'
  | 'attachment'
  | 'payment'
  | 'purchase_order'
  | 'bank_entry'
  | 'sales_item_price'
  | 'variable_mutation';

/**
 * The type a logged value must have; anything else is left out of the values.
 *   guid      an Exact GUID, in clear
 *   date      a date YYYY-MM-DD, in clear
 *   number    a whole number (a type, a year, a period), in clear
 *   code      a code from the administration's own lists (a journal, a VAT code), in clear
 *   count     the number of entries in a list, never the entries
 *   flag      true or false, in clear
 *   kind      one value from a fixed list the tool's schema allows, in clear
 *   fields    the names of the fields given, never their values
 * Names, e-mail addresses, amounts, texts and other values a person wrote are never log fields.
 */
export type ExactLogFieldType = 'guid' | 'date' | 'number' | 'code' | 'count' | 'flag' | 'kind' | 'fields';

export interface ExactLogField {
  readonly name: string;
  readonly type: ExactLogFieldType;
}

/**
 * Write tools only: what the change does, for a host that logs a change
 * before it is sent. `logFields` are the input fields that identify it, each
 * with the one type its value must have.
 */
export interface ExactChangeSpec {
  readonly action: ExactChangeAction;
  readonly record: ExactChangeRecord;
  /**
   * Always false: no tool pays anyone or moves money. Processing an invoice books it and e-mails it to the
   * customer's own address in Exact; registering a payment records one that has happened, in the books only; no tool
   * takes a receiver of money or mail.
   */
  readonly movesMoney: false;
  readonly logFields: readonly ExactLogField[];
}

/**
 * One definition per tool, shared by the MCP server and the gateway entry
 * point: same input schema, same handler, same policy and audit path.
 */
export interface ToolDefinition<S extends z.ZodRawShape = z.ZodRawShape> {
  /** MCP tool name (`exact_*`). The gateway exposes it without the prefix. */
  name: string;
  title: string;
  description: string;
  inputShape: S;
  /** Strict object built from inputShape: unknown arguments are rejected. */
  inputSchema: z.ZodObject;
  /**
   * The fixed form of the tool's answer (MCP outputSchema), when it has one: the handler maps Exact's answer into
   * exactly this shape (src/exact/overviews.ts has the conventions). The MCP server lists it and returns the data as
   * structuredContent; an answer that does not fit is never refused, it goes on as text only.
   */
  outputShape?: z.ZodRawShape;
  /** Strict object built from outputShape. */
  outputSchema?: z.ZodObject;
  annotations: ToolAnnotations;
  /** Whether the result carries upstream content (vs. server metadata). */
  returnsUpstreamContent: boolean;
  /** Short human-readable summary used by the gateway result text. */
  summary: string;
  /** Every upstream request the handler may make. */
  upstream: readonly UpstreamOperation[];
  /** True when the tool can read more than its name says. */
  broad?: boolean;
  /** Write tools: what the change does. */
  change?: ExactChangeSpec;
  /** True when a person should confirm each call outside the chat. No tool here moves money, so none is. */
  requiresConfirmation?: boolean;
  /** Cross-field checks the schema shape cannot express. Returns a refusal or undefined. */
  check?: (input: Record<string, unknown>) => string | undefined;
  /**
   * Read-only tools (readOnlyHint) receive a client view that refuses
   * non-GET requests, so a mis-annotated tool cannot write.
   */
  handler: (client: UpstreamClient, input: z.infer<z.ZodObject<S>>) => Promise<unknown>;
  /**
   * A tool that puts a file into Exact: where the file goes in its input (src/attachments.ts). `field` holds the
   * base64, `nameField` and `typeField` the name and type; `maxBytes` and `types` (short names of the recognised
   * types) are what the host may fill in. The server checks the file again.
   */
  file?: ToolFileField;
  /**
   * A tool that shows a file: opens it for a link the host made through `fileLinks`, with the ids the tool gave
   * (they pass the tool's input schema). Read-only, like the tool.
   */
  openFile?: (client: UpstreamClient, input: Record<string, string>) => Promise<OpenedUpstreamFile>;
}

/** Where a file goes in a tool's input (ToolDefinition.file). */
export interface ToolFileField {
  readonly field: string;
  readonly nameField?: string;
  readonly typeField?: string;
  readonly maxBytes: number;
  readonly types: readonly string[];
}

/** The file fields of attach_file and create_document. */
const FILE_FIELD: ToolFileField = Object.freeze({
  field: 'contentBase64',
  nameField: 'fileName',
  typeField: 'contentType',
  maxBytes: ATTACHMENT_MAX_BYTES,
  types: ATTACHMENT_FILE_TYPES,
});

/** The input fields of a file: its name, its content as base64 and, when known, its type. */
function fileShape(required: boolean) {
  const content = z.string().min(4).max(ATTACHMENT_MAX_BASE64).describe(`The file, base64-encoded (standard alphabet, padded, no data: prefix). At most ${ATTACHMENT_MAX_BYTES / 1024 / 1024} MB.`);
  const name = z
    .string()
    .trim()
    .min(1)
    .max(255)
    .describe(`File name, e.g. invoice.pdf. Exact reads the type from the extension: ${ATTACHMENT_EXTENSIONS.join(', ')}; one is added when it is missing.`);
  return {
    fileName: required ? name : name.optional(),
    contentBase64: required ? content : content.optional(),
    contentType: z.string().trim().max(255).optional().describe('The file\'s type, e.g. application/pdf, when known. The type is read from the file itself where it can be.'),
  };
}

function defineTool<S extends z.ZodRawShape>(definition: Omit<ToolDefinition<S>, 'inputSchema' | 'outputSchema'>): ToolDefinition {
  const description = definition.returnsUpstreamContent
    ? `${definition.description} ${UNTRUSTED_CONTENT_NOTE}`
    : definition.description;
  // Every field of a change tool has a short Danish title, for a host that shows the change to a person (issue #35).
  const inputShape = definition.annotations.readOnlyHint ? definition.inputShape : titled(definition.inputShape);
  return {
    ...definition,
    description,
    inputShape,
    inputSchema: z.strictObject(inputShape),
    ...(definition.outputShape ? { outputSchema: z.strictObject(definition.outputShape) } : {}),
  } as unknown as ToolDefinition;
}

const change = (action: ExactChangeAction, record: ExactChangeRecord, logFields: Record<string, ExactLogFieldType>): ExactChangeSpec => ({
  action,
  record,
  movesMoney: false,
  logFields: Object.entries(logFields).map(([name, type]) => ({ name, type })),
});

// ---------------------------------------------------------------------------
// Schemas

const guid = (what: string) => z.string().trim().regex(GUID_PATTERN, 'must be a GUID').describe(what);
const dateSchema = z.string().trim().refine(isIsoDate, 'must be a date written YYYY-MM-DD');
/** A search value: a plain text, without quotes, backslashes or control characters. */
const searchText = (max: number) =>
  z
    .string()
    .trim()
    .min(1)
    .max(max)
    .regex(/^[^"'\\\u0000-\u001f]+$/, 'without quotes, backslashes or control characters');
const pageShape = {
  pageSize: z.number().int().min(1).max(60).optional().describe('Records per page (default and at most 60).'),
  pageToken: z.string().trim().regex(PAGE_TOKEN, 'a nextPageToken from an earlier answer').optional().describe('nextPageToken from the previous page.'),
};
const money = z.number().finite().min(-1_000_000_000).max(1_000_000_000);
/** A code from the administration's own lists: a journal, a VAT code, a payment condition, a unit. */
const code = (max: number, example: string) =>
  z.string().trim().regex(new RegExp(`^[A-Za-z0-9][A-Za-z0-9 ._/-]{0,${max - 1}}$`), `a code, e.g. ${example}`);
const currency = z.string().trim().regex(/^[A-Z]{3}$/, 'a currency code, e.g. EUR').describe('Currency (default the administration’s).');
/** A country as an ISO 3166-1 alpha-2 code (Exact's Country), in capitals whichever way it is written. */
const country = z
  .string()
  .trim()
  .toUpperCase()
  .refine(value => ISO_COUNTRY_CODES.has(value), 'an ISO 3166-1 alpha-2 country code, e.g. DK, NL or DE');
const text = (max: number) => z.string().trim().max(max);
const year = z.number().int().min(1900).max(2200);
const period = z.number().int().min(1).max(99);

const invoiceLine = z.strictObject(
  titled(
    {
      itemId: guid('The item (list_items).'),
      description: text(255).optional().describe('Line text (default the item’s).'),
      quantity: z.number().finite().min(-1_000_000).max(1_000_000).optional().describe('Quantity (default 1).'),
      unitPrice: money.optional().describe('Price per unit (default the item’s price).'),
      netPrice: money.optional().describe('Net price per unit after discount.'),
      discount: z.number().min(0).max(1).optional().describe('Discount as a fraction: 0.1 is 10%.'),
      vatCode: code(10, '2').optional().describe('VAT code (list_vat_codes; default the item’s).'),
      glAccountId: guid('Revenue account (list_gl_accounts; default the item’s).').optional(),
      projectId: guid('Project.').optional(),
      costCenter: code(10, '100').optional().describe('Cost center code.'),
      costUnit: code(10, '100').optional().describe('Cost unit code.'),
      deliveryDate: dateSchema.optional().describe('Delivery date, YYYY-MM-DD.'),
      notes: text(4000).optional().describe('Notes on the line.'),
    },
    { description: 'Linjetekst', glAccountId: 'Indtægtskonto' },
  ),
);
// Exact has no revenue account on an order line, and no project or delivery date on a quotation line.
const orderLine = invoiceLine.omit({ glAccountId: true });
const quotationLine = orderLine
  .omit({ projectId: true, deliveryDate: true })
  .extend(titled({ optional: z.boolean().optional().describe('An optional line the customer may choose.') }));
const invoiceLines = z.array(invoiceLine).min(1).max(200);
const orderLines = z.array(orderLine).min(1).max(200);
const quotationLines = z.array(quotationLine).min(1).max(200);

const purchaseOrderLine = z.strictObject(
  titled(
    {
      itemId: guid('The item (list_items).'),
      quantity: z.number().finite().min(-1_000_000).max(1_000_000).describe('Quantity in purchase units.'),
      description: text(255).optional().describe('Line text (default the item’s).'),
      netPrice: money.optional().describe('Net price per unit (default the supplier’s price).'),
      unitPrice: money.optional().describe('Price per unit before discount.'),
      discount: z.number().min(0).max(1).optional().describe('Discount as a fraction: 0.1 is 10%.'),
      vatCode: code(10, '2').optional().describe('VAT code (list_vat_codes).'),
      receiptDate: dateSchema.optional().describe('Expected receipt date, YYYY-MM-DD.'),
      projectId: guid('Project.').optional(),
      costCenter: code(10, '100').optional().describe('Cost center code.'),
      costUnit: code(10, '100').optional().describe('Cost unit code.'),
      notes: text(4000).optional().describe('Notes on the line.'),
    },
    { description: 'Linjetekst' },
  ),
);

const bankLine = z.strictObject(
  titled(
    {
      date: dateSchema.describe('Date of the transaction, YYYY-MM-DD.'),
      glAccountId: guid('The general ledger account (list_gl_accounts): the receivables or payables account for a payment by or to a relation.'),
      amount: money.refine(value => value !== 0, 'must not be 0').describe('Amount: positive is money in, negative money out.'),
      accountId: guid('The relation (customer or supplier) the line concerns (list_accounts).').optional(),
      description: text(255).optional().describe('Line text.'),
      ourRef: z.number().int().min(1).max(999_999_999).optional().describe('Our invoice number the payment is for, so Exact can match it.'),
      vatCode: code(10, '2').optional().describe('VAT code, for a cost booked directly from the bank (e.g. bank costs).'),
      projectId: guid('Project.').optional(),
      costCenter: code(10, '100').optional().describe('Cost center code.'),
      costUnit: code(10, '100').optional().describe('Cost unit code.'),
      documentId: guid('A document in Exact to link (create_document).').optional(),
      notes: text(4000).optional().describe('Notes.'),
    },
    { description: 'Linjetekst' },
  ),
);

/** A line change names at least one line to add, change or remove. */
const someLineChange = (input: Record<string, unknown>) =>
  ['add', 'update', 'remove'].some(key => Array.isArray(input[key]) && (input[key] as unknown[]).length > 0)
    ? undefined
    : 'Give at least one line to add, update or remove.';

const entryLine = z.strictObject(
  titled(
    {
      glAccountId: guid('The general ledger account (list_gl_accounts).'),
      amount: money.refine(value => value !== 0, 'must not be 0').describe('Amount excluding VAT, in the entry currency.'),
      description: text(255).optional().describe('Line text.'),
      vatCode: code(10, '2').optional().describe('VAT code (list_vat_codes).'),
      vatAmount: money.optional().describe('VAT amount (default calculated by Exact from the VAT code).'),
      quantity: z.number().finite().min(-1_000_000).max(1_000_000).optional().describe('Quantity.'),
      projectId: guid('Project.').optional(),
      costCenter: code(10, '100').optional().describe('Cost center code.'),
      costUnit: code(10, '100').optional().describe('Cost unit code.'),
      notes: text(4000).optional().describe('Notes.'),
    },
    { description: 'Linjetekst', amount: 'Beløb uden moms' },
  ),
);
const entryLines = z.array(entryLine).min(1).max(200);

const journalLine = z.strictObject(
  titled(
    {
      glAccountId: guid('The general ledger account (list_gl_accounts).'),
      amount: money.refine(value => value !== 0, 'must not be 0').describe('Amount: positive is a debit, negative a credit.'),
      accountId: guid('A relation the line concerns (list_accounts).').optional(),
      description: text(255).optional().describe('Line text.'),
      vatCode: code(10, '2').optional().describe('VAT code, when the journal allows VAT.'),
      quantity: z.number().finite().min(-1_000_000).max(1_000_000).optional().describe('Quantity.'),
      projectId: guid('Project.').optional(),
      costCenter: code(10, '100').optional().describe('Cost center code.'),
      costUnit: code(10, '100').optional().describe('Cost unit code.'),
      notes: text(4000).optional().describe('Notes.'),
    },
    { description: 'Linjetekst' },
  ),
);

/** A journal entry balances: at least two lines whose amounts add up to zero (to the cent). */
function journalCheck(input: Record<string, unknown>): string | undefined {
  if (!Array.isArray(input.lines)) return undefined;
  const given = input.lines as Array<{ amount: number }>;
  if (given.length < 2) return 'A journal entry needs at least two lines.';
  const cents = given.reduce((sum, entry) => sum + Math.round(entry.amount * 100), 0);
  return cents === 0 ? undefined : 'The lines must add up to zero: debits (positive) and credits (negative) must balance.';
}

function periodCheck(input: Record<string, unknown>, fromKey = 'from', toKey = 'to'): string | undefined {
  const from = input[fromKey];
  const to = input[toKey];
  if (from === undefined || to === undefined) return undefined;
  return daysBetween(String(from), String(to)) < 0 ? `${toKey} is before ${fromKey}.` : undefined;
}

/** A range of financial periods runs forward. */
const periodOrder = (input: Record<string, unknown>) =>
  typeof input.fromPeriod === 'number' && typeof input.toPeriod === 'number' && input.toPeriod < input.fromPeriod
    ? 'toPeriod is before fromPeriod.'
    : undefined;

const all = (...checks: Array<(input: Record<string, unknown>) => string | undefined>) => (input: Record<string, unknown>) => {
  for (const check of checks) {
    const refusal = check(input);
    if (refusal) return refusal;
  }
  return undefined;
};

/** At least one field to change besides the id. */
const someChange = (idKey: string) => (input: Record<string, unknown>) =>
  Object.keys(input).some(key => key !== idKey && input[key] !== undefined) ? undefined : 'Give at least one field to change.';

/** A financial year and period go together (Exact filters on them only together). */
const yearWithPeriod = (input: Record<string, unknown>) =>
  input.financialPeriod !== undefined && input.financialYear === undefined ? 'Give financialYear with financialPeriod.' : undefined;

const dateRange = (what: string) => ({
  from: dateSchema.optional().describe(`First ${what}, YYYY-MM-DD.`),
  to: dateSchema.optional().describe(`Last ${what}, YYYY-MM-DD.`),
});

const WRITE_NOTE = 'Off unless writes are enabled (EXACT_ENABLE_WRITES, or the gateway host policy enableWrites).';
const API = '/api/v1/{division}';
const READ = (path: string): UpstreamOperation => ({ access: 'read', method: 'GET', path: `${API}${path}` });
const WRITE = (method: 'POST' | 'PUT' | 'DELETE', path: string): UpstreamOperation => ({ access: 'write', method, path: `${API}${path}` });
const key = (path: string, name: string) => `${path}(guid'{${name}}')`;

/** A list tool over one collection: filters to conditions, the rows under `key`. */
function listTool(options: {
  name: string;
  title: string;
  description: string;
  collection: CollectionName;
  path: string;
  resultKey: string;
  shape: z.ZodRawShape;
  conditions: (input: Record<string, unknown>) => Condition[];
  check?: (input: Record<string, unknown>) => string | undefined;
}): ToolDefinition {
  return defineTool({
    name: options.name,
    title: options.title,
    description: options.description,
    inputShape: { ...options.shape, ...pageShape },
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: `Listed ${options.resultKey.replace(/([A-Z])/g, ' $1').toLowerCase()}.`,
    upstream: [READ(options.path)],
    ...(options.check ? { check: options.check } : {}),
    handler: async (client, input) =>
      listAs(options.resultKey, client, options.collection, options.conditions(input as Record<string, unknown>), input as { pageSize?: number; pageToken?: string }),
  });
}

/** A get tool over one collection, with the record's lines when it has them. */
function getTool(options: {
  name: string;
  title: string;
  description: string;
  collection: CollectionName;
  path: string;
  idName: string;
  resultKey: string;
  lines?: { collection: CollectionName; path: string; parentField: string };
}): ToolDefinition {
  return defineTool({
    name: options.name,
    title: options.title,
    description: options.description,
    inputShape: { [options.idName]: guid('The record’s id (from the list).') },
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: `Fetched ${options.resultKey.replace(/([A-Z])/g, ' $1').toLowerCase()}.`,
    upstream: [READ(key(options.path, options.idName)), ...(options.lines ? [READ(options.lines.path)] : [])],
    handler: async (client, input) => {
      const id = (input as Record<string, string>)[options.idName] as string;
      const record = await getOne(client, options.collection, id, options.idName);
      if (!options.lines) return { [options.resultKey]: record };
      return { [options.resultKey]: { ...record, lines: await linesOf(client, options.lines.collection, options.lines.parentField, id) } };
    },
  });
}

const SALES_INVOICE_STATUSES = [10, 20, 50] as const;
const SALES_INVOICE_TYPES = [8020, 8021, 8023, 8024] as const;
const ENTRY_STATUSES = [5, 20, 50] as const;
const SALES_ORDER_STATUSES = [12, 20, 21, 45] as const;
const QUOTATION_STATUSES = [5, 6, 10, 20, 25, 35, 40, 50, 60, 70] as const;
const CASHFLOW_STATUSES = [20, 30, 40, 50] as const;
const HOUR_STATUSES = [1, 2, 10, 11, 14, 16, 19, 20] as const;
const PROJECT_TYPES = [1, 2, 3, 4, 5] as const;

const accountFields = {
  code: code(18, '1001').optional().describe('Your own code for the relation (Exact numbers it when left out).'),
  status: z.enum(Object.keys(ACCOUNT_STATUS) as [keyof typeof ACCOUNT_STATUS]).optional().describe('customer (a customer), prospect (a possible customer), suspect (a lead not yet qualified) or none (none of these).'),
  isSupplier: z.boolean().optional().describe('Also a supplier.'),
  isSales: z.boolean().optional().describe('May be invoiced (a customer).'),
  blocked: z.boolean().optional().describe('Blocked for new transactions.'),
  email: text(255).optional().describe('E-mail address (invoices are e-mailed here).'),
  phone: text(30).optional().describe('Phone number.'),
  website: text(255).optional().describe('Website.'),
  addressLine1: text(255).optional().describe('Street and number.'),
  addressLine2: text(255).optional().describe('Second address line.'),
  postcode: text(20).optional().describe('Postcode.'),
  city: text(100).optional().describe('City.'),
  country: country
    .optional()
    .describe('Country of the address, as an ISO 3166-1 alpha-2 code: DK, NL, DE, BE, GB, US and so on (default the administration’s country). Give it for every relation abroad.'),
  vatNumber: text(30).optional().describe('VAT number.'),
  chamberOfCommerce: text(30).optional().describe('Chamber of Commerce number (KvK, KBO).'),
  paymentConditionSales: code(2, '30').optional().describe('Payment condition on sales (list_payment_conditions).'),
  paymentConditionPurchase: code(2, '30').optional().describe('Payment condition on purchases.'),
  salesVatCode: code(10, '2').optional().describe('Default VAT code on sales.'),
  purchaseVatCode: code(10, '2').optional().describe('Default VAT code on purchases.'),
  salesCurrency: currency.optional(),
  purchaseCurrency: currency.optional(),
  language: z.string().trim().regex(/^[A-Z]{2}$/, 'a language code, e.g. NL').optional().describe('Language code.'),
  remarks: text(4000).optional().describe('Remarks.'),
};

const contactFields = {
  firstName: text(50).optional().describe('First name.'),
  lastName: text(50).optional().describe('Last name.'),
  initials: text(10).optional().describe('Initials.'),
  title: text(10).optional().describe('Title code.'),
  jobTitle: text(80).optional().describe('Job title.'),
  email: text(255).optional().describe('E-mail address.'),
  phone: text(30).optional().describe('Phone.'),
  mobile: text(30).optional().describe('Mobile.'),
  businessEmail: text(255).optional().describe('Business e-mail.'),
  businessPhone: text(30).optional().describe('Business phone.'),
  language: z.string().trim().regex(/^[A-Z]{2}$/, 'a language code, e.g. NL').optional().describe('Language code.'),
  notes: text(4000).optional().describe('Notes.'),
};

const salesHeaderUpdate = {
  description: text(255).optional().describe('Description.'),
  yourRef: text(30).optional().describe('The customer’s reference.').meta({ title: 'Kundens reference' }),
  paymentCondition: code(2, '30').optional().describe('Payment condition (list_payment_conditions).'),
  remarks: text(4000).optional().describe('Remarks.'),
};

const entryHeader = {
  journal: code(10, '70').describe('The sales or purchase journal code (list_journals).'),
  entryDate: dateSchema.optional().describe('Entry (invoice) date, YYYY-MM-DD (default today).'),
  dueDate: dateSchema.optional().describe('Due date, YYYY-MM-DD (default from the payment condition).'),
  currency: currency.optional(),
  paymentCondition: code(2, '30').optional().describe('Payment condition.'),
  paymentReference: text(50).optional().describe('Payment reference.'),
  description: text(255).optional().describe('Description.'),
  reportingYear: year.optional().describe('Financial year (default from the date).'),
  reportingPeriod: period.optional().describe('Financial period (default from the date).'),
  documentId: guid('A document already in Exact to link (create_document).').optional(),
  creditNote: z.boolean().optional().describe('A credit note instead of an invoice.'),
  lines: entryLines,
};

const itemFields = {
  description: text(60).optional().describe('Description (name).'),
  extraDescription: text(255).optional().describe('Extra description.'),
  isSalesItem: z.boolean().optional().describe('Sold.'),
  isPurchaseItem: z.boolean().optional().describe('Purchased.'),
  isStockItem: z.boolean().optional().describe('Kept in stock.'),
  unit: code(8, 'pc').optional().describe('Unit code.'),
  salesVatCode: code(10, '2').optional().describe('VAT code on sales.'),
  barcode: text(30).optional().describe('Barcode.'),
  itemGroupId: guid('Item group.').optional(),
  glRevenueId: guid('Revenue account.').optional(),
  glCostsId: guid('Cost account.').optional(),
  costPriceNew: money.optional().describe('New cost price.'),
  startDate: dateSchema.optional().describe('Valid from, YYYY-MM-DD.').meta({ title: 'Gyldig fra' }),
  endDate: dateSchema.optional().describe('Valid until, YYYY-MM-DD.').meta({ title: 'Gyldig til' }),
  notes: text(4000).optional().describe('Notes.'),
};

const projectFields = {
  accountId: guid('The customer (list_accounts).').optional().meta({ title: 'Kunde' }),
  managerId: guid('The project manager (an employee).').optional(),
  classificationId: guid('Project classification.').optional(),
  startDate: dateSchema.optional().describe('Start date, YYYY-MM-DD.'),
  endDate: dateSchema.optional().describe('End date, YYYY-MM-DD.'),
  budgetedAmount: money.optional().describe('Budgeted amount.'),
  budgetedCosts: money.optional().describe('Budgeted costs.'),
  budgetedRevenue: money.optional().describe('Budgeted revenue.'),
  salesTimeQuantity: z.number().finite().min(0).max(1_000_000).optional().describe('Hours sold.'),
  customerPOnumber: text(30).optional().describe('The customer’s purchase order number.'),
  paymentCondition: code(2, '30').optional().describe('Payment condition.'),
  blockEntry: z.boolean().optional().describe('Block new time and cost entries.'),
  blockInvoicing: z.boolean().optional().describe('Block invoicing.'),
  notes: text(4000).optional().describe('Notes.'),
};

const timeFields = {
  quantity: z.number().finite().min(-1000).max(1000).optional().describe('Hours.').meta({ title: 'Timer' }),
  date: dateSchema.optional().describe('Date, YYYY-MM-DD (default today).'),
  accountId: guid('The customer (when not on a project).').optional().meta({ title: 'Kunde' }),
  projectId: guid('The project (list_projects).').optional(),
  employeeId: guid('The employee (default the connected user’s).').optional(),
  activityId: guid('Activity (a part of the project).').optional(),
  notes: text(4000).optional().describe('Notes.'),
  status: z.enum(Object.keys(HOUR_STATUS) as [keyof typeof HOUR_STATUS]).optional().describe('draft (default) or submitted for approval.'),
};

export const EXACT_TOOLS: ToolDefinition[] = [
  defineTool({
    name: 'exact_check_connection',
    title: 'Check Exact Online connection',
    description:
      "Check that the connection works: whether Exact Online accepts the app's access and the connected user can open the administration, with its name, country and currency. On failure the answer has connected false, a reason code and a sentence about what to do.",
    inputShape: {},
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: false,
    summary: 'Checked the connection.',
    upstream: [{ access: 'read', method: 'GET', path: '/api/v1/current/Me' }, READ('/system/Divisions')],
    handler: async client => checkConnection(client),
  }),
  defineTool({
    name: 'exact_get_division',
    title: 'Get administration (Exact Online)',
    description: 'The administration (division) this connection works in: number, name, country, currency, status, VAT and Chamber of Commerce number. Every tool works in this administration only.',
    inputShape: {},
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Fetched the administration.',
    upstream: [READ('/system/Divisions')],
    handler: async client => getDivision(client),
  }),

  // -------------------------------------------------------------------------
  // Relations and contacts

  listTool({
    name: 'exact_list_accounts',
    title: 'List relations (Exact Online)',
    description: 'Relations (customers, suppliers, prospects): id, code, name, status, whether customer or supplier, e-mail, phone, city, VAT number and payment conditions. Search in name and code. Bank details are never shown.',
    collection: 'accounts',
    path: '/crm/Accounts',
    resultKey: 'accounts',
    shape: {
      search: searchText(100).optional().describe('Search in name and code.'),
      kind: z.enum(['customer', 'supplier', 'prospect']).optional().describe('Only customers, suppliers or prospects.'),
    },
    conditions: input => [
      search(['Name', 'Code'], input.search as string | undefined),
      input.kind === 'customer' ? eqText('Status', 'C') : input.kind === 'prospect' ? eqText('Status', 'P') : input.kind === 'supplier' ? eqBool('IsSupplier', true) : undefined,
    ],
  }),
  getTool({ name: 'exact_get_account', title: 'Get relation (Exact Online)', description: 'One relation with addresses, contacts, payment conditions, VAT codes and default accounts. Bank details are never shown.', collection: 'accounts', path: '/crm/Accounts', idName: 'accountId', resultKey: 'account' }),
  defineTool({
    name: 'exact_create_account',
    title: 'Create relation (Exact Online)',
    description: `Create a relation: a customer, supplier or prospect. Bank details cannot be set. ${WRITE_NOTE}`,
    inputShape: { name: text(100).min(1).describe('Name.'), ...accountFields },
    annotations: WRITE_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Created relation.',
    upstream: [WRITE('POST', '/crm/Accounts')],
    change: change('create', 'account', { status: 'kind', fields: 'fields' }),
    handler: async (client, input) => createAccount(client, input),
  }),
  defineTool({
    name: 'exact_update_account',
    title: 'Update relation (Exact Online)',
    description: `Change fields of a relation; the answer holds the old values under before. Bank details cannot be changed. ${WRITE_NOTE}`,
    inputShape: { accountId: guid('The relation.'), name: text(100).min(1).optional().describe('Name.'), ...accountFields },
    annotations: WRITE_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Updated relation.',
    upstream: [READ(key('/crm/Accounts', 'accountId')), WRITE('PUT', key('/crm/Accounts', 'accountId'))],
    change: change('update', 'account', { accountId: 'guid', fields: 'fields' }),
    check: someChange('accountId'),
    handler: async (client, input) => updateAccount(client, input),
  }),
  listTool({
    name: 'exact_list_contacts',
    title: 'List contact persons (Exact Online)',
    description: 'Contact persons at relations: name, relation, e-mail, phone and job title. Filter by relation or search in name.',
    collection: 'contacts',
    path: '/crm/Contacts',
    resultKey: 'contacts',
    shape: {
      accountId: guid('Only contacts of this relation.').optional(),
      search: searchText(100).optional().describe('Search in the full name.'),
    },
    conditions: input => [eqGuid('Account', input.accountId as string | undefined), search(['FullName'], input.search as string | undefined)],
  }),
  getTool({ name: 'exact_get_contact', title: 'Get contact person (Exact Online)', description: 'One contact person. Personal identification numbers are never shown.', collection: 'contacts', path: '/crm/Contacts', idName: 'contactId', resultKey: 'contact' }),
  defineTool({
    name: 'exact_create_contact',
    title: 'Create contact person (Exact Online)',
    description: `Add a contact person to a relation (a first or last name is needed). ${WRITE_NOTE}`,
    inputShape: { accountId: guid('The relation (list_accounts).'), ...contactFields },
    annotations: WRITE_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Created contact person.',
    upstream: [WRITE('POST', '/crm/Contacts')],
    change: change('create', 'contact', { accountId: 'guid', fields: 'fields' }),
    check: input => (input.firstName === undefined && input.lastName === undefined ? 'Give firstName or lastName.' : undefined),
    handler: async (client, input) => createContact(client, input),
  }),
  defineTool({
    name: 'exact_update_contact',
    title: 'Update contact person (Exact Online)',
    description: `Change fields of a contact person; the answer holds the old values under before. ${WRITE_NOTE}`,
    inputShape: { contactId: guid('The contact person.'), ...contactFields },
    annotations: WRITE_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Updated contact person.',
    upstream: [READ(key('/crm/Contacts', 'contactId')), WRITE('PUT', key('/crm/Contacts', 'contactId'))],
    change: change('update', 'contact', { contactId: 'guid', fields: 'fields' }),
    check: someChange('contactId'),
    handler: async (client, input) => updateContact(client, input),
  }),

  // -------------------------------------------------------------------------
  // Sales invoices

  listTool({
    name: 'exact_list_sales_invoices',
    title: 'List sales invoices (Exact Online)',
    description: 'Sales invoices and credit notes made in the invoicing module, without lines: number, type, status (10 draft, 20 open, 50 processed), customer, dates, currency and amounts. Filter by status, type, customer or invoice date.',
    collection: 'salesInvoices',
    path: '/salesinvoice/SalesInvoices',
    resultKey: 'salesInvoices',
    shape: {
      status: z.literal(SALES_INVOICE_STATUSES).optional().describe('10 draft, 20 open, 50 processed.'),
      type: z.literal(SALES_INVOICE_TYPES).optional().describe('8020 invoice, 8021 credit note, 8023 direct invoice, 8024 direct credit note.'),
      customerId: guid('Only invoices ordered by this relation.').optional(),
      ...dateRange('invoice date'),
    },
    conditions: input => [
      eqNumber('Status', input.status as number | undefined),
      eqNumber('Type', input.type as number | undefined),
      eqGuid('OrderedBy', input.customerId as string | undefined),
      dateFrom('InvoiceDate', input.from as string | undefined),
      dateTo('InvoiceDate', input.to as string | undefined),
    ],
    check: input => periodCheck(input),
  }),
  getTool({
    name: 'exact_get_sales_invoice',
    title: 'Get sales invoice (Exact Online)',
    description: 'One sales invoice or credit note with its lines, status and amounts.',
    collection: 'salesInvoices',
    path: '/salesinvoice/SalesInvoices',
    idName: 'invoiceId',
    resultKey: 'salesInvoice',
    lines: { collection: 'salesInvoiceLines', path: '/salesinvoice/SalesInvoiceLines', parentField: 'InvoiceID' },
  }),
  defineTool({
    name: 'exact_create_sales_invoice',
    title: 'Create sales invoice (Exact Online)',
    description: `Create a sales invoice or credit note in the invoicing module, with item lines. It stays open (not booked, not sent) until it is processed with process_sales_invoice. ${WRITE_NOTE}`,
    inputShape: {
      orderedById: guid('The customer (list_accounts).'),
      invoiceToId: guid('Another relation to invoice (default the customer).').optional(),
      journal: code(10, '70').describe('The sales journal code (list_journals).'),
      type: z.literal([8020, 8021]).optional().describe('8020 invoice (default) or 8021 credit note.').meta({ title: 'Faktura eller kreditnota' }),
      invoiceDate: dateSchema.optional().describe('Invoice date, YYYY-MM-DD (default today).'),
      dueDate: dateSchema.optional().describe('Due date, YYYY-MM-DD (default from the payment condition).'),
      orderDate: dateSchema.optional().describe('Order date, YYYY-MM-DD.'),
      currency: currency.optional(),
      ...salesHeaderUpdate,
      lines: invoiceLines,
    },
    annotations: WRITE_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Created sales invoice.',
    upstream: [WRITE('POST', '/salesinvoice/SalesInvoices')],
    change: change('create', 'sales_invoice', { orderedById: 'guid', journal: 'code', type: 'number', invoiceDate: 'date', lines: 'count' }),
    check: input => periodCheck(input, 'invoiceDate', 'dueDate'),
    handler: async (client, input) => createSalesInvoice(client, input),
  }),
  defineTool({
    name: 'exact_update_sales_invoice',
    title: 'Update sales invoice (Exact Online)',
    description: `Change header fields of a sales invoice that is not processed (status 10 or 20); refused once it is processed. Lines are not changed here. The answer holds the old values under before. ${WRITE_NOTE}`,
    inputShape: {
      invoiceId: guid('The sales invoice.'),
      invoiceDate: dateSchema.optional().describe('Invoice date, YYYY-MM-DD.'),
      dueDate: dateSchema.optional().describe('Due date, YYYY-MM-DD.'),
      orderDate: dateSchema.optional().describe('Order date, YYYY-MM-DD.'),
      ...salesHeaderUpdate,
    },
    annotations: WRITE_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Updated sales invoice.',
    upstream: [READ(key('/salesinvoice/SalesInvoices', 'invoiceId')), WRITE('PUT', key('/salesinvoice/SalesInvoices', 'invoiceId'))],
    change: change('update', 'sales_invoice', { invoiceId: 'guid', fields: 'fields' }),
    check: someChange('invoiceId'),
    handler: async (client, input) => updateSalesInvoice(client, input),
  }),
  defineTool({
    name: 'exact_delete_sales_invoice_draft',
    title: 'Delete unprocessed sales invoice (Exact Online)',
    description: `Delete a sales invoice that is not processed (status 10 draft or 20 open: not booked and not sent from Exact), checked right before the delete; a processed invoice is refused. ${WRITE_NOTE}`,
    inputShape: { invoiceId: guid('The sales invoice.') },
    annotations: DELETE_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Deleted sales invoice.',
    upstream: [READ(key('/salesinvoice/SalesInvoices', 'invoiceId')), WRITE('DELETE', key('/salesinvoice/SalesInvoices', 'invoiceId'))],
    change: change('delete', 'sales_invoice', { invoiceId: 'guid' }),
    handler: async (client, input) => deleteSalesInvoiceDraft(client, input),
  }),
  defineTool({
    name: 'exact_process_sales_invoice',
    title: 'Process sales invoice (Exact Online)',
    description: `Process a sales invoice that is not processed: Exact books it and makes the invoice document. With sendEmail it is e-mailed to the customer's own address in Exact (no receiver can be given). ${WRITE_NOTE}`,
    inputShape: {
      invoiceId: guid('The sales invoice.'),
      sendEmail: z.boolean().optional().describe("E-mail the invoice to the customer's own address in Exact (default false)."),
      invoiceDate: dateSchema.optional().describe('Invoice date to process with, YYYY-MM-DD (default the invoice’s).'),
    },
    annotations: WRITE_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Processed sales invoice.',
    upstream: [READ(key('/salesinvoice/SalesInvoices', 'invoiceId')), WRITE('POST', '/salesinvoice/PrintedSalesInvoices')],
    change: change('process', 'sales_invoice', { invoiceId: 'guid', sendEmail: 'flag', invoiceDate: 'date' }),
    handler: async (client, input) => processSalesInvoice(client, input),
  }),

  // -------------------------------------------------------------------------
  // Sales and purchase entries

  listTool({
    name: 'exact_list_sales_entries',
    title: 'List sales entries (Exact Online)',
    description: 'Booked sales entries (sales invoices and credit notes in the sales journal, also those made outside the invoicing module), without lines. Filter by customer, status or entry date.',
    collection: 'salesEntries',
    path: '/salesentry/SalesEntries',
    resultKey: 'salesEntries',
    shape: {
      customerId: guid('Only this customer.').optional(),
      status: z.literal([20, 50]).optional().describe('20 open, 50 processed.'),
      ...dateRange('entry date'),
    },
    conditions: input => [
      eqGuid('Customer', input.customerId as string | undefined),
      eqNumber('Status', input.status as number | undefined),
      dateFrom('EntryDate', input.from as string | undefined),
      dateTo('EntryDate', input.to as string | undefined),
    ],
    check: input => periodCheck(input),
  }),
  getTool({
    name: 'exact_get_sales_entry',
    title: 'Get sales entry (Exact Online)',
    description: 'One sales entry with its lines (accounts, amounts, VAT).',
    collection: 'salesEntries',
    path: '/salesentry/SalesEntries',
    idName: 'entryId',
    resultKey: 'salesEntry',
    lines: { collection: 'salesEntryLines', path: '/salesentry/SalesEntryLines', parentField: 'EntryID' },
  }),
  defineTool({
    name: 'exact_create_sales_entry',
    title: 'Book sales entry (Exact Online)',
    description: `Book a sales invoice or credit note directly in a sales journal (no invoice document is made or sent): for an invoice made outside Exact. To make and send an invoice from Exact, use create_sales_invoice and process_sales_invoice. Lines carry the revenue account, amount and VAT code. ${WRITE_NOTE}`,
    inputShape: { customerId: guid('The customer (list_accounts).'), yourRef: text(30).optional().describe('Your reference.'), ...entryHeader },
    annotations: WRITE_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Booked sales entry.',
    upstream: [WRITE('POST', '/salesentry/SalesEntries')],
    change: change('book', 'sales_entry', { customerId: 'guid', journal: 'code', entryDate: 'date', creditNote: 'flag', lines: 'count' }),
    check: input => periodCheck(input, 'entryDate', 'dueDate'),
    handler: async (client, input) => createSalesEntry(client, input),
  }),
  listTool({
    name: 'exact_list_purchase_entries',
    title: 'List purchase entries (Exact Online)',
    description: 'Booked purchase invoices and credit notes from suppliers, without lines: supplier, dates, status, currency and amounts. Filter by supplier, status or entry date.',
    collection: 'purchaseEntries',
    path: '/purchaseentry/PurchaseEntries',
    resultKey: 'purchaseEntries',
    shape: {
      supplierId: guid('Only this supplier.').optional(),
      status: z.literal(ENTRY_STATUSES).optional().describe('5 rejected, 20 open, 50 processed.'),
      ...dateRange('entry date'),
    },
    conditions: input => [
      eqGuid('Supplier', input.supplierId as string | undefined),
      eqNumber('Status', input.status as number | undefined),
      dateFrom('EntryDate', input.from as string | undefined),
      dateTo('EntryDate', input.to as string | undefined),
    ],
    check: input => periodCheck(input),
  }),
  getTool({
    name: 'exact_get_purchase_entry',
    title: 'Get purchase entry (Exact Online)',
    description: 'One purchase entry with its lines (accounts, amounts, VAT). Document is the document with the scanned invoice: get_document lists its files.',
    collection: 'purchaseEntries',
    path: '/purchaseentry/PurchaseEntries',
    idName: 'entryId',
    resultKey: 'purchaseEntry',
    lines: { collection: 'purchaseEntryLines', path: '/purchaseentry/PurchaseEntryLines', parentField: 'EntryID' },
  }),
  defineTool({
    name: 'exact_create_purchase_entry',
    title: 'Book purchase invoice (Exact Online)',
    description: `Book a purchase invoice or credit note from a supplier in a purchase journal. Lines carry the cost account, amount and VAT code. It pays no one: the supplier and its bank details come from Exact. ${WRITE_NOTE}`,
    inputShape: {
      supplierId: guid('The supplier (list_accounts).'),
      yourRef: text(30).optional().describe('The supplier’s invoice number.').meta({ title: 'Leverandørens fakturanummer' }),
      ...entryHeader,
    },
    annotations: WRITE_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Booked purchase entry.',
    upstream: [WRITE('POST', '/purchaseentry/PurchaseEntries')],
    change: change('book', 'purchase_entry', { supplierId: 'guid', journal: 'code', entryDate: 'date', creditNote: 'flag', lines: 'count' }),
    check: input => periodCheck(input, 'entryDate', 'dueDate'),
    handler: async (client, input) => createPurchaseEntry(client, input),
  }),

  // -------------------------------------------------------------------------
  // Sales orders and purchase orders

  listTool({
    name: 'exact_list_sales_orders',
    title: 'List sales orders (Exact Online)',
    description: 'Sales orders, without lines: number, status (12 open, 20 partial, 21 complete, 45 cancelled), delivery and invoice status, customer, dates and amounts. Filter by customer, status or order date.',
    collection: 'salesOrders',
    path: '/salesorder/SalesOrders',
    resultKey: 'salesOrders',
    shape: {
      customerId: guid('Only this customer.').optional(),
      status: z.literal(SALES_ORDER_STATUSES).optional().describe('12 open, 20 partial, 21 complete, 45 cancelled.'),
      ...dateRange('order date'),
    },
    conditions: input => [
      eqGuid('OrderedBy', input.customerId as string | undefined),
      eqNumber('Status', input.status as number | undefined),
      dateFrom('OrderDate', input.from as string | undefined),
      dateTo('OrderDate', input.to as string | undefined),
    ],
    check: input => periodCheck(input),
  }),
  getTool({
    name: 'exact_get_sales_order',
    title: 'Get sales order (Exact Online)',
    description: 'One sales order with its lines, quantities delivered and invoiced.',
    collection: 'salesOrders',
    path: '/salesorder/SalesOrders',
    idName: 'orderId',
    resultKey: 'salesOrder',
    lines: { collection: 'salesOrderLines', path: '/salesorder/SalesOrderLines', parentField: 'OrderID' },
  }),
  defineTool({
    name: 'exact_create_sales_order',
    title: 'Create sales order (Exact Online)',
    description: `Create a sales order with item lines. Nothing is sent. ${WRITE_NOTE}`,
    inputShape: {
      orderedById: guid('The customer (list_accounts).'),
      orderDate: dateSchema.optional().describe('Order date, YYYY-MM-DD (default today).'),
      deliveryDate: dateSchema.optional().describe('Delivery date, YYYY-MM-DD.'),
      currency: currency.optional(),
      ...salesHeaderUpdate,
      lines: orderLines,
    },
    annotations: WRITE_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Created sales order.',
    upstream: [WRITE('POST', '/salesorder/SalesOrders')],
    change: change('create', 'sales_order', { orderedById: 'guid', orderDate: 'date', lines: 'count' }),
    check: input => periodCheck(input, 'orderDate', 'deliveryDate'),
    handler: async (client, input) => createSalesOrder(client, input),
  }),
  defineTool({
    name: 'exact_update_sales_order',
    title: 'Update sales order (Exact Online)',
    description: `Change header fields of a sales order that is open or partly delivered; refused once it is complete or cancelled. Lines are not changed here. ${WRITE_NOTE}`,
    inputShape: {
      orderId: guid('The sales order.'),
      orderDate: dateSchema.optional().describe('Order date, YYYY-MM-DD.'),
      deliveryDate: dateSchema.optional().describe('Delivery date, YYYY-MM-DD.'),
      ...salesHeaderUpdate,
    },
    annotations: WRITE_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Updated sales order.',
    upstream: [READ(key('/salesorder/SalesOrders', 'orderId')), WRITE('PUT', key('/salesorder/SalesOrders', 'orderId'))],
    change: change('update', 'sales_order', { orderId: 'guid', fields: 'fields' }),
    check: someChange('orderId'),
    handler: async (client, input) => updateSalesOrder(client, input),
  }),
  listTool({
    name: 'exact_list_purchase_orders',
    title: 'List purchase orders (Exact Online)',
    description: 'Purchase orders to suppliers: number, order, receipt and invoice status (10 open, 20 partial, 30 complete, 40 cancelled), supplier, dates and amounts. Filter by supplier or order date.',
    collection: 'purchaseOrders',
    path: '/purchaseorder/PurchaseOrders',
    resultKey: 'purchaseOrders',
    shape: { supplierId: guid('Only this supplier.').optional(), ...dateRange('order date') },
    conditions: input => [
      eqGuid('Supplier', input.supplierId as string | undefined),
      dateFrom('OrderDate', input.from as string | undefined),
      dateTo('OrderDate', input.to as string | undefined),
    ],
    check: input => periodCheck(input),
  }),
  getTool({ name: 'exact_get_purchase_order', title: 'Get purchase order (Exact Online)', description: 'One purchase order.', collection: 'purchaseOrders', path: '/purchaseorder/PurchaseOrders', idName: 'purchaseOrderId', resultKey: 'purchaseOrder' }),

  // -------------------------------------------------------------------------
  // Quotations

  listTool({
    name: 'exact_list_quotations',
    title: 'List quotations (Exact Online)',
    description: 'Quotations, without lines: number, version, status (20 draft, 25 open, 40 printed, 50 accepted, 5 rejected), customer, dates and amounts. Filter by customer, status or quotation date.',
    collection: 'quotations',
    path: '/crm/Quotations',
    resultKey: 'quotations',
    shape: {
      customerId: guid('Only this customer.').optional(),
      status: z.literal(QUOTATION_STATUSES).optional().describe('20 draft, 25 open, 40 printed, 50 accepted, 5 rejected.'),
      ...dateRange('quotation date'),
    },
    conditions: input => [
      eqGuid('OrderAccount', input.customerId as string | undefined),
      eqNumber('Status', input.status as number | undefined),
      dateFrom('QuotationDate', input.from as string | undefined),
      dateTo('QuotationDate', input.to as string | undefined),
    ],
    check: input => periodCheck(input),
  }),
  getTool({
    name: 'exact_get_quotation',
    title: 'Get quotation (Exact Online)',
    description: 'One quotation with its lines.',
    collection: 'quotations',
    path: '/crm/Quotations',
    idName: 'quotationId',
    resultKey: 'quotation',
    lines: { collection: 'quotationLines', path: '/crm/QuotationLines', parentField: 'QuotationID' },
  }),
  defineTool({
    name: 'exact_create_quotation',
    title: 'Create quotation (Exact Online)',
    description: `Create a quotation with item lines. Nothing is sent. ${WRITE_NOTE}`,
    inputShape: {
      orderAccountId: guid('The customer or prospect (list_accounts).'),
      quotationDate: dateSchema.optional().describe('Quotation date, YYYY-MM-DD (default today).'),
      dueDate: dateSchema.optional().describe('Valid until, YYYY-MM-DD.').meta({ title: 'Gyldig til' }),
      closingDate: dateSchema.optional().describe('Expected decision date, YYYY-MM-DD.'),
      deliveryDate: dateSchema.optional().describe('Delivery date, YYYY-MM-DD.'),
      currency: currency.optional(),
      ...salesHeaderUpdate,
      lines: quotationLines,
    },
    annotations: WRITE_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Created quotation.',
    upstream: [WRITE('POST', '/crm/Quotations')],
    change: change('create', 'quotation', { orderAccountId: 'guid', quotationDate: 'date', lines: 'count' }),
    check: input => periodCheck(input, 'quotationDate', 'dueDate'),
    handler: async (client, input) => createQuotation(client, input),
  }),
  defineTool({
    name: 'exact_update_quotation',
    title: 'Update quotation (Exact Online)',
    description: `Change header fields of a quotation that is a draft or open; refused once it is printed, sent or decided. Lines are not changed here. ${WRITE_NOTE}`,
    inputShape: {
      quotationId: guid('The quotation.'),
      quotationDate: dateSchema.optional().describe('Quotation date, YYYY-MM-DD.'),
      dueDate: dateSchema.optional().describe('Valid until, YYYY-MM-DD.').meta({ title: 'Gyldig til' }),
      closingDate: dateSchema.optional().describe('Expected decision date, YYYY-MM-DD.'),
      deliveryDate: dateSchema.optional().describe('Delivery date, YYYY-MM-DD.'),
      ...salesHeaderUpdate,
    },
    annotations: WRITE_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Updated quotation.',
    upstream: [READ(key('/crm/Quotations', 'quotationId')), WRITE('PUT', key('/crm/Quotations', 'quotationId'))],
    change: change('update', 'quotation', { quotationId: 'guid', fields: 'fields' }),
    check: someChange('quotationId'),
    handler: async (client, input) => updateQuotation(client, input),
  }),
  defineTool({
    name: 'exact_delete_quotation_draft',
    title: 'Delete draft quotation (Exact Online)',
    description: `Delete a quotation that is a draft (status 20), checked right before the delete; one that is open, printed or decided is refused. ${WRITE_NOTE}`,
    inputShape: { quotationId: guid('The quotation.') },
    annotations: DELETE_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Deleted draft quotation.',
    upstream: [READ(key('/crm/Quotations', 'quotationId')), WRITE('DELETE', key('/crm/Quotations', 'quotationId'))],
    change: change('delete', 'quotation', { quotationId: 'guid' }),
    handler: async (client, input) => deleteQuotationDraft(client, input),
  }),
  defineTool({
    name: 'exact_accept_quotation',
    title: 'Accept quotation (Exact Online)',
    description: `Mark a quotation as accepted by the customer, and optionally make a sales order or a sales invoice from it (the invoice needs a sales journal). Nothing is e-mailed. ${WRITE_NOTE}`,
    inputShape: {
      quotationId: guid('The quotation.'),
      action: z.enum(Object.keys(ACCEPT_ACTIONS) as [keyof typeof ACCEPT_ACTIONS]).optional().describe('none (default), sales_order or sales_invoice.'),
      invoiceJournal: code(10, '70').optional().describe('The sales journal, for sales_invoice.'),
    },
    annotations: WRITE_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Accepted quotation.',
    upstream: [READ(key('/crm/Quotations', 'quotationId')), WRITE('POST', '/crm/AcceptQuotation')],
    change: change('accept', 'quotation', { quotationId: 'guid', action: 'kind', invoiceJournal: 'code' }),
    check: input => (input.action === 'sales_invoice' && input.invoiceJournal === undefined ? 'Give invoiceJournal for action sales_invoice.' : undefined),
    handler: async (client, input) => acceptQuotation(client, input),
  }),
  defineTool({
    name: 'exact_reject_quotation',
    title: 'Reject quotation (Exact Online)',
    description: `Mark a quotation as rejected by the customer (it can be reopened in Exact). Nothing is e-mailed. ${WRITE_NOTE}`,
    inputShape: { quotationId: guid('The quotation.'), reasonCodeId: guid('A reason code from Exact.').optional() },
    annotations: WRITE_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Rejected quotation.',
    upstream: [READ(key('/crm/Quotations', 'quotationId')), WRITE('POST', '/crm/RejectQuotation')],
    change: change('reject', 'quotation', { quotationId: 'guid', reasonCodeId: 'guid' }),
    handler: async (client, input) => rejectQuotation(client, input),
  }),

  // -------------------------------------------------------------------------
  // Open items, payments and receivables

  listTool({
    name: 'exact_list_receivables',
    title: 'List receivables (Exact Online)',
    description: 'Open and settled amounts customers owe, invoice by invoice: customer, invoice number and date, due date, amount, status (20 open, 30 selected for collection, 40 processed, 50 matched). Read only. Bank details are never shown.',
    collection: 'receivables',
    path: '/cashflow/Receivables',
    resultKey: 'receivables',
    shape: {
      accountId: guid('Only this customer.').optional(),
      status: z.literal(CASHFLOW_STATUSES).optional().describe('20 open (default all), 30 selected, 40 processed, 50 matched.'),
      dueTo: dateSchema.optional().describe('Only due on or before this date, YYYY-MM-DD.'),
    },
    conditions: input => [
      eqGuid('Account', input.accountId as string | undefined),
      eqNumber('Status', input.status as number | undefined),
      dateTo('DueDate', input.dueTo as string | undefined),
    ],
  }),
  listTool({
    name: 'exact_list_payments',
    title: 'List payables: what the company owes suppliers (Exact Online)',
    description: 'Payables, not payments: open and settled amounts owed to suppliers, invoice by invoice: supplier, invoice number and date, due date, amount, status (20 open, 30 selected for payment, 40 processed, 50 matched). Read only: nothing here pays anyone. Bank details are never shown.',
    collection: 'payments',
    path: '/cashflow/Payments',
    resultKey: 'payments',
    shape: {
      accountId: guid('Only this supplier.').optional(),
      status: z.literal(CASHFLOW_STATUSES).optional().describe('20 open, 30 selected, 40 processed, 50 matched.'),
      dueTo: dateSchema.optional().describe('Only due on or before this date, YYYY-MM-DD.'),
    },
    conditions: input => [
      eqGuid('Account', input.accountId as string | undefined),
      eqNumber('Status', input.status as number | undefined),
      dateTo('DueDate', input.dueTo as string | undefined),
    ],
  }),
  defineTool({
    name: 'exact_register_payment',
    title: 'Register payment (Exact Online)',
    description: `Record in the books that an open invoice was paid: a customer paid a receivable (money in) or the company paid a supplier (money out). Makes one line in a bank or cash journal on the open item's own relation and receivables or payables account, with the invoice number, so Exact can match it; the answer gives the open item's status afterwards (50 matched). It records a payment that has happened and moves no money: no bank account, relation or receiver can be given. Only an open item with status 20 (list_receivables, list_payments); the amount is at most what is open (default all of it). Not repeated on failure: check list_bank_entries first. ${WRITE_NOTE}`,
    inputShape: {
      kind: z.enum(Object.keys(OPEN_ITEM_KINDS) as [keyof typeof OPEN_ITEM_KINDS]).describe('receivable (a customer paid) or payable (a supplier was paid).'),
      openItemId: guid('The open item: ID from list_receivables or list_payments.'),
      journalCode: code(10, '20').describe('The bank or cash journal the payment went through (list_journals, type 12 or 10).'),
      date: dateSchema.describe('Payment date, YYYY-MM-DD.'),
      amount: z.number().finite().positive().max(1_000_000_000).optional().describe('Amount paid, in the open item’s currency (default all that is open).'),
      description: text(255).optional().describe('Line text.'),
    },
    annotations: WRITE_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Registered payment.',
    upstream: [
      READ(key('/cashflow/Receivables', 'openItemId')),
      READ(key('/cashflow/Payments', 'openItemId')),
      READ('/financial/Journals'),
      WRITE('POST', '/financialtransaction/BankEntries'),
      WRITE('POST', '/financialtransaction/CashEntries'),
    ],
    change: change('register', 'payment', { kind: 'kind', openItemId: 'guid', journalCode: 'code', date: 'date' }),
    handler: async (client, input) => registerPayment(client, input as never),
  }),
  defineTool({
    name: 'exact_get_aged_receivables',
    title: 'Aged receivables (Exact Online)',
    description:
      'What each customer owes, by Exact’s four age groups (e.g. up to 30, 60, 90 days and older), in a fixed form: the names of the age groups, per customer id, code, name, currency, total and the four amounts, and totals per currency. complete is false when there are more customers than one answer reads.',
    inputShape: { accountId: guid('Only this customer.').optional() },
    outputShape: agedReceivablesShape,
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Fetched aged receivables.',
    upstream: [READ('/read/financial/AgingReceivablesList')],
    handler: async (client, input) => agingReport(client, 'receivables', input as { accountId?: string }),
  }),
  defineTool({
    name: 'exact_get_aged_payables',
    title: 'Aged payables (Exact Online)',
    description:
      'What the company owes each supplier, by Exact’s four age groups, in a fixed form: the names of the age groups, per supplier id, code, name, currency, total and the four amounts, and totals per currency. complete is false when there are more suppliers than one answer reads.',
    inputShape: { accountId: guid('Only this supplier.').optional() },
    outputShape: agedPayablesShape,
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Fetched aged payables.',
    upstream: [READ('/read/financial/AgingPayablesList')],
    handler: async (client, input) => agingReport(client, 'payables', input as { accountId?: string }),
  }),

  // -------------------------------------------------------------------------
  // Bookkeeping

  listTool({
    name: 'exact_list_transaction_lines',
    title: 'List transaction lines (Exact Online)',
    description: 'Booked lines of all journals (the general ledger): date, entry number, journal, account, relation, project, description, amount, VAT code and VAT amount. Document is the document of the entry (a scanned invoice or receipt): get_document lists its files. Filter by general ledger account, relation, project, financial year and period, or date.',
    collection: 'transactionLines',
    path: '/financialtransaction/TransactionLines',
    resultKey: 'transactionLines',
    shape: {
      glAccountId: guid('Only this general ledger account.').optional(),
      accountId: guid('Only this relation.').optional(),
      projectId: guid('Only lines on this project (its costs and revenue).').optional(),
      financialYear: year.optional().describe('Financial year.'),
      financialPeriod: period.optional().describe('Financial period (with financialYear).'),
      ...dateRange('date'),
    },
    conditions: input => [
      eqGuid('GLAccount', input.glAccountId as string | undefined),
      eqGuid('Account', input.accountId as string | undefined),
      eqGuid('Project', input.projectId as string | undefined),
      eqNumber('FinancialYear', input.financialYear as number | undefined),
      eqNumber('FinancialPeriod', input.financialPeriod as number | undefined),
      dateFrom('Date', input.from as string | undefined),
      dateTo('Date', input.to as string | undefined),
    ],
    check: all(yearWithPeriod, input => periodCheck(input)),
  }),
  listTool({
    name: 'exact_list_general_journal_entries',
    title: 'List general journal entries (Exact Online)',
    description: 'Entries in general (memorial) journals, without lines: entry number, journal, year, period, status. Filter by year, period or journal.',
    collection: 'generalJournalEntries',
    path: '/generaljournalentry/GeneralJournalEntries',
    resultKey: 'generalJournalEntries',
    shape: {
      financialYear: year.optional().describe('Financial year.'),
      financialPeriod: period.optional().describe('Financial period (with financialYear).'),
      journalCode: code(10, '90').optional().describe('Journal code.'),
    },
    conditions: input => [
      eqNumber('FinancialYear', input.financialYear as number | undefined),
      eqNumber('FinancialPeriod', input.financialPeriod as number | undefined),
      eqText('JournalCode', input.journalCode as string | undefined),
    ],
    check: yearWithPeriod,
  }),
  getTool({
    name: 'exact_get_general_journal_entry',
    title: 'Get general journal entry (Exact Online)',
    description: 'One general journal entry with its lines.',
    collection: 'generalJournalEntries',
    path: '/generaljournalentry/GeneralJournalEntries',
    idName: 'entryId',
    resultKey: 'generalJournalEntry',
    lines: { collection: 'generalJournalEntryLines', path: '/generaljournalentry/GeneralJournalEntryLines', parentField: 'EntryID' },
  }),
  defineTool({
    name: 'exact_create_general_journal_entry',
    title: 'Book general journal entry (Exact Online)',
    description: `Book an entry in a general (memorial) journal: an accrual, a correction, a reclassification. The lines must balance (debits positive, credits negative). Booked entries are corrected with a new entry, not deleted. ${WRITE_NOTE}`,
    inputShape: {
      journalCode: code(10, '90').describe('The general journal code (list_journals).'),
      date: dateSchema.describe('Entry date, YYYY-MM-DD.'),
      financialYear: year.optional().describe('Financial year (default from the date).'),
      financialPeriod: period.optional().describe('Financial period (default from the date).'),
      currency: currency.optional(),
      lines: z.array(journalLine).min(2).max(200),
    },
    annotations: WRITE_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Booked general journal entry.',
    upstream: [WRITE('POST', '/generaljournalentry/GeneralJournalEntries')],
    change: change('book', 'general_journal_entry', { journalCode: 'code', date: 'date', financialYear: 'number', financialPeriod: 'number', lines: 'count' }),
    check: journalCheck,
    handler: async (client, input) => createGeneralJournalEntry(client, input),
  }),
  listTool({
    name: 'exact_list_bank_entries',
    title: 'List bank entries (Exact Online)',
    description: 'Bank and payment service statements booked in bank journals: entry number, journal, year, period, opening and closing balance, status. Read only.',
    collection: 'bankEntries',
    path: '/financialtransaction/BankEntries',
    resultKey: 'bankEntries',
    shape: {
      financialYear: year.optional().describe('Financial year.'),
      financialPeriod: period.optional().describe('Financial period (with financialYear).'),
      journalCode: code(10, '20').optional().describe('Bank journal code.'),
    },
    conditions: input => [
      eqNumber('FinancialYear', input.financialYear as number | undefined),
      eqNumber('FinancialPeriod', input.financialPeriod as number | undefined),
      eqText('JournalCode', input.journalCode as string | undefined),
    ],
    check: yearWithPeriod,
  }),
  listTool({
    name: 'exact_list_gl_accounts',
    title: 'List general ledger accounts (Exact Online)',
    description: 'The chart of accounts, read only: code, description, type, balance sheet (B) or profit and loss (W), default VAT code and whether blocked. The chart of accounts cannot be changed here.',
    collection: 'glAccounts',
    path: '/financial/GLAccounts',
    resultKey: 'glAccounts',
    shape: {
      search: searchText(100).optional().describe('Search in code and description.'),
      balanceType: z.enum(['B', 'W']).optional().describe('B balance sheet, W profit and loss.'),
    },
    conditions: input => [search(['Code', 'Description'], input.search as string | undefined), eqText('BalanceType', input.balanceType as string | undefined)],
  }),
  listTool({
    name: 'exact_list_vat_codes',
    title: 'List VAT codes (Exact Online)',
    description: 'VAT codes with description, percentage and type, read only.',
    collection: 'vatCodes',
    path: '/vat/VATCodes',
    resultKey: 'vatCodes',
    shape: {},
    conditions: () => [],
  }),
  listTool({
    name: 'exact_list_journals',
    title: 'List journals (Exact Online)',
    description: 'Journals with code, description and type (10 cash, 12 bank, 20 sales, 22 purchase, 90 general), read only. Bank account numbers are never shown.',
    collection: 'journals',
    path: '/financial/Journals',
    resultKey: 'journals',
    shape: { type: z.literal([10, 12, 16, 20, 21, 22, 23, 90]).optional().describe('Only this type.') },
    conditions: input => [eqNumber('Type', input.type as number | undefined)],
  }),
  listTool({
    name: 'exact_list_payment_conditions',
    title: 'List payment conditions (Exact Online)',
    description: 'Payment conditions with code, description, payment days and discount, read only.',
    collection: 'paymentConditions',
    path: '/cashflow/PaymentConditions',
    resultKey: 'paymentConditions',
    shape: {},
    conditions: () => [],
  }),

  // -------------------------------------------------------------------------
  // Items

  listTool({
    name: 'exact_list_items',
    title: 'List items (Exact Online)',
    description: 'Items (goods and services): code, description, whether sold, purchased or kept in stock, unit, VAT code, cost and sales price, item group. Search in code and description.',
    collection: 'items',
    path: '/logistics/Items',
    resultKey: 'items',
    shape: {
      search: searchText(100).optional().describe('Search in code and description.'),
      salesOnly: z.boolean().optional().describe('Only items that are sold.'),
    },
    conditions: input => [search(['Code', 'Description'], input.search as string | undefined), input.salesOnly ? eqBool('IsSalesItem', true) : undefined],
  }),
  getTool({ name: 'exact_get_item', title: 'Get item (Exact Online)', description: 'One item.', collection: 'items', path: '/logistics/Items', idName: 'itemId', resultKey: 'item' }),
  defineTool({
    name: 'exact_create_item',
    title: 'Create item (Exact Online)',
    description: `Create an item (a good or a service). ${WRITE_NOTE}`,
    inputShape: { code: code(30, 'KOFFIE').describe('Item code (unique).').meta({ title: 'Varenummer' }), ...itemFields, description: text(60).min(1).describe('Description (name).') },
    annotations: WRITE_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Created item.',
    upstream: [WRITE('POST', '/logistics/Items')],
    change: change('create', 'item', { code: 'code', fields: 'fields' }),
    handler: async (client, input) => createItem(client, input),
  }),
  defineTool({
    name: 'exact_update_item',
    title: 'Update item (Exact Online)',
    description: `Change fields of an item; the answer holds the old values under before. ${WRITE_NOTE}`,
    inputShape: { itemId: guid('The item.'), code: code(30, 'KOFFIE').optional().describe('Item code.').meta({ title: 'Varenummer' }), ...itemFields },
    annotations: WRITE_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Updated item.',
    upstream: [READ(key('/logistics/Items', 'itemId')), WRITE('PUT', key('/logistics/Items', 'itemId'))],
    change: change('update', 'item', { itemId: 'guid', fields: 'fields' }),
    check: someChange('itemId'),
    handler: async (client, input) => updateItem(client, input),
  }),

  // -------------------------------------------------------------------------
  // Projects and time

  listTool({
    name: 'exact_list_projects',
    title: 'List projects (Exact Online)',
    description: 'Projects: code, description, type (2 fixed price, 3 time and material, 4 non billable, 5 prepaid), customer, manager, dates and budget. Filter by customer or search in code and description.',
    collection: 'projects',
    path: '/project/Projects',
    resultKey: 'projects',
    shape: {
      accountId: guid('Only this customer.').optional(),
      search: searchText(100).optional().describe('Search in code and description.'),
    },
    conditions: input => [eqGuid('Account', input.accountId as string | undefined), search(['Code', 'Description'], input.search as string | undefined)],
  }),
  getTool({ name: 'exact_get_project', title: 'Get project (Exact Online)', description: 'One project with budget, invoicing settings and notes.', collection: 'projects', path: '/project/Projects', idName: 'projectId', resultKey: 'project' }),
  defineTool({
    name: 'exact_create_project',
    title: 'Create project (Exact Online)',
    description: `Create a project. ${WRITE_NOTE}`,
    inputShape: {
      code: code(30, 'P2026-01').describe('Project code.').meta({ title: 'Projektnummer' }),
      description: text(255).min(1).describe('Description.'),
      type: z.literal(PROJECT_TYPES).describe('1 campaign, 2 fixed price, 3 time and material, 4 non billable, 5 prepaid.').meta({ title: 'Projekttype' }),
      ...projectFields,
    },
    annotations: WRITE_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Created project.',
    upstream: [WRITE('POST', '/project/Projects')],
    change: change('create', 'project', { code: 'code', type: 'number', accountId: 'guid', fields: 'fields' }),
    check: input => periodCheck(input, 'startDate', 'endDate'),
    handler: async (client, input) => createProject(client, input),
  }),
  defineTool({
    name: 'exact_update_project',
    title: 'Update project (Exact Online)',
    description: `Change fields of a project; the answer holds the old values under before. ${WRITE_NOTE}`,
    inputShape: { projectId: guid('The project.'), description: text(255).min(1).optional().describe('Description.'), ...projectFields },
    annotations: WRITE_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Updated project.',
    upstream: [READ(key('/project/Projects', 'projectId')), WRITE('PUT', key('/project/Projects', 'projectId'))],
    change: change('update', 'project', { projectId: 'guid', fields: 'fields' }),
    check: all(someChange('projectId'), input => periodCheck(input, 'startDate', 'endDate')),
    handler: async (client, input) => updateProject(client, input),
  }),
  listTool({
    name: 'exact_list_time_transactions',
    title: 'List time entries (Exact Online)',
    description: 'Time entries: date, employee, customer, project, hour type (item), hours, notes and status (1 draft, 2 rejected, 10 submitted, 20 final). Filter by project, employee, status or date.',
    collection: 'timeTransactions',
    path: '/project/TimeTransactions',
    resultKey: 'timeTransactions',
    shape: {
      projectId: guid('Only this project.').optional(),
      employeeId: guid('Only this employee.').optional(),
      status: z.literal(HOUR_STATUSES).optional().describe('1 draft, 2 rejected, 10 submitted, 20 final.'),
      ...dateRange('date'),
    },
    conditions: input => [
      eqGuid('Project', input.projectId as string | undefined),
      eqGuid('Employee', input.employeeId as string | undefined),
      eqNumber('HourStatus', input.status as number | undefined),
      dateFrom('Date', input.from as string | undefined),
      dateTo('Date', input.to as string | undefined),
    ],
    check: input => periodCheck(input),
  }),
  defineTool({
    name: 'exact_create_time_transaction',
    title: 'Write time (Exact Online)',
    description: `Write hours on a project or a customer, as a draft or submitted for approval. ${WRITE_NOTE}`,
    inputShape: {
      itemId: guid('The hour type (an item that is time, list_items).').meta({ title: 'Timetype' }),
      ...timeFields,
      quantity: z.number().finite().min(-1000).max(1000).describe('Hours.').meta({ title: 'Timer' }),
    },
    annotations: WRITE_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Wrote time.',
    upstream: [WRITE('POST', '/project/TimeTransactions')],
    change: change('create', 'time_transaction', { projectId: 'guid', accountId: 'guid', employeeId: 'guid', date: 'date', status: 'kind' }),
    check: input => (input.projectId === undefined && input.accountId === undefined ? 'Give projectId or accountId.' : undefined),
    handler: async (client, input) => createTimeTransaction(client, input),
  }),
  defineTool({
    name: 'exact_update_time_transaction',
    title: 'Update time entry (Exact Online)',
    description: `Change a time entry that is a draft or rejected, or submit it; refused once it is submitted or final. ${WRITE_NOTE}`,
    inputShape: { timeTransactionId: guid('The time entry.'), itemId: guid('The hour type.').optional().meta({ title: 'Timetype' }), ...timeFields },
    annotations: WRITE_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Updated time entry.',
    upstream: [READ(key('/project/TimeTransactions', 'timeTransactionId')), WRITE('PUT', key('/project/TimeTransactions', 'timeTransactionId'))],
    change: change('update', 'time_transaction', { timeTransactionId: 'guid', status: 'kind', fields: 'fields' }),
    check: someChange('timeTransactionId'),
    handler: async (client, input) => updateTimeTransaction(client, input),
  }),
  defineTool({
    name: 'exact_delete_time_transaction_draft',
    title: 'Delete draft time entry (Exact Online)',
    description: `Delete a time entry that is a draft, checked right before the delete; one that is rejected, submitted or final is refused. ${WRITE_NOTE}`,
    inputShape: { timeTransactionId: guid('The time entry.') },
    annotations: DELETE_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Deleted draft time entry.',
    upstream: [READ(key('/project/TimeTransactions', 'timeTransactionId')), WRITE('DELETE', key('/project/TimeTransactions', 'timeTransactionId'))],
    change: change('delete', 'time_transaction', { timeTransactionId: 'guid' }),
    handler: async (client, input) => deleteTimeTransactionDraft(client, input),
  }),

  // -------------------------------------------------------------------------
  // Documents

  listTool({
    name: 'exact_list_documents',
    title: 'List documents (Exact Online)',
    description: 'Documents (scanned invoices, receipts, contracts, letters): subject, type, date, relation, linked entry or invoice. Filter by relation, type, document date or the entry they belong to (entryId).',
    collection: 'documents',
    path: '/documents/Documents',
    resultKey: 'documents',
    shape: {
      accountId: guid('Only this relation.').optional(),
      type: z.number().int().min(1).max(100_000).optional().describe('Only this document type (list_document_types).'),
      entryId: guid('Only documents of this entry (EntryID of a purchase or sales entry or a transaction line).').optional(),
      ...dateRange('document date'),
    },
    conditions: input => [
      eqGuid('Account', input.accountId as string | undefined),
      eqGuid('FinancialTransactionEntryID', input.entryId as string | undefined),
      eqNumber('Type', input.type as number | undefined),
      dateFrom('DocumentDate', input.from as string | undefined),
      dateTo('DocumentDate', input.to as string | undefined),
    ],
    check: input => periodCheck(input),
  }),
  getTool({
    name: 'exact_get_document',
    title: 'Get document (Exact Online)',
    description: 'One document with the list of its attached files (id, name and size): get_attachment_file opens one.',
    collection: 'documents',
    path: '/documents/Documents',
    idName: 'documentId',
    resultKey: 'document',
    lines: { collection: 'documentAttachments', path: '/documents/DocumentAttachments', parentField: 'Document' },
  }),
  listTool({
    name: 'exact_list_document_types',
    title: 'List document types (Exact Online)',
    description: 'Document types (e.g. purchase invoice, contract) with their number, for create_document.',
    collection: 'documentTypes',
    path: '/documents/DocumentTypes',
    resultKey: 'documentTypes',
    shape: {},
    conditions: () => [],
  }),
  defineTool({
    name: 'exact_create_document',
    title: 'Create document (Exact Online)',
    description: `Create a document (for example a purchase invoice to book, or a contract) on a relation or project; with the file (a scanned purchase invoice, a receipt) in the same call, or attach it afterwards with attach_file. Book a purchase invoice on it with create_purchase_entry (documentId). ${WRITE_NOTE}`,
    inputShape: {
      subject: text(200).min(1).describe('Subject.'),
      type: z.number().int().min(1).max(100_000).describe('Document type (list_document_types).').meta({ title: 'Dokumenttype' }),
      documentDate: dateSchema.optional().describe('Document date, YYYY-MM-DD.'),
      accountId: guid('The relation.').optional(),
      contactId: guid('The contact person.').optional(),
      projectId: guid('The project.').optional(),
      body: text(10_000).optional().describe('Text of the document.'),
      ...fileShape(false),
    },
    check: input =>
      (input.fileName !== undefined || input.contentType !== undefined) && input.contentBase64 === undefined
        ? 'fileName and contentType go with contentBase64: give the file too, or leave them out.'
        : undefined,
    file: FILE_FIELD,
    annotations: WRITE_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Created document.',
    upstream: [WRITE('POST', '/documents/Documents'), WRITE('POST', '/documents/DocumentAttachments')],
    change: change('create', 'document', { type: 'number', accountId: 'guid', projectId: 'guid', documentDate: 'date' }),
    handler: async (client, input) => createDocument(client, input),
  }),
  defineTool({
    name: 'exact_attach_file',
    title: 'Attach file (Exact Online)',
    description: `Attach a file (a PDF, an image, a spreadsheet) to a document. At most 7 MB. ${WRITE_NOTE}`,
    inputShape: {
      documentId: guid('The document (create_document or list_documents).'),
      ...fileShape(true),
    },
    file: FILE_FIELD,
    annotations: WRITE_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Attached file.',
    upstream: [READ(key('/documents/Documents', 'documentId')), WRITE('POST', '/documents/DocumentAttachments')],
    change: change('attach', 'attachment', { documentId: 'guid' }),
    handler: async (client, input) => attachFile(client, input as never),
  }),

  // -------------------------------------------------------------------------
  // Reports

  defineTool({
    name: 'exact_get_balance_sheet',
    title: 'Balance sheet (Exact Online)',
    description:
      'The balance sheet accounts for a financial year (ReportingBalance, balance type B) in a fixed form: per general ledger account id, code, description, debit, credit and amount (debit minus credit), the periods added up; totals; the administration’s currency; the year, the periods and their first and last date. Period 0 holds the opening balances, so without fromPeriod the amounts are the balances at the end of toPeriod. A financial year need not be a calendar year. complete is false when the report has more rows than one answer reads. For a trial balance (saldobalance) with every account, opening balance, movement and closing balance, use get_trial_balance.',
    inputShape: {
      year: year.describe('Financial year.'),
      fromPeriod: z.number().int().min(0).max(99).optional().describe('First period (0 the opening balances; default all).'),
      toPeriod: period.optional().describe('Last period (default all).'),
    },
    outputShape: balanceSheetShape,
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Fetched the balance sheet.',
    upstream: [READ('/financial/ReportingBalance'), READ('/system/Divisions'), READ('/financial/FinancialPeriods')],
    check: periodOrder,
    handler: async (client, input) => reportingBalanceReport(client, 'B', input as { year: number; fromPeriod?: number; toPeriod?: number }),
  }),
  defineTool({
    name: 'exact_get_profit_and_loss',
    title: 'Profit and loss (Exact Online)',
    description:
      'The profit and loss accounts for a financial year (ReportingBalance, balance type W) in a fixed form: per general ledger account id, code, description, debit, credit and amount (debit minus credit), the periods added up; totals with profit (credit minus debit: positive a profit, negative a loss); the administration’s currency; the year, the periods and their first and last date. A financial year need not be a calendar year. complete is false when the report has more rows than one answer reads. For a trial balance (saldobalance) with every account, opening balance, movement and closing balance, use get_trial_balance.',
    inputShape: {
      year: year.describe('Financial year.'),
      fromPeriod: period.optional().describe('First period (default all).'),
      toPeriod: period.optional().describe('Last period (default all).'),
    },
    outputShape: profitAndLossShape,
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Fetched profit and loss.',
    upstream: [READ('/financial/ReportingBalance'), READ('/system/Divisions'), READ('/financial/FinancialPeriods')],
    check: periodOrder,
    handler: async (client, input) => reportingBalanceReport(client, 'W', input as { year: number; fromPeriod?: number; toPeriod?: number }),
  }),
  defineTool({
    name: 'exact_get_trial_balance',
    title: 'Trial balance (Exact Online)',
    description:
      'The trial balance (saldobalance, proefbalans) for a financial year in a fixed form: every general ledger account, balance sheet and profit and loss alike, with id, code, description, balance type, opening balance, debit, credit, movement and closing balance; totals; the administration’s currency; the year, the periods and their first and last date (ReportingBalance). The opening balance is the balance before fromPeriod: for balance sheet accounts from the opening balances in period 0, for profit and loss accounts from the year’s earlier periods. Debit, credit and movement cover fromPeriod to toPeriod, and the closing balance is the opening balance plus the movement. Amounts are debit minus credit. Without periods it covers the whole year. A financial year need not be a calendar year. complete is false when the report has more rows than one answer reads.',
    inputShape: {
      year: year.describe('Financial year.'),
      fromPeriod: period.optional().describe('First period of the movement (default 1: the opening balance is then the year’s opening balances).'),
      toPeriod: period.optional().describe('Last period (default all).'),
    },
    outputShape: trialBalanceShape,
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Fetched the trial balance.',
    upstream: [READ('/financial/ReportingBalance'), READ('/system/Divisions'), READ('/financial/FinancialPeriods')],
    check: periodOrder,
    handler: async (client, input) => trialBalanceReport(client, input as { year: number; fromPeriod?: number; toPeriod?: number }),
  }),

  // -------------------------------------------------------------------------
  // Payroll (read only)

  listTool({
    name: 'exact_list_employees',
    title: 'List employees (Exact Online)',
    description: 'Employees, read only: code, name, business e-mail and phone, start and end date, whether active. Private details and identification numbers are not listed.',
    collection: 'employees',
    path: '/payroll/Employees',
    resultKey: 'employees',
    shape: {
      search: searchText(100).optional().describe('Search in the full name.'),
      activeOnly: z.boolean().optional().describe('Only active employees.'),
    },
    conditions: input => [search(['FullName'], input.search as string | undefined), input.activeOnly ? eqBool('IsActive', true) : undefined],
  }),
  listTool({
    name: 'exact_list_employments',
    title: 'List employments (Exact Online)',
    description: 'Employments, read only: employee, employment number, start and end date and the reason it ended.',
    collection: 'employments',
    path: '/payroll/Employments',
    resultKey: 'employments',
    shape: { employeeId: guid('Only this employee.').optional() },
    conditions: input => [eqGuid('Employee', input.employeeId as string | undefined)],
  }),
  // -------------------------------------------------------------------------
  // Lines of sales invoices, sales orders and quotations (issue #6)

  defineTool({
    name: 'exact_change_sales_invoice_lines',
    title: 'Change sales invoice lines (Exact Online)',
    description: `Add, change and remove lines of a sales invoice that is not processed (status 10 draft or 20 open), in that order; the invoice is read and its status checked first, and every line named must be on it. A processed invoice is refused. The answer gives the invoice's status, amount and lines afterwards. Each change is sent once; if one fails, the error says what was done before it. ${WRITE_NOTE}`,
    inputShape: {
      invoiceId: guid('The sales invoice.'),
      add: z.array(invoiceLine).min(1).max(100).optional().describe('New lines.'),
      update: z.array(invoiceLine.partial().extend(titled({ lineId: guid('The line (ID from get_sales_invoice).') }))).min(1).max(100).optional().describe('Lines to change: lineId and the fields to change.'),
      remove: z.array(guid('A line to remove.')).min(1).max(100).optional().describe('Lines to remove.'),
    },
    annotations: WRITE_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Changed sales invoice lines.',
    upstream: [
      READ(key('/salesinvoice/SalesInvoices', 'invoiceId')),
      READ('/salesinvoice/SalesInvoiceLines'),
      WRITE('POST', '/salesinvoice/SalesInvoiceLines'),
      WRITE('PUT', key('/salesinvoice/SalesInvoiceLines', 'lineId')),
      READ(key('/salesinvoice/SalesInvoiceLines', 'lineId')),
      WRITE('DELETE', key('/salesinvoice/SalesInvoiceLines', 'lineId')),
    ],
    change: change('update', 'sales_invoice', { invoiceId: 'guid', add: 'count', update: 'count', remove: 'count' }),
    check: someLineChange,
    handler: async (client, input) => {
      const { invoiceId, ...rest } = input as Record<string, unknown> & { invoiceId: string };
      return changeLines(client, 'sales_invoice', { parentId: invoiceId, ...(rest as object) });
    },
  }),
  defineTool({
    name: 'exact_change_sales_order_lines',
    title: 'Change sales order lines (Exact Online)',
    description: `Add, change and remove lines of a sales order that is open or partly delivered (status 12 or 20), in that order. A line that was delivered or invoiced, wholly or in part, is refused, and so is a complete or cancelled order. The answer gives the order's status, amount and lines afterwards. Each change is sent once; if one fails, the error says what was done before it. ${WRITE_NOTE}`,
    inputShape: {
      orderId: guid('The sales order.'),
      add: z.array(orderLine).min(1).max(100).optional().describe('New lines.'),
      update: z.array(orderLine.partial().extend(titled({ lineId: guid('The line (ID from get_sales_order).') }))).min(1).max(100).optional().describe('Lines to change: lineId and the fields to change.'),
      remove: z.array(guid('A line to remove.')).min(1).max(100).optional().describe('Lines to remove.'),
    },
    annotations: WRITE_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Changed sales order lines.',
    upstream: [
      READ(key('/salesorder/SalesOrders', 'orderId')),
      READ('/salesorder/SalesOrderLines'),
      WRITE('POST', '/salesorder/SalesOrderLines'),
      WRITE('PUT', key('/salesorder/SalesOrderLines', 'lineId')),
      READ(key('/salesorder/SalesOrderLines', 'lineId')),
      WRITE('DELETE', key('/salesorder/SalesOrderLines', 'lineId')),
    ],
    change: change('update', 'sales_order', { orderId: 'guid', add: 'count', update: 'count', remove: 'count' }),
    check: someLineChange,
    handler: async (client, input) => {
      const { orderId, ...rest } = input as Record<string, unknown> & { orderId: string };
      return changeLines(client, 'sales_order', { parentId: orderId, ...(rest as object) });
    },
  }),
  defineTool({
    name: 'exact_change_quotation_lines',
    title: 'Change quotation lines (Exact Online)',
    description: `Add, change and remove lines of a quotation that is a draft or open (status 20 or 25), in that order; one that is printed, sent or decided is refused. The answer gives the quotation's status, amount and lines afterwards. Each change is sent once; if one fails, the error says what was done before it. ${WRITE_NOTE}`,
    inputShape: {
      quotationId: guid('The quotation.'),
      add: z.array(quotationLine).min(1).max(100).optional().describe('New lines.'),
      update: z.array(quotationLine.partial().extend(titled({ lineId: guid('The line (ID from get_quotation).') }))).min(1).max(100).optional().describe('Lines to change: lineId and the fields to change.'),
      remove: z.array(guid('A line to remove.')).min(1).max(100).optional().describe('Lines to remove.'),
    },
    annotations: WRITE_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Changed quotation lines.',
    upstream: [
      READ(key('/crm/Quotations', 'quotationId')),
      READ('/crm/QuotationLines'),
      WRITE('POST', '/crm/QuotationLines'),
      WRITE('PUT', key('/crm/QuotationLines', 'lineId')),
      READ(key('/crm/QuotationLines', 'lineId')),
      WRITE('DELETE', key('/crm/QuotationLines', 'lineId')),
    ],
    change: change('update', 'quotation', { quotationId: 'guid', add: 'count', update: 'count', remove: 'count' }),
    check: someLineChange,
    handler: async (client, input) => {
      const { quotationId, ...rest } = input as Record<string, unknown> & { quotationId: string };
      return changeLines(client, 'quotation', { parentId: quotationId, ...(rest as object) });
    },
  }),

  // -------------------------------------------------------------------------
  // Purchase invoices and purchase orders (issue #7)

  listTool({
    name: 'exact_list_purchase_invoices',
    title: 'List purchase invoices (Exact Online)',
    description: 'Purchase invoices in the purchase module (often made from a purchase order), without lines: entry number, type (8033 invoice, 8034 credit note, 8030/8031 direct), status (10 draft, 20 open, 50 processed), supplier, dates, currency and amounts. Booked purchase invoices from the purchase journal are in list_purchase_entries. Filter by supplier, status or invoice date.',
    collection: 'purchaseInvoices',
    path: '/purchase/PurchaseInvoices',
    resultKey: 'purchaseInvoices',
    shape: {
      supplierId: guid('Only this supplier.').optional(),
      status: z.literal([10, 20, 50]).optional().describe('10 draft, 20 open, 50 processed.'),
      ...dateRange('invoice date'),
    },
    conditions: input => [
      eqGuid('Supplier', input.supplierId as string | undefined),
      eqNumber('Status', input.status as number | undefined),
      dateFrom('InvoiceDate', input.from as string | undefined),
      dateTo('InvoiceDate', input.to as string | undefined),
    ],
    check: input => periodCheck(input),
  }),
  getTool({
    name: 'exact_get_purchase_invoice',
    title: 'Get purchase invoice (Exact Online)',
    description: 'One purchase invoice from the purchase module with its lines (item or purchase order line, quantity, price, VAT). Document is the document with the scanned invoice: get_document lists its files.',
    collection: 'purchaseInvoices',
    path: '/purchase/PurchaseInvoices',
    idName: 'purchaseInvoiceId',
    resultKey: 'purchaseInvoice',
    lines: { collection: 'purchaseInvoiceLines', path: '/purchase/PurchaseInvoiceLines', parentField: 'InvoiceID' },
  }),
  defineTool({
    name: 'exact_create_purchase_order',
    title: 'Create purchase order (Exact Online)',
    description: `Create a purchase order to a supplier with item lines. Nothing is sent to the supplier and nothing is paid. ${WRITE_NOTE}`,
    inputShape: {
      supplierId: guid('The supplier (list_accounts kind supplier).'),
      orderDate: dateSchema.optional().describe('Order date, YYYY-MM-DD (default today).'),
      receiptDate: dateSchema.optional().describe('Expected receipt date, YYYY-MM-DD.'),
      currency: currency.optional(),
      paymentCondition: code(2, '30').optional().describe('Payment condition (list_payment_conditions).'),
      description: text(255).optional().describe('Description.'),
      yourRef: text(30).optional().describe('Reference.'),
      remarks: text(4000).optional().describe('Remarks.'),
      warehouseId: guid('Warehouse the goods go to.').optional(),
      lines: z.array(purchaseOrderLine).min(1).max(200),
    },
    annotations: WRITE_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Created purchase order.',
    upstream: [WRITE('POST', '/purchaseorder/PurchaseOrders')],
    change: change('create', 'purchase_order', { supplierId: 'guid', orderDate: 'date', lines: 'count' }),
    check: input => periodCheck(input, 'orderDate', 'receiptDate'),
    handler: async (client, input) => createPurchaseOrder(client, input),
  }),
  defineTool({
    name: 'exact_update_purchase_order',
    title: 'Update purchase order (Exact Online)',
    description: `Change header fields of a purchase order that is open or partly received (order status 10 or 20); refused once it is complete or cancelled. The supplier cannot be changed. The answer holds the old values under before. ${WRITE_NOTE}`,
    inputShape: {
      purchaseOrderId: guid('The purchase order.'),
      orderDate: dateSchema.optional().describe('Order date, YYYY-MM-DD.'),
      receiptDate: dateSchema.optional().describe('Expected receipt date, YYYY-MM-DD.'),
      paymentCondition: code(2, '30').optional().describe('Payment condition.'),
      description: text(255).optional().describe('Description.'),
      yourRef: text(30).optional().describe('Reference.'),
      remarks: text(4000).optional().describe('Remarks.'),
    },
    annotations: WRITE_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Updated purchase order.',
    upstream: [READ(key('/purchaseorder/PurchaseOrders', 'purchaseOrderId')), WRITE('PUT', key('/purchaseorder/PurchaseOrders', 'purchaseOrderId'))],
    change: change('update', 'purchase_order', { purchaseOrderId: 'guid', fields: 'fields' }),
    check: someChange('purchaseOrderId'),
    handler: async (client, input) => updatePurchaseOrder(client, input),
  }),
  defineTool({
    name: 'exact_change_purchase_order_lines',
    title: 'Change purchase order lines (Exact Online)',
    description: `Change or remove lines of a purchase order that is open (order status 10); a line that was received or invoiced, wholly or in part, is refused, and an order keeps at least one line. Exact takes no new line on an existing order: make a new order for it. Each change is sent once; if one fails, the error says what was done before it. ${WRITE_NOTE}`,
    inputShape: {
      purchaseOrderId: guid('The purchase order.'),
      update: z.array(purchaseOrderLine.partial().extend(titled({ lineId: guid('The line (ID from get_purchase_order).') }))).min(1).max(100).optional().describe('Lines to change: lineId and the fields to change.'),
      remove: z.array(guid('A line to remove.')).min(1).max(100).optional().describe('Lines to remove.'),
    },
    annotations: WRITE_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Changed purchase order lines.',
    upstream: [
      READ(key('/purchaseorder/PurchaseOrders', 'purchaseOrderId')),
      READ('/purchaseorder/PurchaseOrderLines'),
      WRITE('PUT', key('/purchaseorder/PurchaseOrderLines', 'lineId')),
      READ(key('/purchaseorder/PurchaseOrderLines', 'lineId')),
      WRITE('DELETE', key('/purchaseorder/PurchaseOrderLines', 'lineId')),
    ],
    change: change('update', 'purchase_order', { purchaseOrderId: 'guid', update: 'count', remove: 'count' }),
    check: someLineChange,
    handler: async (client, input) => changePurchaseOrderLines(client, input as never),
  }),

  // -------------------------------------------------------------------------
  // Bank and cash entries (issue #8)

  getTool({
    name: 'exact_get_bank_entry',
    title: 'Get bank entry (Exact Online)',
    description: 'One booked bank statement entry with its lines (date, account, relation, amount, our reference). Bank account numbers are never shown.',
    collection: 'bankEntries',
    path: '/financialtransaction/BankEntries',
    idName: 'entryId',
    resultKey: 'bankEntry',
    lines: { collection: 'bankEntryLines', path: '/financialtransaction/BankEntryLines', parentField: 'EntryID' },
  }),
  listTool({
    name: 'exact_list_cash_entries',
    title: 'List cash entries (Exact Online)',
    description: 'Cash (petty cash) statements booked in cash journals: entry number, journal, year, period, opening and closing balance, status.',
    collection: 'cashEntries',
    path: '/financialtransaction/CashEntries',
    resultKey: 'cashEntries',
    shape: {
      financialYear: year.optional().describe('Financial year.'),
      financialPeriod: period.optional().describe('Financial period (with financialYear).'),
      journalCode: code(10, '10').optional().describe('Cash journal code.'),
    },
    conditions: input => [
      eqNumber('FinancialYear', input.financialYear as number | undefined),
      eqNumber('FinancialPeriod', input.financialPeriod as number | undefined),
      eqText('JournalCode', input.journalCode as string | undefined),
    ],
    check: yearWithPeriod,
  }),
  getTool({
    name: 'exact_get_cash_entry',
    title: 'Get cash entry (Exact Online)',
    description: 'One booked cash entry with its lines.',
    collection: 'cashEntries',
    path: '/financialtransaction/CashEntries',
    idName: 'entryId',
    resultKey: 'cashEntry',
    lines: { collection: 'cashEntryLines', path: '/financialtransaction/CashEntryLines', parentField: 'EntryID' },
  }),
  defineTool({
    name: 'exact_create_bank_entry',
    title: 'Book bank or cash entry (Exact Online)',
    description: `Book a bank or cash statement: lines on general ledger accounts, optionally on a relation (a customer's payment, a supplier paid, bank costs, a card purchase). The journal decides whether it is a bank or cash entry (list_journals, type 12 or 10). Positive amounts are money in, negative money out. With openingBalance and closingBalance, the opening balance plus the lines must make the closing balance. It books what happened on the account and moves no money: no bank account number is taken or sent. To mark one open invoice as paid, register_payment is simpler. Sent once: check list_bank_entries before repeating. ${WRITE_NOTE}`,
    inputShape: {
      journalCode: code(10, '20').describe('The bank or cash journal (list_journals, type 12 or 10).'),
      openingBalance: money.optional().describe('Opening balance of the statement (with closingBalance).'),
      closingBalance: money.optional().describe('Closing balance of the statement (with openingBalance).'),
      currency: currency.optional(),
      financialYear: year.optional().describe('Financial year (default from the dates).'),
      financialPeriod: period.optional().describe('Financial period (default from the dates).'),
      lines: z.array(bankLine).min(1).max(200),
    },
    annotations: WRITE_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Booked bank or cash entry.',
    upstream: [READ('/financial/Journals'), WRITE('POST', '/financialtransaction/BankEntries'), WRITE('POST', '/financialtransaction/CashEntries')],
    change: change('book', 'bank_entry', { journalCode: 'code', financialYear: 'number', financialPeriod: 'number', lines: 'count' }),
    check: input =>
      (input.openingBalance === undefined) !== (input.closingBalance === undefined) ? 'Give both openingBalance and closingBalance, or neither.' : undefined,
    handler: async (client, input) => createBankEntry(client, input as never),
  }),

  // -------------------------------------------------------------------------
  // Files, prices, subscriptions and payroll entries (issue #11)

  defineTool({
    name: 'exact_get_attachment_file',
    title: 'Get attached file (Exact Online)',
    description: `One file attached to a document (the attachment id from get_document): a scanned invoice, a receipt, a contract. Where the host gives links, the answer is the file's name, type and size and a short-lived link the person can open (a small image is also shown); otherwise the content comes base64-encoded, at most ${MAX_ATTACHMENT_BYTES / 1024 / 1024} MB. Nothing is kept.`,
    inputShape: { attachmentId: guid('The attachment (ID in the lines of get_document).') },
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Fetched attached file.',
    upstream: [READ(key('/documents/DocumentAttachments', 'attachmentId')), { access: 'read', method: 'GET', path: '/docs/SysAttachment.aspx' }],
    handler: async (client, input) => getAttachmentFile(client, input as { attachmentId: string }),
    openFile: async (client, input) => openAttachmentFile(client, input as { attachmentId: string }),
  }),
  listTool({
    name: 'exact_list_sales_item_prices',
    title: 'List sales prices (Exact Online)',
    description: 'Sales prices of items: the price per item, currency, unit and minimum quantity, valid from and until, and price agreements with one customer or project. Filter by item or customer.',
    collection: 'salesItemPrices',
    path: '/logistics/SalesItemPrices',
    resultKey: 'salesItemPrices',
    shape: {
      itemId: guid('Only this item.').optional(),
      accountId: guid('Only price agreements with this customer.').optional(),
    },
    conditions: input => [eqGuid('Item', input.itemId as string | undefined), eqGuid('Account', input.accountId as string | undefined)],
  }),
  defineTool({
    name: 'exact_create_sales_item_price',
    title: 'Create sales price (Exact Online)',
    description: `Create a sales price for an item: a general price, or a price agreement with one customer or project. ${WRITE_NOTE}`,
    inputShape: {
      itemId: guid('The item (list_items).'),
      price: money.describe('Price per unit, excluding VAT.'),
      currency: currency.optional(),
      accountId: guid('A customer, for a price agreement with that customer.').optional().meta({ title: 'Kunde' }),
      projectId: guid('A project, for a price on that project.').optional(),
      quantity: z.number().finite().min(0).max(1_000_000).optional().describe('Minimum quantity the price applies from.').meta({ title: 'Fra antal' }),
      unit: code(8, 'pc').optional().describe('Unit code (default the item’s).'),
      startDate: dateSchema.optional().describe('Valid from, YYYY-MM-DD.').meta({ title: 'Gyldig fra' }),
      endDate: dateSchema.optional().describe('Valid until, YYYY-MM-DD.').meta({ title: 'Gyldig til' }),
    },
    annotations: WRITE_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Created sales price.',
    upstream: [WRITE('POST', '/logistics/SalesItemPrices')],
    change: change('create', 'sales_item_price', { itemId: 'guid', accountId: 'guid', projectId: 'guid', startDate: 'date' }),
    check: input => periodCheck(input, 'startDate', 'endDate'),
    handler: async (client, input) => createSalesItemPrice(client, input),
  }),
  defineTool({
    name: 'exact_update_sales_item_price',
    title: 'Update sales price (Exact Online)',
    description: `Change the price, minimum quantity or validity of a sales price; the answer holds the old values under before. The item and customer stay as they are. ${WRITE_NOTE}`,
    inputShape: {
      priceId: guid('The sales price (list_sales_item_prices).'),
      price: money.optional().describe('Price per unit, excluding VAT.'),
      quantity: z.number().finite().min(0).max(1_000_000).optional().describe('Minimum quantity.').meta({ title: 'Fra antal' }),
      startDate: dateSchema.optional().describe('Valid from, YYYY-MM-DD.').meta({ title: 'Gyldig fra' }),
      endDate: dateSchema.optional().describe('Valid until, YYYY-MM-DD.').meta({ title: 'Gyldig til' }),
    },
    annotations: WRITE_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Updated sales price.',
    upstream: [READ(key('/logistics/SalesItemPrices', 'priceId')), WRITE('PUT', key('/logistics/SalesItemPrices', 'priceId'))],
    change: change('update', 'sales_item_price', { priceId: 'guid', fields: 'fields' }),
    check: all(someChange('priceId'), input => periodCheck(input, 'startDate', 'endDate')),
    handler: async (client, input) => updateSalesItemPrice(client, input),
  }),
  listTool({
    name: 'exact_list_subscriptions',
    title: 'List subscriptions (Exact Online)',
    description: 'Subscriptions (recurring invoicing): number, description, type, customer and invoice-to relation, start, end and cancellation date, invoiced up to, currency. Filter by customer. Read only.',
    collection: 'subscriptions',
    path: '/subscription/Subscriptions',
    resultKey: 'subscriptions',
    shape: { customerId: guid('Only this customer.').optional() },
    conditions: input => [eqGuid('OrderedBy', input.customerId as string | undefined)],
  }),
  getTool({
    name: 'exact_get_subscription',
    title: 'Get subscription (Exact Online)',
    description: 'One subscription with its lines (item, quantity, price, from and to). Read only.',
    collection: 'subscriptions',
    path: '/subscription/Subscriptions',
    idName: 'subscriptionId',
    resultKey: 'subscription',
    lines: { collection: 'subscriptionLines', path: '/subscription/SubscriptionLines', parentField: 'EntryID' },
  }),
  listTool({
    name: 'exact_list_variable_mutations',
    title: 'List variable payroll entries (Exact Online)',
    description: 'Variable payroll entries for a payroll year and period: employee, type (days or hours worked, ill, on leave, or a payroll component), value and description. Filter by employee, year and period.',
    collection: 'variableMutations',
    path: '/payroll/VariableMutations',
    resultKey: 'variableMutations',
    shape: {
      employeeId: guid('Only this employee.').optional(),
      payrollYear: year.optional().describe('Payroll year.'),
      payrollPeriod: z.number().int().min(1).max(53).optional().describe('Payroll period (with payrollYear).'),
    },
    conditions: input => [
      eqGuid('EmployeeID', input.employeeId as string | undefined),
      eqNumber('PayrollYear', input.payrollYear as number | undefined),
      eqNumber('PayrollPeriod', input.payrollPeriod as number | undefined),
    ],
    check: input => (input.payrollPeriod !== undefined && input.payrollYear === undefined ? 'Give payrollYear with payrollPeriod.' : undefined),
  }),
  defineTool({
    name: 'exact_create_variable_mutation',
    title: 'Enter payroll days or hours (Exact Online)',
    description: `Enter days or hours for an employee in a payroll period: worked, ill, on leave (care, partner, parental, maternity, unpaid). The employee's number is read from Exact. A payroll component (an amount such as a bonus or an allowance) cannot be entered here. ${WRITE_NOTE}`,
    inputShape: {
      employeeId: guid('The employee (list_employees).'),
      payrollYear: year.describe('Payroll year.'),
      payrollPeriod: z.number().int().min(1).max(53).describe('Payroll period.'),
      type: z
        .enum(Object.keys(VARIABLE_MUTATION_TYPES) as [VariableMutationType])
        .describe(`What is entered, one of: ${Object.keys(VARIABLE_MUTATION_TYPES).join(', ')}.`)
        .meta({ title: 'Slags' }),
      value: z.number().finite().min(-1000).max(1000).describe('The number of days or hours.'),
      description: text(255).optional().describe('Description.'),
      notes: text(4000).optional().describe('Notes.'),
    },
    annotations: WRITE_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Entered payroll days or hours.',
    upstream: [READ(key('/payroll/Employees', 'employeeId')), WRITE('POST', '/payroll/VariableMutations')],
    change: change('create', 'variable_mutation', { employeeId: 'guid', payrollYear: 'number', payrollPeriod: 'number', type: 'kind' }),
    handler: async (client, input) => createVariableMutation(client, input as never),
  }),
  defineTool({
    name: 'exact_update_variable_mutation',
    title: 'Update payroll days or hours (Exact Online)',
    description: `Change the value, description or notes of an entry of days or hours; an entry of a payroll component is refused. The answer holds the old values under before. ${WRITE_NOTE}`,
    inputShape: {
      mutationId: guid('The entry (list_variable_mutations).'),
      value: z.number().finite().min(-1000).max(1000).optional().describe('The number of days or hours.'),
      description: text(255).optional().describe('Description.'),
      notes: text(4000).optional().describe('Notes.'),
    },
    annotations: WRITE_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Updated payroll days or hours.',
    upstream: [READ(key('/payroll/VariableMutations', 'mutationId')), WRITE('PUT', key('/payroll/VariableMutations', 'mutationId'))],
    change: change('update', 'variable_mutation', { mutationId: 'guid', fields: 'fields' }),
    check: someChange('mutationId'),
    handler: async (client, input) => updateVariableMutation(client, input as never),
  }),

  // -------------------------------------------------------------------------
  // Overviews in a fixed form

  defineTool({
    name: 'exact_get_customer_overview',
    title: 'Customer overview (Exact Online)',
    description:
      'Everything about one customer in one answer, in a fixed form: code, name, status, e-mail and payment condition; what the customer owes per currency, of which overdue, and the oldest due date; the latest sales invoices; open quotations; open sales orders. Amounts are decimal strings with two decimals. Bank details are never shown.',
    inputShape: {
      accountId: guid('The customer (list_accounts).'),
      asOf: dateSchema.optional().describe('Count overdue from this date, YYYY-MM-DD (default today).'),
      recent: z.number().int().min(1).max(20).optional().describe('How many of the latest invoices (default 5).'),
    },
    outputShape: customerOverviewShape,
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Fetched customer overview.',
    upstream: [READ(key('/crm/Accounts', 'accountId')), READ('/cashflow/Receivables'), READ('/salesinvoice/SalesInvoices'), READ('/crm/Quotations'), READ('/salesorder/SalesOrders')],
    handler: async (client, input) => customerOverview(client, input as never),
  }),
  defineTool({
    name: 'exact_get_project_overview',
    title: 'Project overview (Exact Online)',
    description:
      'One project in one answer, in a fixed form: code, customer, manager and dates; the budget (amount, costs, revenue, hours); hours written by status (draft, submitted, approved) and per employee; hours left against the budget; the value of the hours. Amounts and hours are decimal strings with two decimals.',
    inputShape: {
      projectId: guid('The project (list_projects).'),
      to: dateSchema.optional().describe('Count hours up to and including this date, YYYY-MM-DD (default all).'),
    },
    outputShape: projectOverviewShape,
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Fetched project overview.',
    upstream: [READ(key('/project/Projects', 'projectId')), READ('/project/TimeTransactions'), READ('/system/Divisions')],
    handler: async (client, input) => projectOverview(client, input as never),
  }),
  defineTool({
    name: 'exact_get_financial_overview',
    title: 'Financial overview (Exact Online)',
    description:
      'How the business is doing, in one answer in a fixed form: the result (profit or loss) for a financial year and a range of its periods (without toPeriod, a running year up to and including the period of today), the same calendar dates one year earlier as periods of the previous financial year, and what customers owe and the company owes today by age group, per currency. A financial year need not be a calendar year and two years need not have the same periods: the comparison goes by dates, and the dates of both are given. Amounts are decimal strings with two decimals.',
    inputShape: {
      year: year.describe('Financial year.'),
      fromPeriod: period.optional().describe('First period (default all).'),
      toPeriod: period.optional().describe('Last period (default all).'),
      compareWithPreviousYear: z.boolean().optional().describe('Also the same periods of the previous year (default true).'),
    },
    outputShape: financialOverviewShape,
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Fetched financial overview.',
    upstream: [
      READ('/financial/ReportingBalance'),
      READ('/system/Divisions'),
      READ('/financial/FinancialPeriods'),
      READ('/read/financial/AgingReceivablesList'),
      READ('/read/financial/AgingPayablesList'),
    ],
    check: periodOrder,
    handler: async (client, input) => financialOverview(client, input as never),
  }),
  defineTool({
    name: 'exact_get_debtor_follow_up',
    title: 'Debtors to chase (Exact Online)',
    description:
      'Who to chase for payment, in one answer in a fixed form: every customer with an unpaid item (open or selected for collection) past its due date, with what is open and overdue per currency, the number of overdue invoices, the oldest due date and how many days overdue, the largest overdue amount first, and totals per currency. Credit notes lower the amounts. Amounts are decimal strings with two decimals.',
    inputShape: {
      asOf: dateSchema.optional().describe('Count overdue from this date, YYYY-MM-DD (default today).'),
      minDaysOverdue: z.number().int().min(0).max(3650).optional().describe('Only items more than this many days past due (default 0).'),
    },
    outputShape: debtorFollowUpShape,
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Fetched debtors to chase.',
    upstream: [READ('/cashflow/Receivables')],
    handler: async (client, input) => debtorFollowUp(client, input as never),
  }),
  defineTool({
    name: 'exact_get_cash_position',
    title: 'Cash position (Exact Online)',
    description:
      'How much money the company has in the books, in a fixed form: the balance of every bank, cash, credit card and payment service account at the end of a period of a financial year (without toPeriod, a running year up to the period of today), in the administration’s currency, with the total. What is booked, not what the bank shows today: statements not yet booked are not in it. Amounts are decimal strings with two decimals.',
    inputShape: {
      year: year.describe('Financial year.'),
      toPeriod: period.optional().describe('Balances at the end of this period (default the period of today in a running year, else the last).'),
    },
    outputShape: cashPositionShape,
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Fetched the cash position.',
    upstream: [READ('/financial/FinancialPeriods'), READ('/financial/GLAccounts'), READ('/financial/ReportingBalance'), READ('/system/Divisions')],
    handler: async (client, input) => cashPosition(client, input as never),
  }),
];

/** The fields the create and update tools can set: the names that may be logged (never their values). */
const UPDATE_FIELD_KEYS: ReadonlySet<string> = new Set(
  EXACT_TOOLS.filter(tool => tool.change && (tool.change.action === 'update' || tool.change.action === 'create')).flatMap(tool =>
    Object.keys(tool.inputShape).filter(name => !name.endsWith('Id') && name !== 'lines' && name !== 'contentBase64'),
  ),
);

/**
 * Validate a write call's input exactly as executeTool does before it sends
 * anything: the strict schema, then the tool's own cross-field check. Used
 * by the change resolution, so a call it accepts is one that would run.
 */
export function validateCall(tool: ToolDefinition, input: unknown): { ok: true; data: Record<string, unknown> } | { ok: false } {
  const parsed = tool.inputSchema.safeParse(input ?? {});
  if (!parsed.success) return { ok: false };
  const data = parsed.data as Record<string, unknown>;
  return tool.check?.(data) ? { ok: false } : { ok: true, data };
}

export function findTool(name: string): ToolDefinition | undefined {
  return EXACT_TOOLS.find(tool => tool.name === name);
}

/** The pseudonym of a value: HMAC-SHA-256 with the host's key, else SHA-256; 16 hex characters with a prefix. */
export function pseudonym(value: string, key?: string | Uint8Array): string {
  if (key !== undefined && key.length > 0) {
    return `hmac:${createHmac('sha256', key).update(value).digest('hex').slice(0, 16)}`;
  }
  return `sha256:${createHash('sha256').update(value).digest('hex').slice(0, 16)}`;
}

const KIND_VALUES = /^[A-Za-z][A-Za-z_-]{0,19}$/;
/** A code from the administration's own lists (a journal, an item, a project): letters, digits and a few signs, short. */
const CODE_VALUES = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,29}$/;

/**
 * The value of one log field when it has exactly the field's type; otherwise
 * undefined. Never a name, an amount or a text.
 */
export function logFieldValue(
  type: ExactLogFieldType,
  value: unknown,
  _pseudonymKey?: string | Uint8Array,
): string | number | boolean | undefined {
  switch (type) {
    case 'guid':
      return isGuid(value) ? value.toLowerCase() : undefined;
    case 'date':
      return isIsoDate(value) ? value : undefined;
    case 'count':
      return Array.isArray(value) ? value.length : undefined;
    case 'flag':
      return typeof value === 'boolean' ? value : undefined;
    case 'number':
      return typeof value === 'number' && Number.isSafeInteger(value) && Math.abs(value) < 1_000_000 ? value : undefined;
    case 'code':
      return typeof value === 'string' && CODE_VALUES.test(value) ? value : undefined;
    case 'kind':
      return typeof value === 'string' && KIND_VALUES.test(value) ? value : undefined;
    case 'fields': {
      // The whole validated input: the names of the fields given, never their values.
      if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
      const names = Object.keys(value)
        .filter(key => UPDATE_FIELD_KEYS.has(key) && (value as Record<string, unknown>)[key] !== undefined)
        .sort();
      return names.length > 0 ? names.join(',') : undefined;
    }
    default:
      return undefined;
  }
}

/** Validate the tool policy environment. Cheap; runs for every server instance. */
export function validateToolConfig(): void {
  validatePolicyConfig(EXACT_TOOLS.map(tool => tool.name));
}

/**
 * Startup checks for entry points (transports, gateway): tool policy plus a
 * writable audit log. The audit check is not repeated per HTTP request, so
 * read tools keep working if the log becomes unwritable later; write tools
 * then fail closed when their start record cannot be written.
 */
export function validateStartupConfig(): void {
  validateToolConfig();
  assertAuditLogWritable();
}

/** Tools enabled on this instance (EXACT_DISABLED_TOOLS removes them entirely). */
export function enabledTools(): ToolDefinition[] {
  return EXACT_TOOLS.filter(tool => !isToolDisabled(tool.name));
}

export function registerTools(server: McpServer, client: RedactingClient): void {
  validateToolConfig();
  for (const tool of enabledTools()) {
    server.registerTool(
      tool.name,
      {
        title: tool.title,
        description: tool.description,
        inputSchema: tool.inputSchema,
        ...(tool.outputSchema ? { outputSchema: tool.outputSchema } : {}),
        annotations: tool.annotations,
      },
      async (input: Record<string, unknown>) => {
        let result: { content: Array<{ type: 'text'; text: string }>; isError?: true; structuredContent?: Record<string, unknown> };
        try {
          // In a scope with this server's redactor, like a gateway call: audit records and context are redacted.
          const data = await runInCallScope({ redactor: client.redactor }, () => executeTool(tool, client, input));
          // Exact data can echo a token, in values or in object keys: redacted as data before it is serialised (a
          // serialised token is escaped and no longer matches), as on the gateway.
          result = mcpToolResult(tool, redactDeep(redactDeep(data, client.redactor), client.redactor));
        } catch (error) {
          // Central redaction with this instance's secrets: no error text reaches the client unredacted.
          result = { isError: true, content: [{ type: 'text' as const, text: formatUnknownError(error, client.redactor) }] };
        }
        // The same last check as the gateway: a result that still holds a whole secret is withheld whole.
        return leaksSecret(result, client.redactor) ? withheldResult() : result;
      },
    );
  }
}

/** Optional call context supplied by an embedding host. */
export interface CallContext {
  /** Caller identity, recorded in audit events. */
  caller?: string;
  /** Request id to reuse in audit events, for correlation with the host's own log. */
  requestId?: string;
}

function contextString(value: unknown, max: number): string | undefined {
  if (typeof value !== 'string') {
    return undefined;
  }
  // Redacted before it is cut short: a cut key would no longer match the redactor.
  const trimmed = redactInScope(value).trim();
  return trimmed ? trimmed.slice(0, max) : undefined;
}

/**
 * The audit's view of a call context. Nothing the host sends is kept in
 * clear: a request id may be any text (a name, a phone number, an address),
 * so the audit keeps its pseudonym, which still ties the lines of one call
 * together for the host that knows the key; without a request id the audit
 * makes one. The caller becomes a pseudonym the same way. Both are keyed
 * with the host's policy.pseudonymKey when given.
 */
export function normaliseCallContext(context: unknown): { requestId: string; caller?: string } {
  const value = (context && typeof context === 'object' ? context : {}) as Record<string, unknown>;
  const key = currentInstancePolicy()?.pseudonymKey;
  const given = typeof value.requestId === 'string' && value.requestId.length > 0 ? value.requestId.slice(0, 1000) : undefined;
  const requestId = given === undefined ? newRequestId() : pseudonym(given, key);
  const caller = contextString(value.caller, 320);
  return {
    requestId,
    ...(caller === undefined ? {} : { caller: pseudonym(caller, key) }),
  };
}

/**
 * Run one validated tool call through the instance policy and the audit
 * log. Used by both the MCP server and the gateway entry point.
 */
export async function executeTool(
  tool: ToolDefinition,
  client: RedactingClient,
  input: Record<string, unknown>,
  context?: CallContext,
  run: (client: UpstreamClient, input: Record<string, unknown>) => Promise<unknown> = (c, i) => tool.handler(c, i as never),
): Promise<unknown> {
  const { requestId, caller } = normaliseCallContext(context);
  const target = auditTarget(input);
  const { redactor } = client;

  const policy = checkToolPolicy(tool.name, tool.annotations.readOnlyHint);
  const inputPolicy = policy.allowed ? checkInputPolicy(tool.name, input) : policy;
  const refusal = inputPolicy.allowed ? tool.check?.(input) : undefined;
  if (!inputPolicy.allowed || refusal) {
    const reason = inputPolicy.allowed ? (refusal as string) : inputPolicy.reason;
    await writeAuditEvent({ requestId, tool: tool.name, caller, action: 'policy_denied', target, reason }, { redactor });
    throw new Error(reason);
  }

  // Write tools fail closed: no write runs without its start record.
  await writeAuditEvent(
    { requestId, tool: tool.name, caller, action: 'start', target, reason: policy.reason },
    { required: !tool.annotations.readOnlyHint, redactor },
  );
  const startedAt = performance.now();

  try {
    const handlerClient = tool.annotations.readOnlyHint ? readOnlyClient(client, tool.name) : client;
    const result = await run(handlerClient, input);
    await writeAuditEvent({
      requestId,
      tool: tool.name,
      caller,
      action: 'finish',
      target,
      status: 'ok',
      durationMs: Math.round(performance.now() - startedAt),
    }, { redactor });
    return result;
  } catch (error) {
    await writeAuditEvent({
      requestId,
      tool: tool.name,
      caller,
      action: 'error',
      target,
      status: 'error',
      durationMs: Math.round(performance.now() - startedAt),
      error,
    }, { redactor });
    throw error;
  }
}

/** Why a call was rejected before it ran: a fixed code, never text from the caller. */
export type RejectionCode = 'unknown_tool' | 'invalid_input';

/**
 * Audit a call rejected before execution (unknown tool or invalid input).
 * The record holds only what we wrote: a known tool name (an unknown one is
 * recorded as `unknown` with a pseudonym of what was given), the argument
 * names that the tool's schema knows, the number of other arguments, and a
 * fixed code. A caller can put a name or a text anywhere, so nothing it
 * chose is logged in clear.
 */
export async function auditRejectedCall(
  toolName: string,
  input: unknown,
  code: RejectionCode,
  context?: unknown,
): Promise<void> {
  const { requestId, caller } = normaliseCallContext(context);
  const tool = typeof toolName === 'string' ? findTool(toolName) : undefined;
  const known = new Set(tool ? Object.keys(tool.inputShape) : []);
  const keys = input && typeof input === 'object' && !Array.isArray(input) ? Object.keys(input) : [];
  const fields = keys.filter(key => known.has(key)).sort();
  await writeAuditEvent({
    requestId,
    tool: tool ? tool.name : 'unknown',
    caller,
    action: 'rejected',
    target: {
      ...(tool ? {} : { toolPseudonym: pseudonym(String(toolName).slice(0, 200)) }),
      fields,
      otherFields: keys.length - fields.length,
    },
    reason: code,
  });
}

/** Compact JSON (no pretty-printing): indentation only costs tokens. */
export function compactJson(data: unknown): string {
  return JSON.stringify(data ?? null);
}

/** Given first when an answer did not fit the tool's fixed form: our own text. The data follows as text only. */
export const OUTPUT_NOT_IN_FORM_NOTE =
  'The answer did not fit the fixed form of this tool, so it is given as text only. The data below is what Exact Online gave.';

export function mcpToolResult(tool: ToolDefinition, data: unknown) {
  const content: Array<{ type: 'text'; text: string }> = [{ type: 'text', text: compactJson(data) }];
  if (tool.returnsUpstreamContent) {
    content.push({ type: 'text', text: UNTRUSTED_RESULT_NOTE });
  }
  if (!tool.outputSchema) return { content };
  // The SDK client checks structuredContent against the listed form, so an answer that does not fit goes as text.
  if (!tool.outputSchema.safeParse(data).success) {
    return { isError: true as const, content: [{ type: 'text' as const, text: OUTPUT_NOT_IN_FORM_NOTE }, ...content] };
  }
  return { content, structuredContent: data as Record<string, unknown> };
}
