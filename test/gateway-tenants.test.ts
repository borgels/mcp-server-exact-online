import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { API_KEY_HEADER, ExactClient } from '../src/exact/client.js';
import { createExactGateway, exactGatewayTools, exactToolCatalog, type GatewayJsonObject } from '../src/gateway.js';
import { EXACT_TOOLS, pseudonym } from '../src/tools/exact.js';
import { accessTokenFor, rotatedFor, BASE, DIVISION, CLIENT_ID, CLIENT_SECRET, TOKEN_URL, auditLines, connect, stubFetch, texts, testGateway, testClient, withToken, CONTACT_CREATED, API, g } from './helpers.js';

const originalEnv = { ...process.env };
let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'exact-mcp-'));
  for (const name of Object.keys(process.env)) {
    if (name.startsWith('EXACT_')) {
      delete process.env[name];
    }
  }
});

afterEach(() => {
  process.env = { ...originalEnv };
  rmSync(dir, { recursive: true, force: true });
});

/** Placeholder credentials, built at runtime: long enough to be redacted by value. */
const fakeKey = (label: string) => `${label}-${'x'.repeat(12)}`;
// Keys with no piece of six characters in common: an audit record also has any such piece of its own key redacted.
const KEY_A = 'omega-0123456789-kq'; // gitleaks:allow (a test value, not a key)
const KEY_B = 'bravo-zyxwvutsrq-MP';
const ENV_KEY = 'envkey-ABCDEFGHIJ-77'; // gitleaks:allow (a test value, not a key)

/** Upstream that answers every request with an error body echoing `echo`. */
function echoingFetch(echo: string) {
  return vi.fn(
    async () =>
      new Response(`upstream rejected credentials ${echo}`, { status: 400, headers: { 'content-type': 'text/plain' } }),
  ) as unknown as typeof fetch;
}

function headersOf(init?: RequestInit): Record<string, string> {
  return (init?.headers ?? {}) as Record<string, string>;
}

