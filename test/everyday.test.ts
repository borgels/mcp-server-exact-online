// Everyday work added in 0.2.0, against a fake Exact Online: lines of invoices, orders and quotations, purchase orders,
// bank and cash entries, attached files, sales prices, payroll days and hours, the overviews in a fixed form, and the
// list of administrations for a host. Answers are shaped as Exact's REST API (OData v2) gives them. Made-up data.
import { describe, expect, it, vi } from 'vitest';
import { exactGatewayTools, exactToolCatalog, listExactDivisions, resolveExactChange } from '../src/gateway.js';
import { EXACT_TOOLS, mcpToolResult, OUTPUT_NOT_IN_FORM_NOTE } from '../src/tools/exact.js';
import { centsToDecimal, matchingPeriods } from '../src/exact/overviews.js';
import { API, BASE, CLIENT_ID, CLIENT_SECRET, connect, DIVISION, g, rotatedFor, stubFetch, testGateway, texts, withToken, type Stub } from './helpers.js';

const KEY = 'rT9-qq7Lm2-Zp4Vw8Jk'; // gitleaks:allow (a test value, not a key)

function fake(routes: Record<string, Stub>, policy: { enableWrites?: boolean } = { enableWrites: true }) {
  const fetchImpl = stubFetch(routes);
  const gw = testGateway({ accessToken: KEY, fetchImpl, policy, maxAttempts: 1 });
  const calls = () =>
    (fetchImpl.mock.calls as unknown as Array<[string, RequestInit]>).map(([url, init]) => ({
      method: init?.method ?? 'GET',
      url: url.split('?')[0] ?? '',
      query: Object.fromEntries(new URLSearchParams(url.split('?')[1] ?? '')),
      body: typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : undefined,
    }));
  const writes = () => calls().filter(call => call.method !== 'GET');
  return { gw, fetchImpl, calls, writes };
}

const at = (path: string, id: string) => `${API}${path}(guid'${id}')`;
const one = (record: Record<string, unknown>): Stub => ({ body: { d: { __metadata: { uri: 'x', type: 'y' }, ...record } } });
const list = (rows: Array<Record<string, unknown>>): Stub => ({ body: { d: { results: rows } } });
const created = (record: Record<string, unknown>): Stub => ({ status: 201, body: { d: record } });

describe('lines of a sales invoice, order or quotation', () => {
  const INVOICE = g(3);
  const routes = (status: number, lines: Array<Record<string, unknown>> = [{ ID: g(60), InvoiceID: INVOICE }, { ID: g(61), InvoiceID: INVOICE }]) => ({
    [`GET ${at('/salesinvoice/SalesInvoices', INVOICE)}`]: one({ InvoiceID: INVOICE, Status: status, AmountFC: 242, Currency: 'EUR' }),
    [`GET ${API}/salesinvoice/SalesInvoiceLines`]: list(lines),
    [`POST ${API}/salesinvoice/SalesInvoiceLines`]: created({ ID: g(62) }),
    [`PUT ${at('/salesinvoice/SalesInvoiceLines', g(60))}`]: { status: 204 },
    [`GET ${at('/salesinvoice/SalesInvoiceLines', g(61))}`]: one({ ID: g(61), InvoiceID: INVOICE }),
    [`DELETE ${at('/salesinvoice/SalesInvoiceLines', g(61))}`]: { status: 204 },
  });

  it('adds, changes and removes lines of an unprocessed invoice, in that order, on that invoice only', async () => {
    const { gw, writes, calls } = fake(routes(20));
    const result = await gw.callTool('change_sales_invoice_lines', {
      invoiceId: INVOICE,
      add: [{ itemId: g(40), quantity: 2, unitPrice: 50 }],
      update: [{ lineId: g(60), quantity: 3 }],
      remove: [g(61)],
    });
    expect(result.isError, texts(result).join(' ')).toBeUndefined();
    expect(writes().map(call => `${call.method} ${call.url}`)).toEqual([
      `POST ${API}/salesinvoice/SalesInvoiceLines`,
      `PUT ${at('/salesinvoice/SalesInvoiceLines', g(60))}`,
      `DELETE ${at('/salesinvoice/SalesInvoiceLines', g(61))}`,
    ]);
    expect(writes()[0]!.body).toEqual({ InvoiceID: INVOICE, Item: g(40), Quantity: 2, UnitPrice: 50 });
    expect(writes()[1]!.body).toEqual({ Quantity: 3 });
    // The lines are read by the invoice's id only.
    expect(calls().find(call => call.url.endsWith('SalesInvoiceLines') && call.method === 'GET')!.query.$filter).toBe(`InvoiceID eq guid'${INVOICE}'`);
    expect(result.structuredContent).toMatchObject({ invoiceId: INVOICE, added: 1, changed: 1, removed: 1, status: 20 });
  });

  it('refuses before writing: a processed invoice, a line of another invoice, a line named twice, removing every line', async () => {
    for (const [status, input] of [
      [50, { add: [{ itemId: g(40) }] }],
      [20, { update: [{ lineId: g(99), quantity: 1 }] }],
      [20, { update: [{ lineId: g(60), quantity: 1 }], remove: [g(60)] }],
      [20, { remove: [g(60), g(61)] }],
      [20, {}],
    ] as const) {
      const { gw, writes } = fake(routes(status));
      const result = await gw.callTool('change_sales_invoice_lines', { invoiceId: INVOICE, ...input } as never);
      expect(result.isError, JSON.stringify(input)).toBe(true);
      expect(writes()).toEqual([]);
    }
  });

  it('says what was done when a change fails half way, and sends nothing after it', async () => {
    const base = routes(20);
    const { gw, writes } = fake({ ...base, [`PUT ${at('/salesinvoice/SalesInvoiceLines', g(60))}`]: { status: 400, body: {} } });
    const result = await gw.callTool('change_sales_invoice_lines', {
      invoiceId: INVOICE,
      add: [{ itemId: g(40) }],
      update: [{ lineId: g(60), quantity: 3 }],
      remove: [g(61)],
    });
    expect(result.isError).toBe(true);
    expect(texts(result).join(' ')).toContain('Done before it: new line 1.');
    expect(writes().map(call => call.method)).toEqual(['POST', 'PUT']);
  });

  it('reads the invoice again right before each delete, and stops when it was processed in the meantime', async () => {
    let reads = 0;
    const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input).split('?')[0];
      const method = init?.method ?? 'GET';
      if (method === 'GET' && url === at('/salesinvoice/SalesInvoices', INVOICE)) {
        reads += 1;
        return Response.json({ d: { InvoiceID: INVOICE, Status: reads === 1 ? 20 : 50 } });
      }
      if (method === 'GET' && url === `${API}/salesinvoice/SalesInvoiceLines`) return Response.json({ d: { results: [{ ID: g(60), InvoiceID: INVOICE }, { ID: g(61), InvoiceID: INVOICE }] } });
      if (method === 'DELETE') return new Response(null, { status: 204 });
      return new Response(null, { status: 404 });
    });
    const gw = testGateway({ accessToken: KEY, fetchImpl, policy: { enableWrites: true }, maxAttempts: 1 });
    const result = await gw.callTool('change_sales_invoice_lines', { invoiceId: INVOICE, remove: [g(61)] });
    expect(result.isError).toBe(true);
    expect(fetchImpl.mock.calls.some(([, init]) => init?.method === 'DELETE')).toBe(false);
  });

  it('refuses a sales order line that was delivered or invoiced', async () => {
    const ORDER = g(8);
    const { gw, writes } = fake({
      [`GET ${at('/salesorder/SalesOrders', ORDER)}`]: one({ OrderID: ORDER, Status: 20 }),
      [`GET ${API}/salesorder/SalesOrderLines`]: list([{ ID: g(70), OrderID: ORDER, QuantityDelivered: 1 }, { ID: g(71), OrderID: ORDER }]),
    });
    const result = await gw.callTool('change_sales_order_lines', { orderId: ORDER, update: [{ lineId: g(70), quantity: 5 }] });
    expect(result.isError).toBe(true);
    expect(writes()).toEqual([]);
  });

  it('changes a quotation only while it is a draft or open', async () => {
    const QUOTATION = g(9);
    const { gw, writes } = fake({
      [`GET ${at('/crm/Quotations', QUOTATION)}`]: one({ QuotationID: QUOTATION, Status: 40 }),
      [`GET ${API}/crm/QuotationLines`]: list([]),
    });
    expect((await gw.callTool('change_quotation_lines', { quotationId: QUOTATION, add: [{ itemId: g(40) }] })).isError).toBe(true);
    expect(writes()).toEqual([]);
  });
});

