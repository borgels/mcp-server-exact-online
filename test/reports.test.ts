// Reports in a fixed form: the balance sheet, the profit and loss and the aging lists are read page by page and given
// as named fields per account, totals, the currency and the period, never as Exact's own rows. Made-up figures.
import { describe, expect, it } from 'vitest';
import { exactToolCatalog } from '../src/gateway.js';
import { API, DIVISION, g, stubFetch, testGateway, texts, type Stub } from './helpers.js';

const KEY = 'rT9-qq7Lm2-Zp4Vw8Jk'; // gitleaks:allow (a test value, not a key)
const list = (rows: Array<Record<string, unknown>>, next?: string): Stub => ({ body: { d: { results: rows, ...(next ? { __next: next } : {}) } } });
const exactDate = (iso: string) => `/Date(${Date.parse(`${iso}T00:00:00Z`)})/`;

function fake(routes: Record<string, Stub | ((url: string) => Stub)>) {
  const fetchImpl = stubFetch({});
  fetchImpl.mockImplementation(async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const route = routes[`${init?.method ?? 'GET'} ${url.split('?')[0]}`];
    const stub = typeof route === 'function' ? route(url) : route;
    if (!stub) return new Response('{}', { status: 404, headers: { 'content-type': 'application/json' } });
    return new Response(JSON.stringify(stub.body), { status: stub.status ?? 200, headers: { 'content-type': 'application/json' } });
  });
  const gw = testGateway({ accessToken: KEY, fetchImpl, maxAttempts: 1 });
  const queries = () =>
    (fetchImpl.mock.calls as unknown as Array<[string]>).map(([url]) => ({
      path: url.split('?')[0],
      query: Object.fromEntries(new URLSearchParams(url.split('?')[1] ?? '')),
    }));
  return { gw, queries };
}

const DIVISIONS = { [`GET ${API}/system/Divisions`]: list([{ Code: DIVISION, Description: 'Testbedrijf B.V.', Currency: 'EUR' }]) };
// A financial year from July to June: period 1 is July 2025, period 12 June 2026.
const PERIODS = {
  [`GET ${API}/financial/FinancialPeriods`]: list(
    Array.from({ length: 12 }, (_, index) => {
      const start = new Date(Date.UTC(2025, 6 + index, 1));
      const end = new Date(Date.UTC(2025, 7 + index, 0));
      return { ID: g(500 + index), FinYear: 2026, FinPeriod: index + 1, StartDate: exactDate(start.toISOString().slice(0, 10)), EndDate: exactDate(end.toISOString().slice(0, 10)) };
    }),
  ),
};
const row = (account: number, code: string, periodNo: number, debit: number, credit: number, type = 'W') => ({
  __metadata: { uri: 'x', type: 'y' },
  ID: g(1000 + account * 100 + periodNo),
  ReportingYear: 2026,
  ReportingPeriod: periodNo,
  BalanceType: type,
  GLAccount: g(account),
  GLAccountCode: code,
  GLAccountDescription: `Account ${code}`,
  AmountDebit: debit,
  AmountCredit: credit,
  Amount: Math.round((debit - credit) * 100) / 100,
  Count: 3,
  Status: 50,
});

describe('profit and loss', () => {
  it('adds up the periods per account across pages, with totals, profit, currency and the dates of a July-June year', async () => {
    const next = `${API}/financial/ReportingBalance?$skiptoken=guid'${g(77)}'`;
    const { gw, queries } = fake({
      ...DIVISIONS,
      ...PERIODS,
      [`GET ${API}/financial/ReportingBalance`]: url =>
        url.includes('skiptoken')
          ? list([row(80, '8000', 2, 0, 1000.1), row(40, '4000', 2, 250.2, 0)])
          : list([row(80, '8000', 1, 0, 2000.2), row(40, '4000', 1, 300.3, 0), row(41, '4100', 1, 0.1, 0)], next),
    });
    const result = await gw.callTool('get_profit_and_loss', { year: 2026, fromPeriod: 1, toPeriod: 2 });
    expect(result.isError, texts(result).join(' ')).toBeUndefined();
    expect(queries()[0]!.query.$filter).toBe("BalanceType eq 'W' and ReportingYear eq 2026 and ReportingPeriod ge 1 and ReportingPeriod le 2");
    expect(result.structuredContent).toEqual({
      report: 'profit_and_loss',
      financialYear: 2026,
      fromPeriod: 1,
      toPeriod: 2,
      startDate: '2025-07-01',
      endDate: '2025-08-31',
      currency: 'EUR',
      accounts: [
        { glAccountId: g(40), code: '4000', description: 'Account 4000', debit: '550.50', credit: '0.00', amount: '550.50' },
        { glAccountId: g(41), code: '4100', description: 'Account 4100', debit: '0.10', credit: '0.00', amount: '0.10' },
        { glAccountId: g(80), code: '8000', description: 'Account 8000', debit: '0.00', credit: '3000.30', amount: '-3000.30' },
      ],
      totals: { debit: '550.60', credit: '3000.30', amount: '-2449.70', profit: '2449.70' },
      complete: true,
    });
  });

  it('refuses a period range that runs backwards before anything is sent', async () => {
    const { gw, queries } = fake({});
    expect((await gw.callTool('get_profit_and_loss', { year: 2026, fromPeriod: 5, toPeriod: 2 })).isError).toBe(true);
    expect((await gw.callTool('get_profit_and_loss', { year: 2026, pageToken: '1' })).isError).toBe(true);
    expect(queries()).toEqual([]);
  });

  it('says when the report has more rows than one answer reads', async () => {
    let page = 0;
    const { gw } = fake({
      ...DIVISIONS,
      ...PERIODS,
      [`GET ${API}/financial/ReportingBalance`]: () => {
        page += 1;
        return list([row(80, '8000', 1, 0, 1)], `${API}/financial/ReportingBalance?$skiptoken=${page}`);
      },
    });
    const result = await gw.callTool('get_profit_and_loss', { year: 2026 });
    const data = result.structuredContent as { complete: boolean; note: string; totals: { credit: string } };
    expect(data.complete).toBe(false);
    expect(data.note).toMatch(/only part/);
    expect(page).toBe(30);
    expect(data.totals.credit).toBe('30.00');
  });
});