describe('explicit gateway credentials', () => {
  const base = { division: DIVISION, region: 'nl' as const, clientId: CLIENT_ID, clientSecret: CLIENT_SECRET };
  it('requires the division, the region, the client id and secret and the refresh token, and ignores the environment', () => {
    process.env.EXACT_DIVISION = String(DIVISION);
    process.env.EXACT_REGION = 'nl';
    process.env.EXACT_CLIENT_ID = CLIENT_ID;
    process.env.EXACT_CLIENT_SECRET = CLIENT_SECRET;
    process.env.EXACT_REFRESH_TOKEN = ENV_KEY;

    expect(() => createExactGateway({ ...base } as never)).toThrow(/requires options\.refreshToken/);
    expect(() => createExactGateway({ ...base, refreshToken: '  ' })).toThrow(/requires options\.refreshToken/);
    expect(() => createExactGateway({ ...base, clientSecret: '', refreshToken: KEY_A })).toThrow(/requires options\.clientSecret/);
    expect(() => createExactGateway({ ...base, clientId: undefined, refreshToken: KEY_A } as never)).toThrow(/requires options\.clientId/);
    expect(() => createExactGateway({ ...base, clientId: 'with space', refreshToken: KEY_A })).toThrow(/requires options\.clientId/);
    expect(() => createExactGateway({ ...base, division: 'abc', refreshToken: KEY_A })).toThrow(/requires options\.division/);
    expect(() => createExactGateway({ ...base, division: 0, refreshToken: KEY_A })).toThrow(/requires options\.division/);
    expect(() => createExactGateway({ ...base, division: undefined, refreshToken: KEY_A } as never)).toThrow(/requires options\.division/);
    expect(() => createExactGateway({ ...base, region: 'dk', refreshToken: KEY_A } as never)).toThrow(/requires options\.region/);
    expect(() => createExactGateway({ ...base, region: undefined, refreshToken: KEY_A } as never)).toThrow(/requires options\.region/);
    expect(() => createExactGateway({ ...base, refreshToken: CLIENT_SECRET })).toThrow();
    expect(() => createExactGateway(undefined as never)).toThrow(/requires options\.clientSecret/);
  });

  it('makes every API request in the instance’s own division, and no tool takes a division', async () => {
    const fetchImpl = vi.fn(async (input: string | URL | Request) =>
      String(input).includes('/current/Me')
        ? Response.json({ d: { results: [{ CurrentDivision: 999 }] } })
        : Response.json({ d: { results: [{ Code: DIVISION, Description: 'Testfirma B.V.', Country: 'NL', Currency: 'EUR', Status: 1 }] } }),
    );
    const gw = testGateway({ accessToken: KEY_A, fetchImpl });
    const result = await gw.callTool('check_connection', {});
    expect(result.structuredContent).toMatchObject({ connected: true, division: { Code: DIVISION, Description: 'Testfirma B.V.' } });
    const urls = (fetchImpl.mock.calls as unknown as Array<[string]>).map(([url]) => url);
    expect(urls[1]).toContain(`/api/v1/${DIVISION}/system/Divisions?`);
    expect(decodeURIComponent(urls[1] ?? '')).toContain(`Code eq ${DIVISION}`);
    // No tool takes a division: an argument naming one is refused before anything is sent.
    expect((await gw.callTool('list_sales_invoices', { division: 1 })).isError).toBe(true);
    expect(exactGatewayTools.some(tool => 'division' in ((tool.inputSchema.properties as object | undefined) ?? {}))).toBe(false);
  });

  it('gives a reason when the user can no longer open the division', async () => {
    const fetchImpl = vi.fn(async (input: string | URL | Request) =>
      String(input).includes('/current/Me') ? Response.json({ d: { results: [{ CurrentDivision: 999 }] } }) : Response.json({ d: { results: [] } }),
    );
    const result = await testGateway({ accessToken: KEY_A, fetchImpl }).callTool('check_connection', {});
    expect(result.structuredContent).toMatchObject({ connected: false, reason: 'division_not_accessible' });
  });

  it('gives a reason when Exact refuses the refresh token', async () => {
    const fetchImpl = (async () => new Response('{"error":"invalid_grant"}', { status: 400 })) as typeof fetch;
    const gw = createExactGateway({ ...base, refreshToken: KEY_A, fetchImpl });
    const result = await gw.callTool('check_connection', {});
    expect(result.structuredContent).toMatchObject({ connected: false, reason: 'access_refused', httpStatus: 400 });
    expect(JSON.stringify(result)).not.toContain('invalid_grant');
  });

  it('hands the host each new refresh token, as Exact rotates them', async () => {
    const saved: string[] = [];
    const fetchImpl = stubFetch({ [`GET ${API}/logistics/Items(guid'${g(12)}')`]: { body: { d: { ID: g(12) } } } });
    const gw = createExactGateway({ ...base, refreshToken: KEY_A, fetchImpl: withToken(fetchImpl), onRefreshToken: token => void saved.push(token) });
    await gw.callTool('get_item', { itemId: g(12) });
    expect(saved).toEqual([rotatedFor(KEY_A)]);
  });

  it('uses the region’s own site for the API and the token', async () => {
    const urls: string[] = [];
    const fetchImpl = (async (input: string | URL | Request) => {
      urls.push(String(input));
      return String(input).endsWith('/api/oauth2/token')
        ? Response.json({ access_token: accessTokenFor(KEY_A), expires_in: '600' })
        : Response.json({ d: { ID: g(12) } });
    }) as typeof fetch;
    const gw = createExactGateway({ ...base, region: 'uk', refreshToken: KEY_A, fetchImpl });
    await gw.callTool('get_item', { itemId: g(12) });
    expect(urls).toEqual([
      'https://start.exactonline.co.uk/api/oauth2/token',
      `https://start.exactonline.co.uk/api/v1/${DIVISION}/logistics/Items(guid'${g(12)}')`,
    ]);
  });

  it('never reads credential variables from process.env, even when they are set', async () => {
    const reads = new Set<string>();
    const env = {
      ...process.env,
      EXACT_DIVISION: '777',
      EXACT_REGION: 'be',
      EXACT_CLIENT_ID: 'env-client',
      EXACT_CLIENT_SECRET: 'env-secret-0123456789', // gitleaks:allow (a test value, not a key)
      EXACT_REFRESH_TOKEN: ENV_KEY,
      EXACT_BASE_URL: BASE,
    };
    process.env = new Proxy(env, {
      get(target, property, receiver) {
        if (typeof property === 'string') {
          reads.add(property);
        }
        return Reflect.get(target, property, receiver);
      },
    });

    expect(() => createExactGateway({ clientId: CLIENT_ID } as never)).toThrow(/requires options.clientSecret/);

    const fetchImpl = stubFetch({ [`GET ${API}/logistics/Items(guid'${g(12)}')`]: { body: { d: { ID: g(12) } } } });
    const gw = createExactGateway({ ...base, refreshToken: KEY_A, fetchImpl: withToken(fetchImpl) });
    const result = await gw.callTool('get_item', { itemId: g(12) });
    expect(result.isError).toBeUndefined();
    expect(headersOf(fetchImpl.mock.calls[0]?.[1])[API_KEY_HEADER]).toBe(`Bearer ${accessTokenFor(KEY_A)}`);

    for (const name of [
      'EXACT_DIVISION',
      'EXACT_REGION',
      'EXACT_CLIENT_ID',
      'EXACT_CLIENT_SECRET',
      'EXACT_REFRESH_TOKEN',
      'EXACT_BASE_URL',
      'EXACT_TOKEN_URL',
    ]) {
      expect(reads.has(name), name).toBe(false);
    }
  });

  it('still reads credentials from the environment in the standalone client', async () => {
    process.env.EXACT_DIVISION = String(DIVISION);
    process.env.EXACT_CLIENT_ID = 'env-client';
    process.env.EXACT_CLIENT_SECRET = 'env-secret-0123456789'; // gitleaks:allow (a test value, not a key)
    process.env.EXACT_REFRESH_TOKEN = ENV_KEY;
    const token = vi.fn(async (_input: unknown, init?: RequestInit) => {
      // The app's client id and secret go in the form body, as Exact takes them.
      const form = new URLSearchParams(String(init?.body));
      expect(Object.fromEntries(form)).toEqual({
        grant_type: 'refresh_token',
        refresh_token: ENV_KEY,
        client_id: 'env-client',
        client_secret: 'env-secret-0123456789', // gitleaks:allow (a test value, not a key)
      });
      expect((init?.headers as Record<string, string>).Authorization).toBeUndefined();
      return Response.json({ access_token: accessTokenFor(ENV_KEY), expires_in: '600' });
    });
    const api = vi.fn(async () => Response.json({ d: { ID: g(1) } }));
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) =>
      String(input) === TOKEN_URL ? token(input, init) : api()) as typeof fetch;
    await new ExactClient({ fetchImpl }).get(`/logistics/Items(guid'${g(1)}')`);
    expect(token).toHaveBeenCalledTimes(1);
    expect(api).toHaveBeenCalledTimes(1);
  });
});

