// The Exact Online tools against a fake Exact Online: what each tool sends, what it gives on, and what it refuses
// before anything is sent. Answers are shaped as Exact's REST API (OData v2) gives them.
import { describe, expect, it } from 'vitest';
import { resolveExactChange, exactToolCatalog } from '../src/gateway.js';
import { API, stubFetch, testGateway, texts, g, type Stub } from './helpers.js';

const KEY = 'rT9-qq7Lm2-Zp4Vw8Jk'; // gitleaks:allow (a test value, not a key)
const EXACT_DATE = '/Date(1795132800000)/'; // 2026-11-20

function fake(routes: Record<string, Stub>, policy: { enableWrites?: boolean } = { enableWrites: true }) {
  const fetchImpl = stubFetch(routes);
  const gw = testGateway({ accessToken: KEY, fetchImpl, policy, maxAttempts: 1 });
  const calls = () =>
    (fetchImpl.mock.calls as unknown as Array<[string, RequestInit]>).map(([url, init]) => ({
      method: init?.method ?? 'GET',
      url,
      query: Object.fromEntries(new URLSearchParams(url.split('?')[1] ?? '')),
      body: typeof init?.body === 'string' ? (JSON.parse(init.body) as unknown) : init?.body,
    }));
  return { gw, fetchImpl, calls };
}

const at = (path: string, id: string) => `${API}${path}(guid'${id}')`;
const one = (record: Record<string, unknown>): Stub => ({ body: { d: { __metadata: { uri: 'x', type: 'y' }, ...record } } });
const list = (rows: Array<Record<string, unknown>>, next?: string): Stub => ({ body: { d: { results: rows, ...(next ? { __next: next } : {}) } } });

const INVOICES = '/salesinvoice/SalesInvoices';
const invoice = (id: string, status: number, extra: Record<string, unknown> = {}) => ({
  InvoiceID: id,
  InvoiceNumber: 26001,
  Type: 8020,
  Status: status,
  InvoiceDate: EXACT_DATE,
  Currency: 'EUR',
  AmountFC: 1210,
  SalesInvoiceLines: { __deferred: { uri: 'https://start.exactonline.nl/api/v1/1/salesinvoice/SalesInvoices/lines' } },
  ...extra,
});