describe('purchase orders', () => {
  const ORDER = g(10);

  it('creates a purchase order with lines in purchase units, and changes the header of an open one', async () => {
    const { gw, writes } = fake({
      [`POST ${API}/purchaseorder/PurchaseOrders`]: created({ PurchaseOrderID: g(3), OrderNumber: 7 }),
      [`GET ${at('/purchaseorder/PurchaseOrders', ORDER)}`]: one({ PurchaseOrderID: ORDER, OrderStatus: 10, ReceiptDate: '/Date(1795132800000)/' }),
      [`PUT ${at('/purchaseorder/PurchaseOrders', ORDER)}`]: { status: 204 },
    });
    const made = await gw.callTool('create_purchase_order', { supplierId: g(23), lines: [{ itemId: g(40), quantity: 5, netPrice: 2.5 }] });
    expect(made.isError, texts(made).join(' ')).toBeUndefined();
    expect(writes()[0]!.body).toEqual({ Supplier: g(23), PurchaseOrderLines: [{ Item: g(40), QuantityInPurchaseUnits: 5, NetPrice: 2.5 }] });
    const changed = await gw.callTool('update_purchase_order', { purchaseOrderId: ORDER, receiptDate: '2026-12-10' });
    expect(changed.isError, texts(changed).join(' ')).toBeUndefined();
    expect(writes()[1]!.body).toEqual({ ReceiptDate: '2026-12-10' });
    expect((changed.structuredContent as { before: unknown }).before).toEqual({ ReceiptDate: '2026-11-20' });
  });

  it('takes no supplier on a change, and refuses a complete order', async () => {
    const { gw, writes } = fake({ [`GET ${at('/purchaseorder/PurchaseOrders', ORDER)}`]: one({ PurchaseOrderID: ORDER, OrderStatus: 30 }) });
    expect((await gw.callTool('update_purchase_order', { purchaseOrderId: ORDER, supplierId: g(24) } as never)).isError).toBe(true);
    expect((await gw.callTool('update_purchase_order', { purchaseOrderId: ORDER, description: 'x' })).isError).toBe(true);
    expect(writes()).toEqual([]);
  });

  it('changes or removes a line only while nothing on it was received or invoiced', async () => {
    const { gw, writes } = fake({
      [`GET ${at('/purchaseorder/PurchaseOrders', ORDER)}`]: one({ PurchaseOrderID: ORDER, OrderStatus: 10 }),
      [`GET ${API}/purchaseorder/PurchaseOrderLines`]: list([
        { ID: g(50), PurchaseOrderID: ORDER, ReceivedQuantity: 0, InvoicedQuantity: 0 },
        { ID: g(51), PurchaseOrderID: ORDER, ReceivedQuantity: 2 },
      ]),
      [`GET ${at('/purchaseorder/PurchaseOrderLines', g(50))}`]: one({ ID: g(50), PurchaseOrderID: ORDER, ReceivedQuantity: 0 }),
      [`DELETE ${at('/purchaseorder/PurchaseOrderLines', g(50))}`]: { status: 204 },
    });
    expect((await gw.callTool('change_purchase_order_lines', { purchaseOrderId: ORDER, remove: [g(51)] })).isError).toBe(true);
    expect(writes()).toEqual([]);
    const ok = await gw.callTool('change_purchase_order_lines', { purchaseOrderId: ORDER, remove: [g(50)] });
    expect(ok.isError, texts(ok).join(' ')).toBeUndefined();
    expect(writes().map(call => call.method)).toEqual(['DELETE']);
    // Exact takes no new line on an existing purchase order: the tool has no add.
    expect(exactGatewayTools.find(tool => tool.name === 'change_purchase_order_lines')!.inputSchema.properties).not.toHaveProperty('add');
  });
});