describe('per-instance redaction', () => {
  it('redacts each instance’s own key in its tool results', async () => {
    const a = testGateway({ accessToken: KEY_A, baseUrl: BASE, fetchImpl: echoingFetch(KEY_A) });
    const b = testGateway({ accessToken: KEY_B, baseUrl: BASE, fetchImpl: echoingFetch(KEY_B) });

    const resultA = texts(await a.callTool('get_item', { itemId: g(12) })).join(' ');
    const resultB = texts(await b.callTool('get_item', { itemId: g(12) })).join(' ');
    // The echoing error body is never read into the result; the key is not there in any form.
    expect(resultA).not.toContain(KEY_A);
    expect(resultB).not.toContain(KEY_B);
  });

  it('keeps redactors separate: an instance holds only its own secrets', () => {
    const a = testClient({ accessToken: KEY_A, baseUrl: BASE, credentialEnv: {} });
    const b = testClient({ accessToken: KEY_B, baseUrl: BASE, credentialEnv: {} });
    expect(a.redactor.hasSecret(KEY_A)).toBe(true);
    expect(a.redactor.hasSecret(KEY_B)).toBe(false);
    expect(b.redactor.hasSecret(KEY_B)).toBe(true);
    expect(b.redactor.hasSecret(KEY_A)).toBe(false);
    // B neither knows nor needs A's key: its text is only redacted for its own.
    expect(b.redactor.redact(`a=${KEY_A} b ${KEY_B}`)).toBe(`a=${KEY_A} b ‹redacted›`);
  });

  it('does not accumulate keys of earlier instances', () => {
    for (let index = 0; index < 200; index += 1) {
      testGateway({ accessToken: `short-lived-key-${index}`, baseUrl: BASE });
    }
    const fresh = testClient({ accessToken: KEY_A, baseUrl: BASE, credentialEnv: {} });
    expect(fresh.redactor.redact('short-lived-key-7')).toBe('short-lived-key-7');
    // 200 instances, each checking its key against the tool list: slow on a busy runner, not a hang.
  }, 60_000);

  it('redacts audit records with the key of the instance that ran the call', async () => {
    process.env.EXACT_AUDIT_LOG = join(dir, 'audit.jsonl');
    const failing = (key: string) =>
      vi.fn(async () => {
        throw new TypeError(`connection refused while sending ${key}`);
      }) as unknown as typeof fetch;
    const a = testGateway({ accessToken: KEY_A, baseUrl: BASE, fetchImpl: failing(KEY_A), maxAttempts: 1 });
    const b = testGateway({ accessToken: KEY_B, baseUrl: BASE, fetchImpl: failing(KEY_B), maxAttempts: 1 });
    await a.callTool('get_item', { itemId: g(12) }, { requestId: 'a' });
    await b.callTool('get_item', { itemId: g(12) }, { requestId: 'b' });

    const errors = auditLines(process.env.EXACT_AUDIT_LOG).filter(line => line.action === 'error');
    expect(errors.map(line => line.requestId)).toEqual([pseudonym('a'), pseudonym('b')]);
    const log = JSON.stringify(errors);
    expect(log).not.toContain(KEY_A);
    expect(log).not.toContain(KEY_B);
  });

  it('redacts with the server client’s key on the MCP path', async () => {
    const tool = EXACT_TOOLS.find(t => t.name === 'exact_get_item')!;
    const original = tool.handler;
    tool.handler = async () => {
      throw new Error('failed with test-api-key-0001');
    };
    try {
      const { mcpClient } = await connect();
      const result = await mcpClient.callTool({ name: 'exact_get_item', arguments: { itemId: g(12) } });
      expect(texts(result).join(' ')).not.toContain('test-api-key-0001');
    } finally {
      tool.handler = original;
    }
  });

  it('lets a dropped instance and its key be garbage collected', async () => {
    setFlagsFromString('--expose-gc');
    const gc = runInNewContext('gc') as () => void;
    let gateway: ReturnType<typeof createExactGateway> | undefined = testGateway({
      accessToken: fakeKey('qzvwkdrop'),
      baseUrl: BASE,
    });
    const ref = new WeakRef(gateway);
    gateway = undefined;
    for (let attempt = 0; attempt < 10 && ref.deref(); attempt += 1) {
      await new Promise(resolve => setImmediate(resolve));
      gc();
    }
    expect(ref.deref()).toBeUndefined();
  });
});