describe('reads', () => {
  it('lists sales invoices with a filter built from numbers, GUIDs and dates only, and passes the next page on', async () => {
    const next = `${API}${INVOICES}?$select=InvoiceID&$skiptoken=guid'${g(99)}'`;
    const { gw, calls } = fake({ [`GET ${API}${INVOICES}`]: list([invoice(g(1), 20)], next) });
    const result = await gw.callTool('list_sales_invoices', {
      status: 20,
      type: 8021,
      customerId: g(21).toUpperCase(),
      from: '2026-01-01',
      to: '2026-03-31',
      pageSize: 20,
    });
    expect(result.isError, texts(result).join(' ')).toBeUndefined();
    const { query } = calls()[0]!;
    expect(query.$filter).toBe(
      `Status eq 20 and Type eq 8021 and OrderedBy eq guid'${g(21)}' and InvoiceDate ge datetime'2026-01-01' and InvoiceDate le datetime'2026-03-31'`,
    );
    expect(query.$top).toBe('20');
    expect(query.$select?.split(',')).toContain('InvoiceID');
    const data = result.structuredContent as { salesInvoices: Array<Record<string, unknown>>; nextPageToken: string };
    // Dates as ISO dates, OData's metadata and links to related records left out.
    expect(data.salesInvoices[0]).toEqual({ InvoiceID: g(1), InvoiceNumber: 26001, Type: 8020, Status: 20, InvoiceDate: '2026-11-20', Currency: 'EUR', AmountFC: 1210 });
    expect(data.nextPageToken).toBe(`guid'${g(99)}'`);

    // The token is sent back as Exact gave it.
    await gw.callTool('list_sales_invoices', { pageToken: `guid'${g(99)}'` });
    expect(calls()[1]!.query.$skiptoken).toBe(`guid'${g(99)}'`);
  });

  it('refuses a search with quotes, a page token it did not give, or a period that ends before it starts, before sending anything', async () => {
    const { gw, fetchImpl } = fake({});
    for (const [tool, input] of [
      ['list_accounts', { search: "O'Brien" }],
      ['list_accounts', { search: 'a"b' }],
      ['list_accounts', { search: 'a\\b' }],
      ['list_accounts', { pageToken: "guid'x' or 1 eq 1" }],
      ['list_sales_invoices', { from: '2026-03-01', to: '2026-02-01' }],
      ['list_transaction_lines', { financialPeriod: 3 }],
      ['list_sales_invoices', { status: 30 }],
    ] as const) {
      expect((await gw.callTool(tool, input as never)).isError, `${tool} ${JSON.stringify(input)}`).toBe(true);
    }
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('searches in names and codes with substringof, the text as an OData string', async () => {
    const { gw, calls } = fake({ [`GET ${API}/crm/Accounts`]: list([]) });
    await gw.callTool('list_accounts', { search: 'Jansen & Zn', kind: 'supplier' });
    expect(calls()[0]!.query.$filter).toBe("(substringof('Jansen & Zn',Name) eq true or substringof('Jansen & Zn',Code) eq true) and IsSupplier eq true");
  });

  it('never shows bank details or identification numbers: not on a relation, a contact or a payable', async () => {
    const { gw } = fake({
      [`GET ${at('/crm/Accounts', g(21))}`]: one({
        ID: g(21),
        Name: 'Jansen B.V.',
        BSN: '123456782',
        BankAccounts: { results: [{ BankAccount: 'NL00BANK0123456789', IBAN: 'NL00BANK0123456789', BICCode: 'BANKNL2A' }] },
      }),
      [`GET ${at('/crm/Contacts', g(22))}`]: one({ ID: g(22), FullName: 'Jan Jansen', SocialSecurityNumber: '123456782' }),
      [`GET ${API}/cashflow/Payments`]: list([{ ID: g(30), AccountBankAccountNumber: 'NL00BANK0123456789', BankAccountID: g(31), AmountFC: 10 }]),
    });
    const results = [
      await gw.callTool('get_account', { accountId: g(21) }),
      await gw.callTool('get_contact', { contactId: g(22) }),
      await gw.callTool('list_payments', {}),
    ];
    for (const result of results) {
      expect(result.isError, texts(result).join(' ')).toBeUndefined();
      expect(JSON.stringify(result)).not.toMatch(/NL00BANK|BANKNL2A|123456782|BankAccount|IBAN|BSN/);
    }
    expect(results[0]!.structuredContent).toEqual({ account: { ID: g(21), Name: 'Jansen B.V.' } });
  });

  it('refuses an answer that holds another record than the one asked for', async () => {
    const { gw } = fake({ [`GET ${at(INVOICES, g(1))}`]: one(invoice(g(2), 20)) });
    const result = await gw.callTool('get_sales_invoice', { invoiceId: g(1) });
    expect(result.isError).toBe(true);
    expect(texts(result).join(' ')).toContain('without the expected data');
  });

  it('gives a sales invoice with its lines', async () => {
    const { gw, calls } = fake({
      [`GET ${at(INVOICES, g(1))}`]: one(invoice(g(1), 20)),
      [`GET ${API}/salesinvoice/SalesInvoiceLines`]: list([{ ID: g(50), InvoiceID: g(1), Description: 'Advies', Quantity: 2, UnitPrice: 500 }]),
    });
    const result = await gw.callTool('get_sales_invoice', { invoiceId: g(1) });
    const data = result.structuredContent as { salesInvoice: { lines: unknown[]; Status: number } };
    expect(data.salesInvoice.Status).toBe(20);
    expect(data.salesInvoice.lines).toEqual([{ ID: g(50), InvoiceID: g(1), Description: 'Advies', Quantity: 2, UnitPrice: 500 }]);
    expect(calls()[1]!.query.$filter).toBe(`InvoiceID eq guid'${g(1)}'`);
  });

  it('checks the connection and gives a reason when Exact throttles', async () => {
    const { gw } = fake({ [`GET https://start.exactonline.nl/api/v1/current/Me`]: { status: 429, body: {} } });
    const result = await gw.callTool('check_connection', {});
    expect(result.structuredContent).toMatchObject({ connected: false, reason: 'throttled', httpStatus: 429 });
  });
});

describe('sales invoices', () => {
  it('creates an invoice with item lines mapped to Exact, as an invoice by default', async () => {
    const { gw, calls } = fake({ [`POST ${API}${INVOICES}`]: { status: 201, body: { d: invoice(g(3), 20) } } });
    const result = await gw.callTool('create_sales_invoice', {
      orderedById: g(21),
      journal: '70',
      invoiceDate: '2026-11-20',
      yourRef: 'PO 12',
      lines: [{ itemId: g(40), quantity: 2, unitPrice: 500, vatCode: '2', discount: 0.1 }],
    });
    expect(result.isError, texts(result).join(' ')).toBeUndefined();
    expect(calls()[0]!.body).toEqual({
      Type: 8020,
      OrderedBy: g(21),
      Journal: '70',
      InvoiceDate: '2026-11-20',
      YourRef: 'PO 12',
      SalesInvoiceLines: [{ Item: g(40), Quantity: 2, UnitPrice: 500, VATCode: '2', Discount: 0.1 }],
    });
    expect((result.structuredContent as { salesInvoice: { InvoiceID: string } }).salesInvoice.InvoiceID).toBe(g(3));
  });

  it('changes an unprocessed invoice and gives the old values; refuses a processed one without writing', async () => {
    const open = fake({
      [`GET ${at(INVOICES, g(3))}`]: one(invoice(g(3), 20, { YourRef: 'old' })),
      [`PUT ${at(INVOICES, g(3))}`]: { status: 204 },
    });
    const result = await open.gw.callTool('update_sales_invoice', { invoiceId: g(3), yourRef: 'new' });
    expect(result.isError, texts(result).join(' ')).toBeUndefined();
    expect(open.calls().map(call => call.method)).toEqual(['GET', 'PUT', 'GET']);
    expect(open.calls()[1]!.body).toEqual({ YourRef: 'new' });
    expect((result.structuredContent as { before: unknown }).before).toEqual({ YourRef: 'old' });

    const processed = fake({ [`GET ${at(INVOICES, g(7))}`]: one(invoice(g(7), 50)) });
    const refused = await processed.gw.callTool('update_sales_invoice', { invoiceId: g(7), yourRef: 'new' });
    expect(refused.isError).toBe(true);
    expect(texts(refused).join(' ')).toContain('status 50');
    expect(processed.calls().map(call => call.method)).toEqual(['GET']);
  });

  it('deletes only an unprocessed invoice, checked right before the delete', async () => {
    const draft = fake({ [`GET ${at(INVOICES, g(3))}`]: one(invoice(g(3), 10)), [`DELETE ${at(INVOICES, g(3))}`]: { status: 204 } });
    const result = await draft.gw.callTool('delete_sales_invoice_draft', { invoiceId: g(3) });
    expect(result.structuredContent).toMatchObject({ deleted: true, before: { Status: 10 } });
    expect(draft.calls().map(call => call.method)).toEqual(['GET', 'DELETE']);

    const processed = fake({ [`GET ${at(INVOICES, g(7))}`]: one(invoice(g(7), 50)) });
    expect((await processed.gw.callTool('delete_sales_invoice_draft', { invoiceId: g(7) })).isError).toBe(true);
    expect(processed.calls().map(call => call.method)).toEqual(['GET']);
  });

  it("processes an invoice and e-mails it to the customer's own address, with no receiver, sender or layout", async () => {
    let reads = 0;
    const fetchImpl = stubFetch({});
    fetchImpl.mockImplementation(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input).split('?')[0];
      if (init?.method === 'POST') return Response.json({ d: { InvoiceID: g(3), DocumentCreationSuccess: 'Document created', EmailCreationSuccess: 'E-mail sent' } });
      if (url === at(INVOICES, g(3))) return Response.json({ d: invoice(g(3), reads++ === 0 ? 20 : 50) });
      return Response.json({}, { status: 404 });
    });
    const gw = testGateway({ accessToken: KEY, fetchImpl, policy: { enableWrites: true }, maxAttempts: 1 });
    const result = await gw.callTool('process_sales_invoice', { invoiceId: g(3), sendEmail: true });
    expect(result.structuredContent).toEqual({
      processed: true,
      invoiceId: g(3),
      invoiceNumber: 26001,
      status: 50,
      documentCreated: true,
      emailSent: true,
    });
    const post = (fetchImpl.mock.calls as unknown as Array<[string, RequestInit]>).find(([, init]) => init?.method === 'POST')!;
    expect(post[0]).toBe(`${API}/salesinvoice/PrintedSalesInvoices`);
    expect(JSON.parse(String(post[1].body))).toEqual({ InvoiceID: g(3), SendEmailToCustomer: true });
    // Exact's own texts are not given on.
    expect(JSON.stringify(result)).not.toContain('E-mail sent');

    const tool = exactToolCatalog.find(entry => entry.name === 'process_sales_invoice')!;
    expect(Object.keys(tool.inputSchema.properties as object).sort()).toEqual(['invoiceDate', 'invoiceId', 'sendEmail']);
  });

  it('refuses to process an invoice that is already processed', async () => {
    const { gw, calls } = fake({ [`GET ${at(INVOICES, g(7))}`]: one(invoice(g(7), 50)) });
    expect((await gw.callTool('process_sales_invoice', { invoiceId: g(7) })).isError).toBe(true);
    expect(calls().map(call => call.method)).toEqual(['GET']);
  });
});