describe('bank and cash entries', () => {
  const journals = (type: number): Stub => list([{ Code: '20', Type: type }]);

  it('books a bank statement whose balances add up, on general ledger accounts and relations only', async () => {
    const { gw, writes } = fake({
      [`GET ${API}/financial/Journals`]: journals(12),
      [`POST ${API}/financialtransaction/BankEntries`]: created({ EntryID: g(3), EntryNumber: 26000012 }),
    });
    const result = await gw.callTool('create_bank_entry', {
      journalCode: '20',
      openingBalance: 1000,
      closingBalance: 1100.1,
      lines: [
        { date: '2026-11-25', glAccountId: g(43), amount: 121, accountId: g(21), ourRef: 26001 },
        { date: '2026-11-26', glAccountId: g(44), amount: -20.9, description: 'Bank costs' },
      ],
    });
    expect(result.isError, texts(result).join(' ')).toBeUndefined();
    expect(writes()[0]!.body).toEqual({
      JournalCode: '20',
      OpeningBalanceFC: 1000,
      ClosingBalanceFC: 1100.1,
      BankEntryLines: [
        { Date: '2026-11-25', GLAccount: g(43), AmountFC: 121, Account: g(21), OurRef: 26001 },
        { Date: '2026-11-26', GLAccount: g(44), AmountFC: -20.9, Description: 'Bank costs' },
      ],
    });
    expect(result.structuredContent).toMatchObject({ kind: 'bank' });
  });

  it('books in the cash journal as a cash entry', async () => {
    const { gw, writes } = fake({
      [`GET ${API}/financial/Journals`]: journals(10),
      [`POST ${API}/financialtransaction/CashEntries`]: created({ EntryID: g(3) }),
    });
    const result = await gw.callTool('create_bank_entry', { journalCode: '20', lines: [{ date: '2026-11-25', glAccountId: g(44), amount: -12.5 }] });
    expect(result.isError, texts(result).join(' ')).toBeUndefined();
    expect(writes()[0]!.url).toBe(`${API}/financialtransaction/CashEntries`);
    expect(writes()[0]!.body).toHaveProperty('CashEntryLines');
  });

  it('refuses before writing: balances that do not add up, one balance alone, a journal that is not bank or cash, a bank account', async () => {
    for (const [type, input] of [
      [12, { openingBalance: 0, closingBalance: 50, lines: [{ date: '2026-11-25', glAccountId: g(43), amount: 49.99 }] }],
      [12, { openingBalance: 0, lines: [{ date: '2026-11-25', glAccountId: g(43), amount: 1 }] }],
      [20, { lines: [{ date: '2026-11-25', glAccountId: g(43), amount: 1 }] }],
      [12, { lines: [{ date: '2026-11-25', glAccountId: g(43), amount: 1, bankAccount: 'NL00TEST0000000000' }] }],
    ] as const) {
      const { gw, writes } = fake({ [`GET ${API}/financial/Journals`]: journals(type) });
      expect((await gw.callTool('create_bank_entry', { journalCode: '20', ...input } as never)).isError, JSON.stringify(input)).toBe(true);
      expect(writes()).toEqual([]);
    }
  });
});