/** A processed (booked) invoice in catalogFetch; every other record is a draft or open. */
const BOOKED = g(7);
/** The GUID a created record gets in catalogFetch. */
const CREATED = g(3);
/** Values for path segments that are not inputs. */
const READ_BACK: Record<string, string> = { division: String(DIVISION), lineId: g(50) };

const itemLine = { itemId: g(40), quantity: 2, unitPrice: 100 };
const entryLine = { glAccountId: g(41), amount: 100, vatCode: '2' };

/** Sample input per tool, used to check each tool's declared upstream requests. */
const SAMPLE_INPUTS: Record<string, GatewayJsonObject> = {
  check_connection: {},
  get_division: {},
  list_accounts: { search: 'Jansen', kind: 'customer' },
  get_account: { accountId: g(21) },
  create_account: { name: 'Nieuwe klant', status: 'customer' },
  update_account: { accountId: g(21), email: 'info@voorbeeld.test' },
  list_contacts: { accountId: g(21) },
  get_contact: { contactId: g(22) },
  create_contact: { accountId: g(21), firstName: 'Jan' },
  update_contact: { contactId: g(22), phone: '+31 20 000 0000' },
  list_sales_invoices: { status: 20, from: '2026-01-01', to: '2026-03-31' },
  get_sales_invoice: { invoiceId: g(3) },
  create_sales_invoice: { orderedById: g(21), journal: '70', lines: [itemLine] },
  update_sales_invoice: { invoiceId: g(3), yourRef: 'PO 12' },
  delete_sales_invoice_draft: { invoiceId: g(3) },
  process_sales_invoice: { invoiceId: g(3), sendEmail: true },
  list_sales_entries: { customerId: g(21) },
  get_sales_entry: { entryId: g(5) },
  create_sales_entry: { customerId: g(21), journal: '70', lines: [entryLine] },
  list_purchase_entries: { status: 20 },
  get_purchase_entry: { entryId: g(6) },
  create_purchase_entry: { supplierId: g(23), journal: '60', yourRef: 'F-1001', lines: [entryLine] },
  list_sales_orders: { status: 12 },
  get_sales_order: { orderId: g(8) },
  create_sales_order: { orderedById: g(21), lines: [itemLine] },
  update_sales_order: { orderId: g(8), deliveryDate: '2026-12-01' },
  list_purchase_orders: { supplierId: g(23) },
  get_purchase_order: { purchaseOrderId: g(10) },
  list_quotations: { status: 20 },
  get_quotation: { quotationId: g(9) },
  create_quotation: { orderAccountId: g(21), lines: [itemLine] },
  update_quotation: { quotationId: g(9), description: 'Montage' },
  delete_quotation_draft: { quotationId: g(9) },
  accept_quotation: { quotationId: g(9), action: 'sales_order' },
  reject_quotation: { quotationId: g(9) },
  list_receivables: { status: 20 },
  list_payments: { dueTo: '2026-12-31' },
  register_payment: { kind: 'receivable', openItemId: g(30), journalCode: '20', date: '2026-11-25' },
  get_aged_receivables: {},
  get_aged_payables: { accountId: g(23) },
  list_transaction_lines: { financialYear: 2026, financialPeriod: 10 },
  list_general_journal_entries: { financialYear: 2026 },
  get_general_journal_entry: { entryId: g(11) },
  create_general_journal_entry: {
    journalCode: '90',
    date: '2026-11-20',
    lines: [
      { glAccountId: g(41), amount: 100 },
      { glAccountId: g(42), amount: -100 },
    ],
  },
  list_bank_entries: { journalCode: '20' },
  list_gl_accounts: { balanceType: 'W' },
  list_vat_codes: {},
  list_journals: { type: 20 },
  list_payment_conditions: {},
  list_items: { search: 'koffie' },
  get_item: { itemId: g(12) },
  create_item: { code: 'KOFFIE', description: 'Koffie' },
  update_item: { itemId: g(12), barcode: '8710000000000' },
  list_projects: { accountId: g(21) },
  get_project: { projectId: g(13) },
  create_project: { code: 'P1', description: 'Verbouwing', type: 3 },
  update_project: { projectId: g(13), endDate: '2026-12-31' },
  list_time_transactions: { projectId: g(13) },
  create_time_transaction: { itemId: g(40), quantity: 2, projectId: g(13) },
  update_time_transaction: { timeTransactionId: g(14), quantity: 3 },
  delete_time_transaction_draft: { timeTransactionId: g(14) },
  list_documents: { accountId: g(21) },
  get_document: { documentId: g(15) },
  list_document_types: {},
  create_document: { subject: 'Factuur leverancier', type: 20 },
  attach_file: { documentId: g(15), fileName: 'factuur.pdf', contentBase64: 'JVBERi0xLjQK' },
  get_balance_sheet: { year: 2026 },
  get_profit_and_loss: { year: 2026, fromPeriod: 1, toPeriod: 10 },
  get_trial_balance: { year: 2026, fromPeriod: 4, toPeriod: 10 },
  list_employees: { activeOnly: true },
  list_employments: {},
  change_sales_invoice_lines: { invoiceId: g(3), add: [itemLine] },
  change_sales_order_lines: { orderId: g(8), add: [itemLine] },
  change_quotation_lines: { quotationId: g(9), add: [itemLine] },
  list_purchase_invoices: { status: 20 },
  get_purchase_invoice: { purchaseInvoiceId: g(16) },
  create_purchase_order: { supplierId: g(23), lines: [{ itemId: g(40), quantity: 5 }] },
  update_purchase_order: { purchaseOrderId: g(10), receiptDate: '2026-12-10' },
  change_purchase_order_lines: { purchaseOrderId: g(10), update: [{ lineId: g(50), quantity: 4 }] },
  get_bank_entry: { entryId: g(17) },
  list_cash_entries: { financialYear: 2026 },
  get_cash_entry: { entryId: g(18) },
  create_bank_entry: { journalCode: '20', lines: [{ date: '2026-11-25', glAccountId: g(43), amount: 121, accountId: g(21) }] },
  get_attachment_file: { attachmentId: g(19) },
  list_sales_item_prices: { itemId: g(12) },
  create_sales_item_price: { itemId: g(12), price: 9.5 },
  update_sales_item_price: { priceId: g(24), price: 10 },
  list_subscriptions: { customerId: g(21) },
  get_subscription: { subscriptionId: g(25) },
  list_variable_mutations: { payrollYear: 2026, payrollPeriod: 11 },
  create_variable_mutation: { employeeId: g(26), payrollYear: 2026, payrollPeriod: 11, type: 'hours_worked', value: 8 },
  update_variable_mutation: { mutationId: g(27), value: 6 },
  get_customer_overview: { accountId: g(21), asOf: '2026-12-01' },
  get_project_overview: { projectId: g(13) },
  get_financial_overview: { year: 2026, toPeriod: 10 },
  get_debtor_follow_up: { asOf: '2026-12-01' },
  get_cash_position: { year: 2026, toPeriod: 10 },
};