describe('bookings', () => {
  it('books a purchase invoice with cost lines, and a credit note as type 31', async () => {
    const { gw, calls } = fake({ [`POST ${API}/purchaseentry/PurchaseEntries`]: { status: 201, body: { d: { EntryID: g(6), Status: 20 } } } });
    const input = {
      supplierId: g(23),
      journal: '60',
      entryDate: '2026-11-20',
      yourRef: 'F-1001',
      lines: [{ glAccountId: g(41), amount: 100, vatCode: '2', description: 'Kantoorartikelen' }],
    };
    expect((await gw.callTool('create_purchase_entry', input)).isError).toBeUndefined();
    expect(calls()[0]!.body).toEqual({
      Journal: '60',
      EntryDate: '2026-11-20',
      YourRef: 'F-1001',
      Supplier: g(23),
      Type: 30,
      PurchaseEntryLines: [{ GLAccount: g(41), AmountFC: 100, VATCode: '2', Description: 'Kantoorartikelen' }],
    });
    await gw.callTool('create_purchase_entry', { ...input, creditNote: true });
    expect((calls()[1]!.body as { Type: number }).Type).toBe(31);
  });

  it('books a general journal entry only when the lines balance, with the date on every line', async () => {
    const { gw, calls, fetchImpl } = fake({ [`POST ${API}/generaljournalentry/GeneralJournalEntries`]: { status: 201, body: { d: { EntryID: g(11) } } } });
    const unbalanced = await gw.callTool('create_general_journal_entry', {
      journalCode: '90',
      date: '2026-11-20',
      lines: [
        { glAccountId: g(41), amount: 100 },
        { glAccountId: g(42), amount: -99.99 },
      ],
    });
    expect(unbalanced.isError).toBe(true);
    expect(fetchImpl).not.toHaveBeenCalled();
    const result = await gw.callTool('create_general_journal_entry', {
      journalCode: '90',
      date: '2026-11-20',
      lines: [
        { glAccountId: g(41), amount: 100.1 },
        { glAccountId: g(42), amount: -100.1, description: 'Overlopende post' },
      ],
    });
    expect(result.isError, texts(result).join(' ')).toBeUndefined();
    expect(calls()[0]!.body).toEqual({
      JournalCode: '90',
      GeneralJournalEntryLines: [
        { Date: '2026-11-20', GLAccount: g(41), AmountFC: 100.1 },
        { Date: '2026-11-20', GLAccount: g(42), AmountFC: -100.1, Description: 'Overlopende post' },
      ],
    });
  });
});