describe('balance sheet', () => {
  it('includes the opening balances of period 0 and gives the balances; dates are null when Exact does not give them', async () => {
    const { gw, queries } = fake({
      ...DIVISIONS,
      [`GET ${API}/financial/ReportingBalance`]: list([row(10, '1000', 0, 500, 0, 'B'), row(10, '1000', 3, 120, 20, 'B'), row(16, '1600', 3, 0, 600, 'B')]),
    });
    const result = await gw.callTool('get_balance_sheet', { year: 2026, toPeriod: 3 });
    expect(result.isError, texts(result).join(' ')).toBeUndefined();
    expect(queries()[0]!.query.$filter).toBe("BalanceType eq 'B' and ReportingYear eq 2026 and ReportingPeriod le 3");
    expect(result.structuredContent).toMatchObject({
      report: 'balance_sheet',
      fromPeriod: null,
      toPeriod: 3,
      startDate: null,
      endDate: null,
      currency: 'EUR',
      accounts: [
        { code: '1000', debit: '620.00', credit: '20.00', amount: '600.00' },
        { code: '1600', debit: '0.00', credit: '600.00', amount: '-600.00' },
      ],
      totals: { debit: '620.00', credit: '620.00', amount: '0.00' },
      complete: true,
    });
    expect(result.structuredContent).not.toHaveProperty('totals.profit');
  });
});