describe('attached files', () => {
  const FILE = g(19);
  const record = (size: number): Stub => one({ ID: FILE, Document: g(15), FileName: 'factuur.pdf', FileSize: size, Url: 'https://elsewhere.test/x' });

  it("fetches the file from Exact's own address for the attachment in this administration, never from the answer's Url", async () => {
    const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url.startsWith(`${API}/documents/DocumentAttachments`)) return Response.json({ d: { ID: FILE, Document: g(15), FileName: 'factuur.pdf', FileSize: 8, Url: 'https://elsewhere.test/x' } });
      if (url.startsWith(`${BASE}/docs/SysAttachment.aspx`)) {
        expect((init?.headers as Record<string, string>).Authorization).toMatch(/^Bearer /);
        return new Response(new Uint8Array([37, 80, 68, 70, 45, 49, 46, 52]), { headers: { 'content-type': 'application/pdf; charset=binary' } });
      }
      return new Response(null, { status: 404 });
    });
    const gw = testGateway({ accessToken: KEY, fetchImpl, policy: {} });
    const result = await gw.callTool('get_attachment_file', { attachmentId: FILE.toUpperCase() });
    expect(result.isError, texts(result).join(' ')).toBeUndefined();
    expect(result.structuredContent).toEqual({
      attachmentId: FILE,
      documentId: g(15),
      fileName: 'factuur.pdf',
      contentType: 'application/pdf',
      size: 8,
      contentBase64: Buffer.from('%PDF-1.4').toString('base64'),
    });
    const urls = fetchImpl.mock.calls.map(([url]) => String(url));
    expect(urls).toContain(`${BASE}/docs/SysAttachment.aspx?ID=${FILE}&_Division_=${DIVISION}&Download=1`);
    expect(urls.some(url => url.includes('elsewhere'))).toBe(false);
  });

  it('refuses a file larger than the limit before fetching it', async () => {
    const { gw, calls } = fake({ [`GET ${at('/documents/DocumentAttachments', FILE)}`]: record(6 * 1024 * 1024) }, {});
    expect((await gw.callTool('get_attachment_file', { attachmentId: FILE })).isError).toBe(true);
    expect(calls().some(call => call.url.includes('SysAttachment'))).toBe(false);
  });
});

describe('sales prices and payroll days and hours', () => {
  it('creates a price agreement with a customer and changes its price, giving the old one', async () => {
    const { gw, writes } = fake({
      [`POST ${API}/logistics/SalesItemPrices`]: created({ ID: g(24) }),
      [`GET ${at('/logistics/SalesItemPrices', g(24))}`]: one({ ID: g(24), Price: 9.5 }),
      [`PUT ${at('/logistics/SalesItemPrices', g(24))}`]: { status: 204 },
    });
    expect((await gw.callTool('create_sales_item_price', { itemId: g(12), accountId: g(21), price: 9.5, currency: 'EUR' })).isError).toBeUndefined();
    expect(writes()[0]!.body).toEqual({ Item: g(12), Account: g(21), Currency: 'EUR', Price: 9.5 });
    const changed = await gw.callTool('update_sales_item_price', { priceId: g(24), price: 10 });
    expect((changed.structuredContent as { before: unknown }).before).toEqual({ Price: 9.5 });
  });

  it("enters hours for an employee with the employee's number from Exact, and offers no payroll component", async () => {
    const { gw, writes } = fake({
      [`GET ${at('/payroll/Employees', g(26))}`]: one({ ID: g(26), EmployeeHID: 1001, SocialSecurityNumber: '000000000' }),
      [`POST ${API}/payroll/VariableMutations`]: created({ ID: g(27) }),
    });
    const result = await gw.callTool('create_variable_mutation', { employeeId: g(26), payrollYear: 2026, payrollPeriod: 11, type: 'hours_worked', value: 8 });
    expect(result.isError, texts(result).join(' ')).toBeUndefined();
    expect(writes()[0]!.body).toEqual({ EmployeeID: g(26), EmployeeHID: 1001, PayrollYear: 2026, PayrollPeriod: 11, Type: 2, Value: 8 });
    expect((await gw.callTool('create_variable_mutation', { employeeId: g(26), payrollYear: 2026, payrollPeriod: 11, type: 'payroll_component', value: 500 } as never)).isError).toBe(true);
    expect(JSON.stringify(exactGatewayTools.find(tool => tool.name === 'create_variable_mutation')!.inputSchema)).not.toContain('component"');
  });

  it('refuses to change an entry of a payroll component', async () => {
    const { gw, writes } = fake({ [`GET ${at('/payroll/VariableMutations', g(27))}`]: one({ ID: g(27), Type: 7, Value: 500 }) });
    expect((await gw.callTool('update_variable_mutation', { mutationId: g(27), value: 600 })).isError).toBe(true);
    expect(writes()).toEqual([]);
  });
});