/** The key field and the status of a record catalogFetch keeps, by collection. */
const RECORDS: Record<string, Record<string, unknown>> = {
  SalesInvoices: { InvoiceID: '', Status: 20 },
  Quotations: { QuotationID: '', Status: 20 },
  SalesOrders: { OrderID: '', Status: 12 },
  TimeTransactions: { ID: '', HourStatus: 1 },
  SalesEntries: { EntryID: '' },
  PurchaseEntries: { EntryID: '' },
  GeneralJournalEntries: { EntryID: '' },
  PurchaseOrders: { PurchaseOrderID: '', OrderStatus: 10 },
  Receivables: { ID: '', Status: 20, Account: g(21), GLAccount: g(43), AmountFC: 121, Currency: 'EUR', InvoiceNumber: 26001 },
  BankEntries: { EntryID: '' },
  CashEntries: { EntryID: '' },
  PurchaseOrderLines: { ID: '' },
  PurchaseInvoices: { ID: '' },
  DocumentAttachments: { ID: '', FileName: 'factuur.pdf', FileSize: 9 },
  Employees: { ID: '', EmployeeHID: 1001 },
  VariableMutations: { ID: '', Type: 2 },
  SalesItemPrices: { ID: '' },
  Subscriptions: { EntryID: '' },
};