describe('payments registered in the books', () => {
  const RECEIVABLES = '/cashflow/Receivables';
  const PAYABLES = '/cashflow/Payments';
  const JOURNALS = `GET ${API}/financial/Journals`;
  const openItem = (id: string, extra: Record<string, unknown> = {}) => ({
    ID: id,
    Account: g(21).toUpperCase(),
    GLAccount: g(43),
    AmountFC: 1210,
    Currency: 'EUR',
    InvoiceNumber: 26001,
    Status: 20,
    BankAccountNumber: 'NL00TEST0000000000',
    ...extra,
  });
  const journals = list([
    { ID: g(60), Code: '20', Type: 12 },
    { ID: g(61), Code: '10', Type: 10 },
    { ID: g(62), Code: '70', Type: 20 },
  ]);

  it("records a customer's payment as a bank line on the open item's own relation and account, with the invoice number", async () => {
    const { gw, calls } = fake({
      [`GET ${at(RECEIVABLES, g(30))}`]: one(openItem(g(30))),
      [JOURNALS]: journals,
      [`POST ${API}/financialtransaction/BankEntries`]: { status: 201, body: { d: { EntryID: g(70), EntryNumber: 26100 } } },
    });
    const result = await gw.callTool('register_payment', { kind: 'receivable', openItemId: g(30), journalCode: '20', date: '2026-11-25', description: 'Betaling' });
    expect(result.isError, texts(result).join(' ')).toBeUndefined();
    const made = calls();
    expect(made.map(call => `${call.method} ${call.url.split('?')[0]}`)).toEqual([
      `GET ${at(RECEIVABLES, g(30))}`,
      `GET ${API}/financial/Journals`,
      `POST ${API}/financialtransaction/BankEntries`,
      `GET ${at(RECEIVABLES, g(30))}`,
    ]);
    expect(made[1]!.query.$filter).toBe("Code eq '20'");
    expect(made[2]!.body).toEqual({
      JournalCode: '20',
      Currency: 'EUR',
      BankEntryLines: [{ Date: '2026-11-25', Account: g(21), GLAccount: g(43), AmountFC: 1210, OurRef: 26001, Description: 'Betaling' }],
    });
    expect(result.structuredContent).toMatchObject({ registered: true, kind: 'receivable', entryId: g(70), entryNumber: 26100, amount: 1210, currency: 'EUR', invoiceNumber: 26001 });
    expect(JSON.stringify(result.structuredContent)).not.toMatch(/NL00TEST/);
  });

  it('records a partial payment to a supplier as money out in a cash journal', async () => {
    const { gw, calls } = fake({
      [`GET ${at(PAYABLES, g(31))}`]: one(openItem(g(31), { AmountFC: -500 })),
      [JOURNALS]: journals,
      [`POST ${API}/financialtransaction/CashEntries`]: { status: 201, body: { d: { EntryID: g(71) } } },
    });
    const result = await gw.callTool('register_payment', { kind: 'payable', openItemId: g(31), journalCode: '10', date: '2026-11-25', amount: 200.5 });
    expect(result.isError, texts(result).join(' ')).toBeUndefined();
    const post = calls().find(call => call.method === 'POST')!;
    expect(post.body).toMatchObject({ JournalCode: '10', CashEntryLines: [{ AmountFC: -200.5, Account: g(21), GLAccount: g(43) }] });
  });

  it('refuses before writing: an item that is not open, more than is open, a journal that is not bank or cash', async () => {
    const routes = {
      [`GET ${at(RECEIVABLES, g(32))}`]: one(openItem(g(32), { Status: 50 })),
      [`GET ${at(RECEIVABLES, g(33))}`]: one(openItem(g(33))),
      [JOURNALS]: journals,
    };
    const { gw, calls } = fake(routes);
    const base = { kind: 'receivable', journalCode: '20', date: '2026-11-25' };
    for (const input of [
      { ...base, openItemId: g(32) },
      { ...base, openItemId: g(33), amount: 1210.01 },
      { ...base, openItemId: g(33), journalCode: '70' },
      { ...base, openItemId: g(33), journalCode: '99' },
    ]) {
      const result = await gw.callTool('register_payment', input);
      expect(result.isError, JSON.stringify(input)).toBe(true);
    }
    expect(calls().filter(call => call.method !== 'GET')).toEqual([]);
  });

  it('takes no bank account, relation or receiver, and refuses a zero or negative amount before anything is sent', async () => {
    const { gw, fetchImpl } = fake({});
    const base = { kind: 'receivable', openItemId: g(30), journalCode: '20', date: '2026-11-25' };
    for (const extra of [{ amount: 0 }, { amount: -5 }, { accountId: g(99) }, { bankAccount: 'NL00TEST0000000000' }, { glAccountId: g(98) }] as Array<Record<string, string | number>>) {
      expect((await gw.callTool('register_payment', { ...base, ...extra })).isError, JSON.stringify(extra)).toBe(true);
    }
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('sends the entry once: a failure on the write is not retried', async () => {
    const { gw, calls } = fake({
      [`GET ${at(RECEIVABLES, g(30))}`]: one(openItem(g(30))),
      [JOURNALS]: journals,
      [`POST ${API}/financialtransaction/BankEntries`]: { status: 503, body: {} },
    });
    const result = await gw.callTool('register_payment', { kind: 'receivable', openItemId: g(30), journalCode: '20', date: '2026-11-25' });
    expect(result.isError).toBe(true);
    expect(calls().filter(call => call.method === 'POST')).toHaveLength(1);
  });

  it('resolves to the kind, the open item, the journal and the date for the log, never the amount or the text', () => {
    const resolution = resolveExactChange('register_payment', {
      kind: 'payable',
      openItemId: g(31).toUpperCase(),
      journalCode: '20',
      date: '2026-11-25',
      amount: 99.95,
      description: 'Jansen B.V.',
    });
    expect(resolution).toEqual({
      ok: true,
      change: {
        tool: 'register_payment',
        action: 'register',
        record: 'payment',
        movesMoney: false,
        requiresConfirmation: false,
        values: { kind: 'payable', openItemId: g(31), journalCode: '20', date: '2026-11-25' },
      },
    });
  });
});

describe('quotations and time', () => {
  const QUOTATIONS = '/crm/Quotations';
  it('deletes only a draft quotation, checked right before the delete', async () => {
    const draft = fake({ [`GET ${at(QUOTATIONS, g(9))}`]: one({ QuotationID: g(9), Status: 20 }), [`DELETE ${at(QUOTATIONS, g(9))}`]: { status: 204 } });
    expect((await draft.gw.callTool('delete_quotation_draft', { quotationId: g(9) })).structuredContent).toMatchObject({ deleted: true });
    const open = fake({ [`GET ${at(QUOTATIONS, g(9))}`]: one({ QuotationID: g(9), Status: 25 }) });
    expect((await open.gw.callTool('delete_quotation_draft', { quotationId: g(9) })).isError).toBe(true);
    expect(open.calls().map(call => call.method)).toEqual(['GET']);
  });

  it('accepts a quotation into a sales invoice only with a journal, and sends no e-mail on reject', async () => {
    const { gw, calls, fetchImpl } = fake({
      [`GET ${at(QUOTATIONS, g(9))}`]: one({ QuotationID: g(9), Status: 25 }),
      [`POST ${API}/crm/AcceptQuotation`]: { body: { d: { QuotationID: g(9), SuccessMessage: 'ok' } } },
      [`POST ${API}/crm/RejectQuotation`]: { body: { d: { QuotationID: g(9), ErrorMessage: 'Not allowed' } } },
    });
    expect((await gw.callTool('accept_quotation', { quotationId: g(9), action: 'sales_invoice' })).isError).toBe(true);
    expect(fetchImpl).not.toHaveBeenCalled();
    const accepted = await gw.callTool('accept_quotation', { quotationId: g(9), action: 'sales_invoice', invoiceJournal: '70' });
    expect(accepted.structuredContent).toMatchObject({ succeeded: true, quotationId: g(9) });
    expect(calls()[1]!.body).toEqual({ QuotationID: g(9), Action: 2, InvoiceJournal: '70' });
    const rejected = await gw.callTool('reject_quotation', { quotationId: g(9) });
    expect(rejected.structuredContent).toMatchObject({ succeeded: false });
    expect(JSON.stringify(rejected)).not.toContain('Not allowed');
    const body = calls().find(call => call.url.endsWith('/RejectQuotation'))!.body;
    expect(body).toEqual({ QuotationID: g(9) });
  });

  it('changes a time entry while it is a draft or rejected, and deletes it only as a draft', async () => {
    const TIME = '/project/TimeTransactions';
    const draft = fake({
      [`GET ${at(TIME, g(14))}`]: one({ ID: g(14), HourStatus: 1, Quantity: 2 }),
      [`PUT ${at(TIME, g(14))}`]: { status: 204 },
      [`DELETE ${at(TIME, g(14))}`]: { status: 204 },
    });
    const update = await draft.gw.callTool('update_time_transaction', { timeTransactionId: g(14), quantity: 3, status: 'submitted' });
    expect(update.isError, texts(update).join(' ')).toBeUndefined();
    expect(draft.calls()[1]!.body).toEqual({ Quantity: 3, HourStatus: 10 });
    expect((await draft.gw.callTool('delete_time_transaction_draft', { timeTransactionId: g(14) })).structuredContent).toMatchObject({ deleted: true });

    const submitted = fake({ [`GET ${at(TIME, g(15))}`]: one({ ID: g(15), HourStatus: 10 }) });
    expect((await submitted.gw.callTool('update_time_transaction', { timeTransactionId: g(15), quantity: 1 })).isError).toBe(true);
    expect((await submitted.gw.callTool('delete_time_transaction_draft', { timeTransactionId: g(15) })).isError).toBe(true);
    expect(submitted.calls().map(call => call.method)).toEqual(['GET', 'GET']);

    const rejected = fake({
      [`GET ${at(TIME, g(16))}`]: one({ ID: g(16), HourStatus: 2, Quantity: 2 }),
      [`PUT ${at(TIME, g(16))}`]: { status: 204 },
    });
    const fixed = await rejected.gw.callTool('update_time_transaction', { timeTransactionId: g(16), quantity: 1 });
    expect(fixed.isError, texts(fixed).join(' ')).toBeUndefined();
    expect((await rejected.gw.callTool('delete_time_transaction_draft', { timeTransactionId: g(16) })).isError).toBe(true);
    expect(rejected.calls().some(call => call.method === 'DELETE')).toBe(false);
  });

  it('writes time only on a project or a customer', async () => {
    const { gw, fetchImpl } = fake({});
    expect((await gw.callTool('create_time_transaction', { itemId: g(40), quantity: 2 })).isError).toBe(true);
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

describe('documents', () => {
  it('attaches a file as base64 to a document of this administration, and refuses bad base64 or a file of another type', async () => {
    const { gw, calls, fetchImpl } = fake({
      [`GET ${at('/documents/Documents', g(15))}`]: one({ ID: g(15), Subject: 'Factuur' }),
      [`POST ${API}/documents/DocumentAttachments`]: { status: 201, body: { d: { ID: g(16), Document: g(15), FileName: 'factuur.pdf', FileSize: 9, Url: 'https://x' } } },
    });
    expect((await gw.callTool('attach_file', { documentId: g(15), fileName: 'factuur.pdf', contentBase64: 'not base64!' })).isError).toBe(true);
    // An executable is none of the types Exact takes, whatever its name says.
    expect((await gw.callTool('attach_file', { documentId: g(15), fileName: 'factuur.pdf', contentBase64: Buffer.from('MZ\x90\x00binary').toString('base64') })).isError).toBe(true);
    expect((await gw.callTool('attach_file', { documentId: g(15), fileName: 'script.exe', contentBase64: Buffer.from('MZ\x90\x00binary').toString('base64') })).isError).toBe(true);
    expect(fetchImpl).not.toHaveBeenCalled();
    const result = await gw.callTool('attach_file', { documentId: g(15), fileName: 'factuur.pdf', contentBase64: 'JVBERi0xLjQK' });
    expect(result.structuredContent).toEqual({ attachment: { ID: g(16), Document: g(15), FileName: 'factuur.pdf', FileSize: 9 } });
    expect(calls()[1]!.body).toEqual({ Document: g(15), FileName: 'factuur.pdf', Attachment: 'JVBERi0xLjQK' });
  });
});

describe('relations abroad', () => {
  it('sends the country of a new or changed relation as an ISO 3166-1 alpha-2 code, in capitals', async () => {
    const { gw, calls } = fake({
      [`POST ${API}/crm/Accounts`]: { status: 201, body: { d: { ID: g(30), Name: 'Beispiel GmbH', Country: 'DE' } } },
      [`GET ${at('/crm/Accounts', g(21))}`]: one({ ID: g(21), Name: 'Voorbeeld B.V.', Country: 'NL' }),
      [`PUT ${at('/crm/Accounts', g(21))}`]: { status: 204 },
    });
    const created = await gw.callTool('create_account', { name: 'Beispiel GmbH', country: 'de', city: 'Hamburg', status: 'customer' });
    expect(created.isError, texts(created).join(' ')).toBeUndefined();
    expect(calls()[0]!.body).toEqual({ Name: 'Beispiel GmbH', Country: 'DE', City: 'Hamburg', Status: 'C' });
    const updated = await gw.callTool('update_account', { accountId: g(21), country: 'DK' });
    expect(updated.isError, texts(updated).join(' ')).toBeUndefined();
    expect(calls().find(call => call.method === 'PUT')!.body).toEqual({ Country: 'DK' });
  });

  it('refuses a country that is not an ISO 3166-1 alpha-2 code before anything is sent', async () => {
    const { gw, fetchImpl } = fake({});
    for (const country of ['XX', 'DNK', 'Danmark', 'D', 'UK', '']) {
      const result = await gw.callTool('create_account', { name: 'Testkunde', country });
      expect(result.isError, country).toBe(true);
    }
    expect((await gw.callTool('update_account', { accountId: g(21), country: 'EU' })).isError).toBe(true);
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

describe('the write gate', () => {
  it('refuses every write when writes are off, without sending anything', async () => {
    const { gw, fetchImpl } = fake({}, {});
    for (const entry of exactToolCatalog.filter(tool => tool.riskLevel !== 'read')) {
      const result = await gw.callTool(entry.name, {});
      expect(result.isError, entry.name).toBe(true);
    }
    expect((await gw.callTool('create_account', { name: 'x' })).isError).toBe(true);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('declares no tool that moves money, needs confirmation or names a receiver', () => {
    for (const entry of exactToolCatalog) {
      expect(entry.requiresConfirmation).toBe(false);
      if (entry.change) expect(entry.change.movesMoney).toBe(false);
      expect(Object.keys(entry.inputSchema.properties as object).join(',')).not.toMatch(/receiver|recipient|iban|bic|bank|division/i);
    }
  });

  it('resolves a change to ids, dates, codes, numbers and counts only, never names, amounts or texts', () => {
    const resolution = resolveExactChange('create_sales_invoice', {
      orderedById: g(21).toUpperCase(),
      journal: '70',
      type: 8021,
      invoiceDate: '2026-11-20',
      description: 'Jansen B.V. advies',
      lines: [{ itemId: g(40), quantity: 1, unitPrice: 999 }],
    });
    expect(resolution).toEqual({
      ok: true,
      change: {
        tool: 'create_sales_invoice',
        action: 'create',
        record: 'sales_invoice',
        movesMoney: false,
        requiresConfirmation: false,
        values: { orderedById: g(21), journal: '70', type: 8021, invoiceDate: '2026-11-20', lines: 1 },
      },
    });
    const update = resolveExactChange('update_account', { accountId: g(21), name: 'Nieuwe Naam', email: 'a@b.test' });
    expect(update.ok && update.change.values).toEqual({ accountId: g(21), fields: 'email,name' });
    expect(resolveExactChange('list_sales_invoices', {}).ok).toBe(false);
    expect(resolveExactChange('create_general_journal_entry', { journalCode: '90', date: '2026-11-20', lines: [] }).ok).toBe(false);
  });
});