describe('overviews in a fixed form', () => {
  it('gives a customer overview: owed per currency with the overdue part, latest invoices, open quotations and orders', async () => {
    const { gw, calls } = fake({
      [`GET ${at('/crm/Accounts', g(21))}`]: one({ ID: g(21), Code: '   21', Name: 'Bakkerij Voorbeeld', Status: 'C', IsSupplier: false, Blocked: false, Email: 'info@voorbeeld.test', PaymentConditionSales: '30', BankAccounts: [] }),
      [`GET ${API}/cashflow/Receivables`]: list([
        { ID: g(30), Currency: 'EUR', AmountFC: 100.1, DueDate: '/Date(1793836800000)/' },
        { ID: g(31), Currency: 'EUR', AmountFC: 0.2, DueDate: '/Date(1798761600000)/' },
        { ID: g(32), Currency: 'EUR', AmountFC: -30, DueDate: '/Date(1793836800000)/' },
      ]),
      [`GET ${API}/salesinvoice/SalesInvoices`]: list([{ InvoiceID: g(3), InvoiceNumber: 26001, InvoiceDate: '/Date(1793836800000)/', Status: 50, Currency: 'EUR', AmountFC: 100.1 }]),
      [`GET ${API}/crm/Quotations`]: list([{ QuotationID: g(9), QuotationNumber: 5, Status: 25, Currency: 'EUR', AmountFC: 500 }]),
      [`GET ${API}/salesorder/SalesOrders`]: list([]),
    }, {});
    const result = await gw.callTool('get_customer_overview', { accountId: g(21), asOf: '2026-12-01' });
    expect(result.isError, texts(result).join(' ')).toBeUndefined();
    const data = result.structuredContent as Record<string, unknown>;
    // The credit note lowers what is open and overdue; it never adds to it.
    expect(data.receivables).toEqual([{ currency: 'EUR', count: 3, open: '70.30', overdue: '70.10', oldestDueDate: '2026-11-05' }]);
    expect(data.recentInvoices).toEqual([{ id: g(3), number: 26001, date: '2026-11-05', dueDate: null, status: 50, currency: 'EUR', amount: '100.10' }]);
    expect(data).toMatchObject({ code: '21', name: 'Bakkerij Voorbeeld', complete: true });
    const tool = EXACT_TOOLS.find(t => t.name === 'exact_get_customer_overview')!;
    expect(tool.outputSchema!.safeParse(data).success).toBe(true);
    expect(calls().find(call => call.url.endsWith('/Receivables'))!.query.$filter).toBe(`Account eq guid'${g(21)}' and (Status eq 20 or Status eq 30)`);
    expect(calls().find(call => call.url.endsWith('/SalesInvoices'))!.query.$orderby).toBe('InvoiceDate desc');
  });

  it('gives a project overview: hours by status and employee against the budget', async () => {
    const { gw } = fake({
      [`GET ${at('/project/Projects', g(13))}`]: one({ ID: g(13), Code: 'P1', Type: 3, SalesTimeQuantity: 40, BudgetedAmount: 4000 }),
      [`GET ${API}/project/TimeTransactions`]: list([
        { ID: g(80), Employee: g(26), Quantity: 7.5, HourStatus: 20, AmountFC: 750 },
        { ID: g(81), Employee: g(26), Quantity: 2, HourStatus: 10, AmountFC: 200 },
        { ID: g(82), Employee: g(28), Quantity: 1.25, HourStatus: 1, AmountFC: 125 },
      ]),
      [`GET ${API}/system/Divisions`]: list([{ Code: DIVISION, Currency: 'EUR' }]),
    }, {});
    const result = await gw.callTool('get_project_overview', { projectId: g(13) });
    expect(result.isError, texts(result).join(' ')).toBeUndefined();
    expect(result.structuredContent).toMatchObject({
      currency: 'EUR',
      budget: { amount: '4000.00', costs: null, revenue: null, hours: '40.00' },
      hours: { draft: '1.25', submitted: '2.00', approved: '7.50', total: '10.75' },
      hoursLeft: '29.25',
      timeAmount: '1075.00',
      byEmployee: [
        { employeeId: g(26), hours: '9.50' },
        { employeeId: g(28), hours: '1.25' },
      ],
    });
  });

  it('compares the result with the same calendar dates last year, by dates and not by period numbers', async () => {
    // This year runs July-June in 12 periods; last year was a first year of 18 months (January 2025 - June 2026).
    const monthEnd = (ym: string) => new Date(Date.UTC(Number(ym.slice(0, 4)), Number(ym.slice(5, 7)), 0)).toISOString().slice(0, 10);
    const month = (year: number, index: number) => `${year + Math.floor(index / 12)}-${String((index % 12) + 1).padStart(2, '0')}`;
    const periods = (year: number): Array<Record<string, unknown>> =>
      year === 2026
        ? Array.from({ length: 12 }, (_, i) => ({ FinYear: 2026, FinPeriod: i + 1, StartDate: `${month(2026, i + 6)}-01`, EndDate: monthEnd(month(2026, i + 6)) }))
        : Array.from({ length: 18 }, (_, i) => ({ FinYear: 2025, FinPeriod: i + 1, StartDate: `${month(2025, i)}-01`, EndDate: monthEnd(month(2025, i)) }));
    const asked: string[] = [];
    const fetchImpl = vi.fn(async (input: string | URL | Request) => {
      const url = new URL(String(input));
      const path = url.pathname.replace(`/api/v1/${DIVISION}`, '');
      const filter = url.searchParams.get('$filter') ?? '';
      if (path === '/financial/FinancialPeriods') return Response.json({ d: { results: periods(filter.includes('2026') ? 2026 : 2025) } });
      if (path === '/financial/ReportingBalance') {
        asked.push(filter);
        const year = filter.includes('ReportingYear eq 2026') ? 2026 : 2025;
        const credit = year === 2026 ? 1000 : 800;
        return Response.json({ d: { results: [{ BalanceType: 'W', ReportingYear: year, ReportingPeriod: 1, GLAccount: g(80), GLAccountCode: '8000', Amount: -credit, AmountDebit: 0, AmountCredit: credit }] } });
      }
      if (path === '/system/Divisions') return Response.json({ d: { results: [{ Code: DIVISION, Currency: 'EUR' }] } });
      return Response.json({ d: { results: [] } });
    });
    const gw = testGateway({ accessToken: KEY, fetchImpl, policy: {} });
    // Periods 1-3 of 2026: July to September 2026. The same dates a year earlier are periods 7-9 of the 18-month year.
    const result = await gw.callTool('get_financial_overview', { year: 2026, fromPeriod: 1, toPeriod: 3 });
    expect(result.isError, texts(result).join(' ')).toBeUndefined();
    expect(result.structuredContent).toMatchObject({
      currency: 'EUR',
      startDate: '2026-07-01',
      endDate: '2026-09-30',
      profit: '1000.00',
      previousYear: { financialYear: 2025, fromPeriod: 7, toPeriod: 9, startDate: '2025-07-01', endDate: '2025-09-30', profit: '800.00' },
      complete: true,
    });
    expect(asked[1]).toContain('ReportingPeriod ge 7 and ReportingPeriod le 9');
    expect(EXACT_TOOLS.find(t => t.name === 'exact_get_financial_overview')!.outputSchema!.safeParse(result.structuredContent).success).toBe(true);
  });

  it('lists the customers to chase, the largest overdue amount first, with credit notes lowering the amount', async () => {
    const { gw, calls } = fake(
      {
        [`GET ${API}/cashflow/Receivables`]: list([
          { Account: g(21), AccountCode: ' 21', AccountName: 'Bakkerij Voorbeeld', Currency: 'EUR', AmountFC: 100, DueDate: '/Date(1793836800000)/' },
          { Account: g(21), AccountName: 'Bakkerij Voorbeeld', Currency: 'EUR', AmountFC: -40, DueDate: '/Date(1793836800000)/' },
          { Account: g(22), AccountName: 'Studio Voorbeeld', Currency: 'EUR', AmountFC: 500, DueDate: '/Date(1793836800000)/' },
          { Account: g(23), AccountName: 'Not yet due', Currency: 'EUR', AmountFC: 900, DueDate: '/Date(1798761600000)/' },
        ]),
      },
      {},
    );
    const result = await gw.callTool('get_debtor_follow_up', { asOf: '2026-12-01' });
    expect(result.isError, texts(result).join(' ')).toBeUndefined();
    expect(result.structuredContent).toEqual({
      asOf: '2026-12-01',
      minDaysOverdue: 0,
      customers: [
        { accountId: g(22), code: null, name: 'Studio Voorbeeld', currency: 'EUR', open: '500.00', overdue: '500.00', overdueInvoices: 1, oldestDueDate: '2026-11-05', daysOverdue: 26 },
        { accountId: g(21), code: '21', name: 'Bakkerij Voorbeeld', currency: 'EUR', open: '60.00', overdue: '60.00', overdueInvoices: 1, oldestDueDate: '2026-11-05', daysOverdue: 26 },
      ],
      totals: [{ currency: 'EUR', overdue: '560.00', customers: 2 }],
      complete: true,
    });
    expect(calls()[0]!.query.$filter).toBe('(Status eq 20 or Status eq 30)');
  });

  it('gives the cash position: the booked balance of bank, cash, card and payment accounts at the end of a period', async () => {
    const fetchImpl = vi.fn(async (input: string | URL | Request) => {
      const url = new URL(String(input));
      const path = url.pathname.replace(`/api/v1/${DIVISION}`, '');
      if (path === '/financial/GLAccounts') return Response.json({ d: { results: [{ ID: g(90), Code: '1100', Type: 12 }, { ID: g(91), Code: '1000', Type: 10 }] } });
      if (path === '/financial/ReportingBalance') {
        return Response.json({
          d: {
            results: [
              { BalanceType: 'B', ReportingYear: 2026, ReportingPeriod: 0, GLAccount: g(90), GLAccountCode: '1100', GLAccountDescription: 'Bank', Amount: 1000, AmountDebit: 1000, AmountCredit: 0 },
              { BalanceType: 'B', ReportingYear: 2026, ReportingPeriod: 3, GLAccount: g(90), GLAccountCode: '1100', GLAccountDescription: 'Bank', Amount: -250.5, AmountDebit: 0, AmountCredit: 250.5 },
              { BalanceType: 'B', ReportingYear: 2026, ReportingPeriod: 3, GLAccount: g(91), GLAccountCode: '1000', GLAccountDescription: 'Kas', Amount: 40, AmountDebit: 40, AmountCredit: 0 },
              { BalanceType: 'B', ReportingYear: 2026, ReportingPeriod: 3, GLAccount: g(92), GLAccountCode: '1300', GLAccountDescription: 'Debiteuren', Amount: 9999, AmountDebit: 9999, AmountCredit: 0 },
            ],
          },
        });
      }
      if (path === '/system/Divisions') return Response.json({ d: { results: [{ Code: DIVISION, Currency: 'EUR' }] } });
      return Response.json({ d: { results: [] } });
    });
    const gw = testGateway({ accessToken: KEY, fetchImpl, policy: {} });
    const result = await gw.callTool('get_cash_position', { year: 2026, toPeriod: 3 });
    expect(result.isError, texts(result).join(' ')).toBeUndefined();
    expect(result.structuredContent).toMatchObject({
      currency: 'EUR',
      accounts: [
        { glAccountId: g(91), code: '1000', kind: 'cash', balance: '40.00' },
        { glAccountId: g(90), code: '1100', kind: 'bank', balance: '749.50' },
      ],
      total: '789.50',
    });
  });

  it('lists the form in the catalog and on the MCP server, and returns structuredContent the SDK client checks', async () => {
    const withForm = exactToolCatalog.filter(entry => entry.outputSchema).map(entry => entry.name).sort();
    expect(withForm).toEqual([
      'get_aged_payables',
      'get_aged_receivables',
      'get_balance_sheet',
      'get_cash_position',
      'get_customer_overview',
      'get_debtor_follow_up',
      'get_financial_overview',
      'get_profit_and_loss',
      'get_project_overview',
      'get_trial_balance',
    ]);
    for (const entry of exactToolCatalog.filter(e => e.outputSchema)) {
      expect(entry.outputSchema!.type).toBe('object');
      expect(JSON.stringify(entry.outputSchema)).not.toMatch(/"format"|\$schema/);
    }
    const { mcpClient } = await connect({ [`GET ${API}/read/financial/AgingReceivablesList`]: list([]) });
    const { tools } = await mcpClient.listTools();
    expect(tools.find(t => t.name === 'exact_get_aged_receivables')?.outputSchema?.type).toBe('object');
    expect(tools.find(t => t.name === 'exact_list_accounts')?.outputSchema).toBeUndefined();
    const result = await mcpClient.callTool({ name: 'exact_get_aged_receivables', arguments: {} });
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toEqual({ report: 'aged_receivables', ageGroups: [null, null, null, null], accounts: [], totals: [], complete: true });
  });

  it('passes an answer that does not fit on as text only', () => {
    const tool = EXACT_TOOLS.find(t => t.name === 'exact_get_customer_overview')!;
    const result = mcpToolResult(tool, { accountId: 1 });
    expect(result).not.toHaveProperty('structuredContent');
    expect(texts(result)[0]).toBe(OUTPUT_NOT_IN_FORM_NOTE);
  });

  it('writes cents as decimal strings without a float', () => {
    expect(centsToDecimal(30)).toBe('0.30');
    expect(centsToDecimal(-5)).toBe('-0.05');
    expect(centsToDecimal(1240050)).toBe('12400.50');
  });
});