/** Answers that let every tool run to its end: the record asked for, an empty list, a created record. */
async function catalogFetch(input: string | URL | Request, init?: RequestInit): Promise<Response> {
  const url = new URL(String(input));
  const path = decodeURIComponent(url.pathname);
  const method = init?.method ?? 'GET';
  if (path === '/api/v1/current/Me') return Response.json({ d: { results: [{ CurrentDivision: DIVISION }] } });
  const rest = path.replace(`/api/v1/${DIVISION}`, '');
  if (rest === '/system/Divisions') return Response.json({ d: { results: [{ Code: DIVISION, Description: 'Testfirma B.V.' }] } });
  if (method === 'DELETE' || method === 'PUT') return new Response(null, { status: 204 });
  const record = /^\/\w+\/(\w+)\(guid'([0-9a-f-]{36})'\)$/.exec(rest);
  if (record) {
    const [, collection, id] = record as unknown as [string, string, string];
    const shape = RECORDS[collection] ?? { ID: '' };
    const key = Object.keys(shape)[0] as string;
    const status = collection === 'SalesInvoices' && id === BOOKED ? { Status: 50 } : {};
    return Response.json({ d: { ...shape, [key]: id, ...status } });
  }
  const collection = /^\/(?:read\/)?\w+\/(\w+)$/.exec(rest)?.[1] ?? '';
  if (method === 'POST') {
    if (collection === 'PrintedSalesInvoices') return Response.json({ d: { InvoiceID: CREATED, DocumentCreationSuccess: 'ok' } });
    if (collection === 'AcceptQuotation' || collection === 'RejectQuotation') return Response.json({ d: { QuotationID: g(9), SuccessMessage: 'ok' } });
    const shape = RECORDS[collection] ?? { ID: '' };
    return Response.json({ d: { ...shape, [Object.keys(shape)[0] as string]: CREATED } }, { status: 201 });
  }
  if (collection === 'Journals') return Response.json({ d: { results: [{ Code: '20', Type: 12 }] } });
  if (collection === 'PurchaseOrderLines') return Response.json({ d: { results: [{ ID: g(50), PurchaseOrderID: g(10) }, { ID: g(51), PurchaseOrderID: g(10) }] } });
  if (path === '/docs/SysAttachment.aspx') return new Response('%PDF-1.4', { headers: { 'content-type': 'application/pdf' } });
  if (collection) return Response.json({ d: { results: [] } });
  return Response.json({}, { status: 404 });
}