describe('trial balance', () => {
  it('gives every account with its opening balance, the movement in the periods asked for and the closing balance', async () => {
    const { gw, queries } = fake({
      ...DIVISIONS,
      ...PERIODS,
      [`GET ${API}/financial/ReportingBalance`]: list([
        row(10, '1000', 0, 500, 0, 'B'),
        row(10, '1000', 1, 100, 0, 'B'),
        row(10, '1000', 2, 50, 20, 'B'),
        row(10, '1000', 3, 0, 10, 'B'),
        row(16, '1600', 0, 0, 500, 'B'),
        row(16, '1600', 3, 0, 120.4, 'B'),
        row(80, '8000', 1, 0, 100),
        row(80, '8000', 2, 0, 200.2),
        row(40, '4000', 2, 300.6, 0),
        // Outside what was asked for, whatever an answer holds: a later period, another year, no balance type.
        row(40, '4000', 4, 999, 0),
        { ...row(40, '4000', 2, 999, 0), ReportingYear: 2025 },
        { ...row(40, '4000', 2, 999, 0), BalanceType: null },
      ]),
    });
    const result = await gw.callTool('get_trial_balance', { year: 2026, fromPeriod: 2, toPeriod: 3 });
    expect(result.isError, texts(result).join(' ')).toBeUndefined();
    expect(queries()[0]!.query.$filter).toBe('ReportingYear eq 2026 and ReportingPeriod le 3');
    expect(result.structuredContent).toEqual({
      report: 'trial_balance',
      financialYear: 2026,
      fromPeriod: 2,
      toPeriod: 3,
      startDate: '2025-08-01',
      endDate: '2025-09-30',
      currency: 'EUR',
      accounts: [
        { glAccountId: g(10), code: '1000', description: 'Account 1000', balanceType: 'balance_sheet', opening: '600.00', debit: '50.00', credit: '30.00', movement: '20.00', closing: '620.00' },
        { glAccountId: g(16), code: '1600', description: 'Account 1600', balanceType: 'balance_sheet', opening: '-500.00', debit: '0.00', credit: '120.40', movement: '-120.40', closing: '-620.40' },
        { glAccountId: g(40), code: '4000', description: 'Account 4000', balanceType: 'profit_and_loss', opening: '0.00', debit: '300.60', credit: '0.00', movement: '300.60', closing: '300.60' },
        { glAccountId: g(80), code: '8000', description: 'Account 8000', balanceType: 'profit_and_loss', opening: '-100.00', debit: '0.00', credit: '200.20', movement: '-200.20', closing: '-300.20' },
      ],
      totals: { opening: '0.00', debit: '350.60', credit: '350.60', movement: '0.00', closing: '0.00' },
      complete: true,
    });
  });

  it('covers the whole year without periods: the opening balance is period 0', async () => {
    const { gw, queries } = fake({
      ...DIVISIONS,
      [`GET ${API}/financial/ReportingBalance`]: list([row(10, '1000', 0, 500, 0, 'B'), row(10, '1000', 7, 25, 0, 'B'), row(80, '8000', 1, 0, 25)]),
    });
    const result = await gw.callTool('get_trial_balance', { year: 2026 });
    expect(result.isError, texts(result).join(' ')).toBeUndefined();
    expect(queries()[0]!.query.$filter).toBe('ReportingYear eq 2026');
    expect(result.structuredContent).toMatchObject({
      fromPeriod: null,
      toPeriod: null,
      accounts: [
        { code: '1000', opening: '500.00', movement: '25.00', closing: '525.00' },
        { code: '8000', opening: '0.00', movement: '-25.00', closing: '-25.00' },
      ],
      totals: { opening: '500.00', movement: '0.00', closing: '500.00' },
    });
  });

  it('refuses a period range that runs backwards, and is a read-only tool found by the word saldobalance', async () => {
    const { gw, queries } = fake({});
    expect((await gw.callTool('get_trial_balance', { year: 2026, fromPeriod: 5, toPeriod: 2 })).isError).toBe(true);
    expect((await gw.callTool('get_trial_balance', { year: 2026, fromPeriod: 0 })).isError).toBe(true);
    expect(queries()).toEqual([]);
    const entry = exactToolCatalog.find(tool => tool.name === 'get_trial_balance')!;
    expect(entry.riskLevel).toBe('read');
    expect(entry.enabledByDefault).toBe(true);
    for (const name of ['get_trial_balance', 'get_balance_sheet', 'get_profit_and_loss']) {
      expect(exactToolCatalog.find(tool => tool.name === name)!.description, name).toMatch(/trial balance \(saldobalance/);
    }
  });
});

describe('aging', () => {
  it('gives the age groups by name, per relation and totals per currency, never adding currencies together', async () => {
    const aging = (id: number, currency: string, amounts: number[]) => ({
      AccountId: g(id),
      AccountCode: `   ${id}`,
      AccountName: `Relatie ${id}`,
      CurrencyCode: currency,
      TotalAmount: amounts.reduce((a, b) => a + b, 0),
      AgeGroup1Description: '0-30',
      AgeGroup1Amount: amounts[0],
      AgeGroup2Description: '31-60',
      AgeGroup2Amount: amounts[1],
      AgeGroup3Description: '61-90',
      AgeGroup3Amount: amounts[2],
      AgeGroup4Description: '> 90',
      AgeGroup4Amount: amounts[3],
    });
    const { gw } = fake({
      [`GET ${API}/read/financial/AgingReceivablesList`]: list([aging(21, 'EUR', [100.1, 0, 50, 0]), aging(22, 'EUR', [0.2, 10, 0, 5]), aging(23, 'USD', [7, 0, 0, 0])]),
    });
    const result = await gw.callTool('get_aged_receivables', {});
    expect(result.isError, texts(result).join(' ')).toBeUndefined();
    expect(result.structuredContent).toEqual({
      report: 'aged_receivables',
      ageGroups: ['0-30', '31-60', '61-90', '> 90'],
      accounts: [
        { accountId: g(21), code: '21', name: 'Relatie 21', currency: 'EUR', total: '150.10', ageGroups: ['100.10', '0.00', '50.00', '0.00'] },
        { accountId: g(22), code: '22', name: 'Relatie 22', currency: 'EUR', total: '15.20', ageGroups: ['0.20', '10.00', '0.00', '5.00'] },
        { accountId: g(23), code: '23', name: 'Relatie 23', currency: 'USD', total: '7.00', ageGroups: ['7.00', '0.00', '0.00', '0.00'] },
      ],
      totals: [
        { currency: 'EUR', total: '165.30', ageGroups: ['100.30', '10.00', '50.00', '5.00'] },
        { currency: 'USD', total: '7.00', ageGroups: ['7.00', '0.00', '0.00', '0.00'] },
      ],
      complete: true,
    });
  });

  it('filters aged payables on one supplier and gives an empty report in the same form', async () => {
    const { gw, queries } = fake({ [`GET ${API}/read/financial/AgingPayablesList`]: list([]) });
    const result = await gw.callTool('get_aged_payables', { accountId: g(23) });
    expect(queries()[0]!.query.$filter).toBe(`AccountId eq guid'${g(23)}'`);
    expect(result.structuredContent).toEqual({ report: 'aged_payables', ageGroups: [null, null, null, null], accounts: [], totals: [], complete: true });
  });
});