describe('logging the new changes', () => {
  it('resolves to ids, counts, codes, years and kinds only, never amounts, names or texts', () => {
    const cases: Array<[string, Record<string, unknown>, Record<string, unknown>]> = [
      ['change_sales_invoice_lines', { invoiceId: g(3), add: [{ itemId: g(40), unitPrice: 99 }], remove: [g(61)] }, { invoiceId: g(3), add: 1, remove: 1 }],
      ['create_bank_entry', { journalCode: '20', lines: [{ date: '2026-11-25', glAccountId: g(43), amount: 121, description: 'Bakkerij' }] }, { journalCode: '20', lines: 1 }],
      ['create_variable_mutation', { employeeId: g(26), payrollYear: 2026, payrollPeriod: 11, type: 'days_ill', value: 2 }, { employeeId: g(26), payrollYear: 2026, payrollPeriod: 11, type: 'days_ill' }],
      ['create_sales_item_price', { itemId: g(12), price: 9.5, accountId: g(21) }, { itemId: g(12), accountId: g(21) }],
      ['update_purchase_order', { purchaseOrderId: g(10), description: 'Kantoor' }, { purchaseOrderId: g(10), fields: 'description' }],
    ];
    for (const [tool, input, values] of cases) {
      const resolved = resolveExactChange(tool, input as never);
      expect(resolved.ok, tool).toBe(true);
      if (resolved.ok) {
        expect(resolved.change.values, tool).toEqual(values);
        expect(resolved.change.movesMoney).toBe(false);
      }
    }
  });
});