describe('tool catalog', () => {
  it('lists every registered tool, matching the gateway definitions', async () => {
    expect(exactToolCatalog.map(entry => entry.name)).toEqual(exactGatewayTools.map(tool => tool.name));
    for (const entry of exactToolCatalog) {
      const { upstream, broad, requiresConfirmation, change, ...definition } = entry;
      expect(typeof requiresConfirmation).toBe('boolean');
      expect(change === undefined).toBe(entry.riskLevel === 'read');
      if (requiresConfirmation) expect(entry.riskLevel).toBe('write');
      expect(typeof broad).toBe('boolean');
      if (broad) expect(entry.riskLevel).toBe('read');
      expect(definition).toEqual(exactGatewayTools.find(tool => tool.name === entry.name));
      expect(upstream.length).toBeGreaterThan(0);
      for (const operation of upstream) {
        expect(operation.access === 'read' ? operation.method === 'GET' : true).toBe(true);
        if (entry.riskLevel === 'read') {
          expect(operation.access).toBe('read');
        }
      }
    }

    const { mcpClient } = await connect();
    const { tools } = await mcpClient.listTools();
    expect(tools.map(tool => tool.name).sort()).toEqual(
      exactToolCatalog.map(entry => `exact_${entry.name}`).sort(),
    );
    for (const tool of tools) {
      const entry = exactToolCatalog.find(e => `exact_${e.name}` === tool.name)!;
      expect(entry.title).toBe(tool.title);
      expect(entry.description).toBe(tool.description);
      expect(Object.keys(entry.inputSchema.properties as object).sort()).toEqual(
        Object.keys(tool.inputSchema.properties ?? {}).sort(),
      );
    }
  });

  it('is deeply frozen', () => {
    expect(Object.isFrozen(exactToolCatalog)).toBe(true);
    const visit = (value: unknown) => {
      if (typeof value === 'object' && value !== null) {
        expect(Object.isFrozen(value)).toBe(true);
        Object.values(value).forEach(visit);
      }
    };
    visit(exactToolCatalog);
    expect(() => {
      (exactToolCatalog[0] as { name: string }).name = 'changed';
    }).toThrow(TypeError);
  });

  it('declares exactly the upstream requests each tool makes', async () => {
    process.env.EXACT_ENABLE_WRITES = 'true';
    for (const entry of exactToolCatalog) {
      const input = SAMPLE_INPUTS[entry.name];
      expect(input, `sample input for ${entry.name}`).toBeDefined();
      const fetchImpl = vi.fn(catalogFetch);
      const gw = testGateway({ accessToken: KEY_A, fetchImpl });
      const result = await gw.callTool(entry.name, input!);
      expect(result.isError, texts(result).join(' ')).toBeUndefined();

      const declared = entry.upstream.map(op => ({
        method: op.method,
        path: op.path.replace(/\{(\w+)\}/g, (_, name: string) =>
          encodeURIComponent(String((input![name] ?? READ_BACK[name] ?? ''))),
        ),
      }));
      const made = (fetchImpl.mock.calls as unknown as Array<[string, RequestInit]>).map(([url, init]) => ({
        method: init.method,
        path: decodeURIComponent(new URL(url).pathname),
      }));
      for (const request of made) {
        expect(declared, `${entry.name} made ${request.method} ${request.path}`).toContainEqual(request);
      }
    }
  });
});