describe('the administrations a connection can open (listExactDivisions)', () => {
  it("reads Me's current division and the Divisions list, and hands the rotated refresh token to the host", async () => {
    const saved: string[] = [];
    const inner = vi.fn(async (input: string | URL | Request) => {
      const url = String(input).split('?')[0];
      if (url === `${BASE}/api/v1/current/Me`) return Response.json({ d: { results: [{ CurrentDivision: DIVISION }] } });
      if (url === `${API}/system/Divisions`) {
        return Response.json({ d: { results: [
          { Code: DIVISION, Description: 'Voorbeeld B.V.', Country: 'NL', Currency: 'EUR' },
          { Code: 31415, Description: 'Voorbeeld Holding', Country: 'NL', Currency: 'EUR' },
          { Code: 'x', Description: 'not a division' },
        ] } });
      }
      return new Response(null, { status: 404 });
    });
    const refreshToken = 'rt-consent-0000-1111-2222';
    const result = await listExactDivisions({
      region: 'nl',
      clientId: CLIENT_ID,
      clientSecret: CLIENT_SECRET,
      refreshToken,
      fetchImpl: withToken(inner),
      onRefreshToken: token => {
        saved.push(token);
      },
    });
    expect(result).toEqual({
      currentDivision: DIVISION,
      divisions: [
        { division: DIVISION, name: 'Voorbeeld B.V.', country: 'NL', currency: 'EUR', current: true },
        { division: 31415, name: 'Voorbeeld Holding', country: 'NL', currency: 'EUR', current: false },
      ],
    });
    expect(saved).toEqual([rotatedFor(refreshToken)]);
  });

  it('waits for the host to save the rotated refresh token, and fails with our own text when the save fails', async () => {
    const inner = vi.fn(async (input: string | URL | Request) => {
      const url = String(input).split('?')[0];
      if (url === `${BASE}/api/v1/current/Me`) return Response.json({ d: { results: [{ CurrentDivision: DIVISION }] } });
      if (url === `${API}/system/Divisions`) return Response.json({ d: { results: [{ Code: DIVISION }] } });
      return new Response(null, { status: 404 });
    });
    let saved = false;
    const slow = async () => {
      await new Promise(resolve => setTimeout(resolve, 20));
      saved = true;
    };
    const base = { region: 'nl' as const, clientId: CLIENT_ID, clientSecret: CLIENT_SECRET, fetchImpl: withToken(inner) };
    await listExactDivisions({ ...base, refreshToken: 'rt-consent-6666-7777-8888', onRefreshToken: slow });
    expect(saved).toBe(true);
    await expect(
      listExactDivisions({
        ...base,
        refreshToken: 'rt-consent-9999-0000-1111',
        onRefreshToken: async () => {
          throw new Error('disk full');
        },
      }),
    ).rejects.toThrow(/could not save it/);
  });

  it('never passes a secret on in its error', async () => {
    const refreshToken = 'rt-consent-3333-4444-5555';
    const failing = stubFetch({});
    await expect(
      listExactDivisions({ region: 'nl', clientId: CLIENT_ID, clientSecret: CLIENT_SECRET, refreshToken, fetchImpl: withToken(failing), onRefreshToken: () => undefined }),
    ).rejects.toSatisfy((error: Error) => !error.message.includes(refreshToken) && !error.message.includes(CLIENT_SECRET));
  });
});

describe('fixes from the second review', () => {
  it('gives no comparison when the previous year has no periods for the same dates', () => {
    const months = (year: number, count: number, startMonth: number) =>
      Array.from({ length: count }, (_, i) => {
        const y = year + Math.floor((startMonth - 1 + i) / 12);
        const m = String(((startMonth - 1 + i) % 12) + 1).padStart(2, '0');
        return { period: i + 1, start: `${y}-${m}-01`, end: new Date(Date.UTC(y, Number(m), 0)).toISOString().slice(0, 10) };
      });
    // An 18-month year (July 2026 - December 2027) against a 12-month year before it (July 2025 - June 2026).
    expect(matchingPeriods(months(2025, 12, 7), '2026-07-01', '2027-12-31')).toBeUndefined();
    // Quarters a year earlier do not cover a single month closely enough.
    const quarters = [
      { period: 1, start: '2025-07-01', end: '2025-09-30' },
      { period: 2, start: '2025-10-01', end: '2025-12-31' },
    ];
    expect(matchingPeriods(quarters, '2026-08-01', '2026-08-28')).toBeUndefined();
    expect(matchingPeriods(months(2025, 12, 7), '2026-07-01', '2026-09-30')).toEqual({ from: 1, to: 3 });
    // A missing period in between is no comparison either.
    expect(matchingPeriods(months(2025, 12, 7).filter(entry => entry.period !== 2), '2026-07-01', '2026-09-30')).toBeUndefined();
    // Nor are a few days with no period.
    const gap = months(2025, 12, 7).map(entry => (entry.period === 2 ? { ...entry, start: '2025-08-04' } : entry));
    expect(matchingPeriods(gap, '2026-07-01', '2026-09-30')).toBeUndefined();
  });

  it('withholds an attached file that holds a secret of the connection, before it is encoded', async () => {
    const FILE = g(19);
    const fetchImpl = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.startsWith(`${API}/documents/DocumentAttachments`)) return Response.json({ d: { ID: FILE, FileName: 'x.txt', FileSize: 40 } });
      if (url.startsWith(`${BASE}/docs/SysAttachment.aspx`)) return new Response(`note ${CLIENT_SECRET} end`, { headers: { 'content-type': 'text/plain' } });
      return new Response(null, { status: 404 });
    });
    const gw = testGateway({ accessToken: KEY, fetchImpl, policy: {} });
    const result = await gw.callTool('get_attachment_file', { attachmentId: FILE });
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result)).not.toContain(Buffer.from(`note ${CLIENT_SECRET} end`).toString('base64'));
    expect(JSON.stringify(result)).not.toContain(CLIENT_SECRET);
    // Also written as UTF-16, both ways round.
    const be = Buffer.from(`x ${CLIENT_SECRET}`, 'utf16le').swap16();
    for (const bytes of [Buffer.from(`x ${CLIENT_SECRET}`, 'utf16le'), be, Buffer.concat([Buffer.from([0x41]), be])]) {
      const sixteen = vi.fn(async (input: string | URL | Request) => {
        const url = String(input);
        if (url.startsWith(`${API}/documents/DocumentAttachments`)) return Response.json({ d: { ID: FILE, FileName: 'x.txt', FileSize: 80 } });
        if (url.startsWith(`${BASE}/docs/SysAttachment.aspx`)) return new Response(new Uint8Array(bytes), { headers: { 'content-type': 'text/plain' } });
        return new Response(null, { status: 404 });
      });
      const again = await testGateway({ accessToken: KEY, fetchImpl: sixteen, policy: {} }).callTool('get_attachment_file', { attachmentId: FILE });
      expect(again.isError).toBe(true);
    }
  });

  it('redacts a secret in the names of the administrations', async () => {
    const inner = vi.fn(async (input: string | URL | Request) => {
      const url = String(input).split('?')[0];
      if (url === `${BASE}/api/v1/current/Me`) return Response.json({ d: { results: [{ CurrentDivision: DIVISION }] } });
      if (url === `${API}/system/Divisions`) return Response.json({ d: { results: [{ Code: DIVISION, Description: `Voorbeeld ${CLIENT_SECRET}` }] } });
      return new Response(null, { status: 404 });
    });
    const result = await listExactDivisions({ region: 'nl', clientId: CLIENT_ID, clientSecret: CLIENT_SECRET, refreshToken: 'rt-consent-2222-3333-4444', fetchImpl: withToken(inner), onRefreshToken: () => undefined });
    expect(JSON.stringify(result)).not.toContain(CLIENT_SECRET);
    // Without a way to save the rotated token, nothing is asked of Exact.
    await expect(listExactDivisions({ region: 'nl', clientId: CLIENT_ID, clientSecret: CLIENT_SECRET, refreshToken: 'rt-consent-2222-3333-5555', fetchImpl: withToken(inner) } as never)).rejects.toThrow(/onRefreshToken/);
  });
});
