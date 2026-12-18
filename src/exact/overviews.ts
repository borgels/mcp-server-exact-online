import { z } from 'zod/v4';
import type { UpstreamClient } from './client.js';
import { agingReport, reportingBalanceReport } from './reports.js';
import { dateTo, eqGuid, eqNumber, getOne, listPage, ownDivision, type CollectionName, type Condition, type Json } from './resources.js';
import { isGuid, isIsoDate } from './values.js';

/**
 * Overviews in a fixed form (MCP outputSchema): one call answers an everyday
 * question that would otherwise take several lists and the AI's own sums.
 * The conventions of every fixed form in this server:
 *
 * - Amounts as decimal strings with exactly two decimals ("12400.50"), next
 *   to a currency code; added up in cents, never as floats. Amounts in
 *   different currencies are never added together.
 * - Dates as ISO dates (YYYY-MM-DD). A value Exact did not give is null,
 *   never left out. Ids are Exact's GUIDs in lower case.
 * - `complete` is false when there were more rows than one answer reads; the
 *   totals then cover only what was read.
 */

const DECIMAL = /^-?\d+\.\d{2}$/;
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
const CURRENCY = /^[A-Z]{3}$/;

export const decimal = () => z.string().regex(DECIMAL);
export const isoDateString = () => z.string().regex(ISO_DATE);
export const currencyCode = () => z.string().regex(CURRENCY);

/** Cents from an amount Exact gives as a number; 0 for anything else. */
export const toCents = (value: unknown): number => (typeof value === 'number' && Number.isFinite(value) ? Math.round(value * 100) : 0);
/** Cents as a decimal string with two decimals, written from the integer, never through a float. */
export function centsToDecimal(cents: number): string {
  const sign = cents < 0 ? '-' : '';
  const abs = Math.abs(Math.trunc(cents));
  return `${sign}${Math.floor(abs / 100)}.${String(abs % 100).padStart(2, '0')}`;
}
/** An amount from Exact as a decimal string, or null when it is not a number. */
export const amountOf = (value: unknown): string | null => (typeof value === 'number' && Number.isFinite(value) ? centsToDecimal(Math.round(value * 100)) : null);
export const textOf = (value: unknown): string | null => (typeof value === 'string' && value.trim() !== '' ? value : null);
export const currencyOf = (value: unknown): string | null => (typeof value === 'string' && CURRENCY.test(value) ? value : null);
export const dateOf = (value: unknown): string | null => (typeof value === 'string' && isIsoDate(value.slice(0, 10)) ? value.slice(0, 10) : null);
export const idOf = (value: unknown): string | null => (isGuid(value) ? value.toLowerCase() : null);
export const intOf = (value: unknown): number | null => (typeof value === 'number' && Number.isSafeInteger(value) ? value : null);
const numberOf = (value: unknown): number | null => (typeof value === 'number' && Number.isFinite(value) ? value : null);

/** Today as YYYY-MM-DD (UTC). */
export const today = (): string => new Date().toISOString().slice(0, 10);

/** At most this many pages (60 rows each) are read for one overview list. */
const MAX_PAGES = 10;

async function rowsOf(client: UpstreamClient, name: CollectionName, conditions: readonly Condition[], maxPages = MAX_PAGES): Promise<{ rows: Json[]; complete: boolean }> {
  const rows: Json[] = [];
  let pageToken: string | undefined;
  for (let page = 0; page < maxPages; page += 1) {
    const answer = await listPage(client, name, conditions, { pageToken });
    rows.push(...answer.rows);
    if (!answer.nextPageToken) return { rows, complete: true };
    pageToken = answer.nextPageToken;
  }
  return { rows, complete: false };
}

/** An open item that is not paid yet: open (20) or selected for collection or payment (30). */
const UNPAID = '(Status eq 20 or Status eq 30)';

// ---------------------------------------------------------------------------
// Customer overview

const documentShape = z.strictObject({
  id: z.string().nullable(),
  number: z.number().int().nullable(),
  date: isoDateString().nullable(),
  dueDate: isoDateString().nullable(),
  status: z.number().int().nullable(),
  currency: currencyCode().nullable(),
  amount: decimal().nullable(),
});

const openItemsShape = z.strictObject({
  currency: currencyCode().nullable(),
  count: z.number().int(),
  open: decimal(),
  overdue: decimal(),
  oldestDueDate: isoDateString().nullable(),
});

export const customerOverviewShape = {
  accountId: z.string(),
  code: z.string().nullable(),
  name: z.string().nullable(),
  status: z.string().nullable().describe('C customer, P prospect, S suspect, A none.'),
  isSupplier: z.boolean().nullable(),
  blocked: z.boolean().nullable(),
  email: z.string().nullable(),
  paymentCondition: z.string().nullable(),
  asOf: isoDateString().describe('The date overdue is counted from.'),
  receivables: z.array(openItemsShape).describe('What the customer owes, per currency: open (also items selected for collection), of which overdue.'),
  recentInvoices: z.array(documentShape).describe('The latest sales invoices made in the invoicing module, newest first (entries booked directly in a sales journal are not among them).'),
  openQuotations: z.array(documentShape).describe('Quotations that are a draft, open or sent and not decided.'),
  openSalesOrders: z.array(documentShape).describe('Sales orders that are open or partly delivered.'),
  complete: z.boolean(),
};

const doc = (row: Json, id: string, number: string, date: string): z.infer<typeof documentShape> => ({
  id: idOf(row[id]),
  number: intOf(row[number]),
  date: dateOf(row[date]),
  dueDate: dateOf(row.DueDate),
  status: intOf(row.Status),
  currency: currencyOf(row.Currency),
  amount: amountOf(row.AmountFC),
});

/**
 * Open items per currency, with the overdue part (due before asOf) and the oldest due date. Amounts keep the sign
 * Exact gives them, so a credit note or an unmatched payment on the account lowers what is open instead of adding to it.
 */
export function openItemsByCurrency(rows: readonly Json[], asOf: string): Array<z.infer<typeof openItemsShape>> {
  const byCurrency = new Map<string, { count: number; open: number; overdue: number; oldest: string | null }>();
  for (const row of rows) {
    const currency = currencyOf(row.Currency) ?? '';
    const entry = byCurrency.get(currency) ?? { count: 0, open: 0, overdue: 0, oldest: null };
    const cents = toCents(row.AmountFC);
    const due = dateOf(row.DueDate);
    entry.count += 1;
    entry.open += cents;
    if (due !== null && due < asOf) entry.overdue += cents;
    if (cents > 0 && due !== null && (entry.oldest === null || due < entry.oldest)) entry.oldest = due;
    byCurrency.set(currency, entry);
  }
  return [...byCurrency.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([currency, entry]) => ({
      currency: currency || null,
      count: entry.count,
      open: centsToDecimal(entry.open),
      overdue: centsToDecimal(entry.overdue),
      oldestDueDate: entry.oldest,
    }));
}

export async function customerOverview(client: UpstreamClient, input: { accountId: string; asOf?: string; recent?: number }): Promise<Json> {
  const asOf = input.asOf ?? today();
  const account = await getOne(client, 'accounts', input.accountId, 'accountId');
  const receivables = await rowsOf(client, 'receivables', [eqGuid('Account', input.accountId), UNPAID]);
  const invoices = await listPage(client, 'salesInvoices', [eqGuid('OrderedBy', input.accountId)], { pageSize: input.recent ?? 5 }, { $orderby: 'InvoiceDate desc' });
  const quotations = await rowsOf(client, 'quotations', [eqGuid('OrderAccount', input.accountId), '(Status eq 20 or Status eq 25 or Status eq 40)'], 2);
  const orders = await rowsOf(client, 'salesOrders', [eqGuid('OrderedBy', input.accountId), '(Status eq 12 or Status eq 20)'], 2);
  return {
    accountId: input.accountId.toLowerCase(),
    code: textOf(account.Code)?.trim() ?? null,
    name: textOf(account.Name),
    status: textOf(account.Status),
    isSupplier: typeof account.IsSupplier === 'boolean' ? account.IsSupplier : null,
    blocked: typeof account.Blocked === 'boolean' ? account.Blocked : null,
    email: textOf(account.Email),
    paymentCondition: textOf(account.PaymentConditionSales),
    asOf,
    receivables: openItemsByCurrency(receivables.rows, asOf),
    recentInvoices: invoices.rows.map(row => doc(row, 'InvoiceID', 'InvoiceNumber', 'InvoiceDate')),
    openQuotations: quotations.rows.map(row => doc(row, 'QuotationID', 'QuotationNumber', 'QuotationDate')),
    openSalesOrders: orders.rows.map(row => doc(row, 'OrderID', 'OrderNumber', 'OrderDate')),
    complete: receivables.complete && quotations.complete && orders.complete,
  };
}

// ---------------------------------------------------------------------------
// Project overview

const hoursShape = z.strictObject({
  draft: z.string().regex(/^-?\d+\.\d{2}$/),
  rejected: z.string().regex(/^-?\d+\.\d{2}$/),
  submitted: z.string().regex(/^-?\d+\.\d{2}$/),
  approved: z.string().regex(/^-?\d+\.\d{2}$/),
  total: z.string().regex(/^-?\d+\.\d{2}$/),
});

export const projectOverviewShape = {
  projectId: z.string(),
  code: z.string().nullable(),
  description: z.string().nullable(),
  type: z.number().int().nullable().describe('1 campaign, 2 fixed price, 3 time and material, 4 non billable, 5 prepaid.'),
  customerId: z.string().nullable(),
  customerName: z.string().nullable(),
  manager: z.string().nullable(),
  startDate: isoDateString().nullable(),
  endDate: isoDateString().nullable(),
  currency: currencyCode().nullable().describe('The administration’s currency, in which the budget and the amounts are.'),
  budget: z.strictObject({
    amount: decimal().nullable(),
    costs: decimal().nullable(),
    revenue: decimal().nullable(),
    hours: z.string().regex(/^-?\d+\.\d{2}$/).nullable(),
  }),
  hours: hoursShape.describe('Hours written, by status: draft, rejected, submitted, approved (final); total is all but the rejected.'),
  hoursLeft: z.string().regex(/^-?\d+\.\d{2}$/).nullable().describe('Budgeted hours minus the hours written that are not rejected; null without a budget.'),
  timeAmount: decimal().describe('The amount of the hours written, as Exact values them.'),
  byEmployee: z.array(z.strictObject({ employeeId: z.string().nullable(), hours: z.string().regex(/^-?\d+\.\d{2}$/) })),
  complete: z.boolean(),
};

const hundredths = (value: unknown): number => (typeof value === 'number' && Number.isFinite(value) ? Math.round(value * 100) : 0);

export async function projectOverview(client: UpstreamClient, input: { projectId: string; to?: string }): Promise<Json> {
  const project = await getOne(client, 'projects', input.projectId, 'projectId');
  const time = await rowsOf(client, 'timeTransactions', [eqGuid('Project', input.projectId), dateTo('Date', input.to)], 20);
  const sums = { draft: 0, rejected: 0, submitted: 0, approved: 0, total: 0, amount: 0 };
  const perEmployee = new Map<string, number>();
  for (const row of time.rows) {
    const h = hundredths(row.Quantity);
    // Exact's HourStatus: 1 draft, 2 rejected, 10 submitted, 20 final. Rejected hours do not count against the budget.
    const status = intOf(row.HourStatus);
    if (status === 2) {
      sums.rejected += h;
      continue;
    }
    if (status === 20) sums.approved += h;
    else if (status === 10) sums.submitted += h;
    else sums.draft += h;
    sums.total += h;
    sums.amount += toCents(row.AmountFC);
    const employee = idOf(row.Employee) ?? '';
    perEmployee.set(employee, (perEmployee.get(employee) ?? 0) + h);
  }
  const budgetHours = numberOf(project.SalesTimeQuantity);
  const division = await ownDivision(client).catch(() => undefined);
  return {
    projectId: input.projectId.toLowerCase(),
    code: textOf(project.Code),
    description: textOf(project.Description),
    type: intOf(project.Type),
    customerId: idOf(project.Account),
    customerName: textOf(project.AccountName),
    manager: textOf(project.ManagerFullname),
    startDate: dateOf(project.StartDate),
    endDate: dateOf(project.EndDate),
    currency: currencyOf(division?.Currency),
    budget: {
      amount: amountOf(project.BudgetedAmount),
      costs: amountOf(project.BudgetedCosts),
      revenue: amountOf(project.BudgetedRevenue),
      hours: budgetHours === null ? null : centsToDecimal(Math.round(budgetHours * 100)),
    },
    hours: {
      draft: centsToDecimal(sums.draft),
      rejected: centsToDecimal(sums.rejected),
      submitted: centsToDecimal(sums.submitted),
      approved: centsToDecimal(sums.approved),
      total: centsToDecimal(sums.total),
    },
    hoursLeft: budgetHours === null ? null : centsToDecimal(Math.round(budgetHours * 100) - sums.total),
    timeAmount: centsToDecimal(sums.amount),
    byEmployee: [...perEmployee.entries()]
      .sort(([, a], [, b]) => b - a)
      .map(([employeeId, h]) => ({ employeeId: employeeId || null, hours: centsToDecimal(h) })),
    complete: time.complete,
  };
}

// ---------------------------------------------------------------------------
// Financial overview

const agingTotalShape = z.strictObject({ currency: currencyCode().nullable(), total: decimal(), ageGroups: z.array(decimal()).length(4) });

interface Period {
  readonly period: number;
  readonly start: string;
  readonly end: string;
}

/** The periods of a financial year with their dates, from FinancialPeriods; empty when Exact gives none. */
async function periodsOf(client: UpstreamClient, year: number): Promise<Period[]> {
  const { rows } = await listPage(client, 'financialPeriods', [eqNumber('FinYear', year)]);
  return rows
    .filter(row => row.FinYear === year && typeof row.FinPeriod === 'number' && isIsoDate(row.StartDate) && isIsoDate(row.EndDate))
    .map(row => ({ period: row.FinPeriod as number, start: row.StartDate as string, end: row.EndDate as string }))
    .sort((a, b) => a.period - b.period);
}

/** The period of the year a date falls in, or undefined. */
export function periodOn(periods: readonly Period[], date: string): number | undefined {
  return periods.find(entry => entry.start <= date && date <= entry.end)?.period;
}

/** A date one calendar year earlier (29 February becomes 28 February). */
export function yearBefore(date: string): string {
  const [y, m, d] = date.split('-').map(Number) as [number, number, number];
  const day = m === 2 && d === 29 ? 28 : d;
  return `${String(y - 1).padStart(4, '0')}-${String(m).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

/**
 * The periods of the previous financial year that cover the same calendar dates one year earlier: the first period
 * whose end is on or after the shifted start, to the last whose start is on or before the shifted end. A financial
 * year need not be a calendar year, and two years need not have the same periods (a first year of 18 months, 13
 * periods of four weeks), so the comparison goes by dates, never by period numbers.
 */
export function matchingPeriods(previous: readonly Period[], start: string, end: string): { from: number; to: number } | undefined {
  const shiftedStart = yearBefore(start);
  const shiftedEnd = yearBefore(end);
  const inside = previous.filter(entry => entry.period >= 1 && entry.end >= shiftedStart && entry.start <= shiftedEnd);
  if (inside.length === 0) return undefined;
  const first = inside[0]!;
  const last = inside[inside.length - 1]!;
  // The periods found must cover the shifted dates, and not reach more than a week beyond them: otherwise the
  // previous year has no periods for the same dates (it is shorter, or its periods are cut otherwise), and no
  // comparison is given rather than a wrong one.
  // No gap between the periods found: each starts the day after the one before ends.
  const contiguous = inside.every((entry, index) => index === 0 || daysBetweenDates(inside[index - 1]!.end, entry.start) <= 1);
  const covers = contiguous && first.start <= shiftedStart && last.end >= shiftedEnd;
  const close = daysBetweenDates(first.start, shiftedStart) <= 7 && daysBetweenDates(shiftedEnd, last.end) <= 7;
  return covers && close ? { from: first.period, to: last.period } : undefined;
}

const comparisonShape = z.strictObject({
  financialYear: z.number().int(),
  fromPeriod: z.number().int(),
  toPeriod: z.number().int(),
  startDate: isoDateString().nullable(),
  endDate: isoDateString().nullable(),
  profit: decimal(),
});

export const financialOverviewShape = {
  financialYear: z.number().int(),
  fromPeriod: z.number().int().nullable(),
  toPeriod: z.number().int().nullable(),
  startDate: isoDateString().nullable(),
  endDate: isoDateString().nullable(),
  currency: currencyCode().nullable(),
  profit: decimal().describe('Credit minus debit on the profit and loss accounts for the periods: positive a profit, negative a loss.'),
  previousYear: comparisonShape
    .nullable()
    .describe('The same calendar dates one year earlier, as periods of the previous financial year; null when not asked for, or when the previous year has no periods that cover the same dates (a shorter year, or periods cut otherwise).'),
  receivablesAndPayablesAsOf: isoDateString().describe('Aged receivables and payables are as of this date (today), not as of the end of the periods.'),
  receivables: z.strictObject({ ageGroups: z.array(z.string().nullable()).length(4), totals: z.array(agingTotalShape) }),
  payables: z.strictObject({ ageGroups: z.array(z.string().nullable()).length(4), totals: z.array(agingTotalShape) }),
  complete: z.boolean(),
};

export async function financialOverview(
  client: UpstreamClient,
  input: { year: number; fromPeriod?: number; toPeriod?: number; compareWithPreviousYear?: boolean },
): Promise<Json> {
  const periods = await periodsOf(client, input.year).catch(() => [] as Period[]);
  // Without toPeriod, a year that is running is counted up to and including the period of today, so it is compared
  // with the same part of last year, not with all of it.
  const toPeriod = input.toPeriod ?? periodOn(periods, today());
  const now = await reportingBalanceReport(client, 'W', { year: input.year, fromPeriod: input.fromPeriod, toPeriod });
  let previousYear: Json | null = null;
  let previousComplete = true;
  if (input.compareWithPreviousYear !== false && typeof now.startDate === 'string' && typeof now.endDate === 'string') {
    const before = await periodsOf(client, input.year - 1).catch(() => [] as Period[]);
    const match = matchingPeriods(before, now.startDate, now.endDate);
    if (match) {
      const report = await reportingBalanceReport(client, 'W', { year: input.year - 1, fromPeriod: match.from, toPeriod: match.to });
      previousComplete = report.complete === true;
      previousYear = {
        financialYear: input.year - 1,
        fromPeriod: match.from,
        toPeriod: match.to,
        startDate: (report.startDate as string | null) ?? null,
        endDate: (report.endDate as string | null) ?? null,
        profit: ((report.totals as Json).profit as string | undefined) ?? '0.00',
      };
    }
  }
  const receivables = await agingReport(client, 'receivables', {});
  const payables = await agingReport(client, 'payables', {});
  return {
    financialYear: input.year,
    fromPeriod: input.fromPeriod ?? null,
    toPeriod: toPeriod ?? null,
    startDate: (now.startDate as string | null) ?? null,
    endDate: (now.endDate as string | null) ?? null,
    currency: (now.currency as string | null) ?? null,
    profit: ((now.totals as Json).profit as string | undefined) ?? '0.00',
    previousYear,
    receivablesAndPayablesAsOf: today(),
    receivables: { ageGroups: receivables.ageGroups, totals: receivables.totals },
    payables: { ageGroups: payables.ageGroups, totals: payables.totals },
    complete: now.complete === true && previousComplete && receivables.complete === true && payables.complete === true,
  };
}

// ---------------------------------------------------------------------------
// Debtor follow-up

const debtorShape = z.strictObject({
  accountId: z.string().nullable(),
  code: z.string().nullable(),
  name: z.string().nullable(),
  currency: currencyCode().nullable(),
  open: decimal(),
  overdue: decimal(),
  overdueInvoices: z.number().int(),
  oldestDueDate: isoDateString().nullable(),
  daysOverdue: z.number().int().nullable().describe('Days since the oldest overdue item fell due.'),
});

export const debtorFollowUpShape = {
  asOf: isoDateString(),
  minDaysOverdue: z.number().int(),
  customers: z.array(debtorShape).describe('Customers with something overdue, the largest overdue amount first; one row per customer and currency.'),
  totals: z.array(z.strictObject({ currency: currencyCode().nullable(), overdue: decimal(), customers: z.number().int() })),
  complete: z.boolean(),
};

/**
 * Who to chase: every customer with an unpaid item (open or selected for collection) more than `minDaysOverdue` days
 * past its due date, with what is open and overdue per currency, the number of overdue invoices and the oldest. Read
 * from Receivables in one pass (at most 20 pages); amounts keep Exact's sign, so a credit note lowers the amount.
 */
export async function debtorFollowUp(client: UpstreamClient, input: { asOf?: string; minDaysOverdue?: number }): Promise<Json> {
  const asOf = input.asOf ?? today();
  const minDays = input.minDaysOverdue ?? 0;
  const { rows, complete } = await rowsOf(client, 'receivables', [UNPAID], 20);
  const byCustomer = new Map<string, { accountId: string | null; code: string | null; name: string | null; currency: string | null; open: number; overdue: number; invoices: number; oldest: string | null }>();
  for (const row of rows) {
    const accountId = idOf(row.Account);
    const currency = currencyOf(row.Currency);
    const keyOf = `${accountId ?? ''}|${currency ?? ''}`;
    const entry = byCustomer.get(keyOf) ?? { accountId, code: textOf(row.AccountCode)?.trim() ?? null, name: textOf(row.AccountName), currency, open: 0, overdue: 0, invoices: 0, oldest: null };
    const cents = toCents(row.AmountFC);
    const due = dateOf(row.DueDate);
    entry.open += cents;
    if (due !== null && daysBetweenDates(due, asOf) > minDays) {
      entry.overdue += cents;
      if (cents > 0) {
        entry.invoices += 1;
        if (entry.oldest === null || due < entry.oldest) entry.oldest = due;
      }
    }
    byCustomer.set(keyOf, entry);
  }
  const customers = [...byCustomer.values()]
    .filter(entry => entry.overdue > 0)
    .sort((a, b) => b.overdue - a.overdue)
    .map(entry => ({
      accountId: entry.accountId,
      code: entry.code,
      name: entry.name,
      currency: entry.currency,
      open: centsToDecimal(entry.open),
      overdue: centsToDecimal(entry.overdue),
      overdueInvoices: entry.invoices,
      oldestDueDate: entry.oldest,
      daysOverdue: entry.oldest === null ? null : daysBetweenDates(entry.oldest, asOf),
    }));
  const totals = new Map<string, { overdue: number; customers: number }>();
  for (const entry of byCustomer.values()) {
    if (entry.overdue <= 0) continue;
    const sum = totals.get(entry.currency ?? '') ?? { overdue: 0, customers: 0 };
    sum.overdue += entry.overdue;
    sum.customers += 1;
    totals.set(entry.currency ?? '', sum);
  }
  return {
    asOf,
    minDaysOverdue: minDays,
    customers,
    totals: [...totals.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([currency, sum]) => ({ currency: currency || null, overdue: centsToDecimal(sum.overdue), customers: sum.customers })),
    complete,
  };
}

const daysBetweenDates = (from: string, to: string): number => Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000);

// ---------------------------------------------------------------------------
// Cash position

/** General ledger account types that hold money: 10 cash, 12 bank, 14 credit card, 16 payment service provider. */
export const MONEY_ACCOUNT_TYPES = { 10: 'cash', 12: 'bank', 14: 'credit_card', 16: 'payment_service' } as const;

export const cashPositionShape = {
  financialYear: z.number().int(),
  toPeriod: z.number().int().nullable(),
  endDate: isoDateString().nullable().describe('The balances are at the end of this date (the end of toPeriod).'),
  currency: currencyCode().nullable().describe('The administration’s currency: the balances are in it.'),
  accounts: z.array(
    z.strictObject({
      glAccountId: z.string().nullable(),
      code: z.string().nullable(),
      description: z.string().nullable(),
      kind: z.enum(['cash', 'bank', 'credit_card', 'payment_service']),
      balance: decimal(),
    }),
  ),
  total: decimal(),
  complete: z.boolean(),
};

/**
 * How much money the company has: the balance of every bank, cash, credit card and payment service account in the
 * books at the end of a period (ReportingBalance, balance sheet, from the opening balances in period 0), in the
 * administration's currency. What is booked, not what the bank says today: statements not yet booked are not in it.
 */
export async function cashPosition(client: UpstreamClient, input: { year: number; toPeriod?: number }): Promise<Json> {
  const periods = await periodsOf(client, input.year).catch(() => [] as Period[]);
  const toPeriod = input.toPeriod ?? periodOn(periods, today());
  const { rows: accounts, complete: accountsComplete } = await rowsOf(client, 'glAccounts', ['(Type eq 10 or Type eq 12 or Type eq 14 or Type eq 16)'], 5);
  const kinds = new Map<string, (typeof MONEY_ACCOUNT_TYPES)[keyof typeof MONEY_ACCOUNT_TYPES]>();
  for (const row of accounts) {
    const id = idOf(row.ID);
    const type = intOf(row.Type);
    if (id && type !== null && Object.hasOwn(MONEY_ACCOUNT_TYPES, type)) kinds.set(id, MONEY_ACCOUNT_TYPES[type as keyof typeof MONEY_ACCOUNT_TYPES]);
  }
  const report = await reportingBalanceReport(client, 'B', { year: input.year, fromPeriod: 0, toPeriod });
  const lines = (report.accounts as Array<{ glAccountId: string | null; code: string | null; description: string | null; amount: string }>)
    .filter(entry => entry.glAccountId !== null && kinds.has(entry.glAccountId))
    .map(entry => ({ glAccountId: entry.glAccountId, code: entry.code, description: entry.description, kind: kinds.get(entry.glAccountId as string)!, balance: entry.amount }));
  const totalCents = lines.reduce((sum, entry) => sum + Math.round(Number(entry.balance) * 100), 0);
  return {
    financialYear: input.year,
    toPeriod: toPeriod ?? null,
    endDate: (report.endDate as string | null) ?? null,
    currency: (report.currency as string | null) ?? null,
    accounts: lines,
    total: centsToDecimal(totalCents),
    complete: accountsComplete && report.complete === true,
  };
}

// ---------------------------------------------------------------------------
// The fixed forms of the reports (src/exact/reports.ts)

const reportAccountShape = z.strictObject({
  glAccountId: z.string().nullable(),
  code: z.string().nullable(),
  description: z.string().nullable(),
  debit: decimal(),
  credit: decimal(),
  amount: decimal(),
});

const balanceReportShape = (report: 'balance_sheet' | 'profit_and_loss') => ({
  report: z.literal(report),
  financialYear: z.number().int(),
  fromPeriod: z.number().int().nullable(),
  toPeriod: z.number().int().nullable(),
  startDate: isoDateString().nullable(),
  endDate: isoDateString().nullable(),
  currency: currencyCode().nullable(),
  accounts: z.array(reportAccountShape),
  totals:
    report === 'profit_and_loss'
      ? z.strictObject({ debit: decimal(), credit: decimal(), amount: decimal(), profit: decimal() })
      : z.strictObject({ debit: decimal(), credit: decimal(), amount: decimal() }),
  complete: z.boolean(),
  note: z.string().optional(),
});

export const balanceSheetShape = balanceReportShape('balance_sheet');
export const profitAndLossShape = balanceReportShape('profit_and_loss');

export const trialBalanceShape = {
  report: z.literal('trial_balance'),
  financialYear: z.number().int(),
  fromPeriod: z.number().int().nullable(),
  toPeriod: z.number().int().nullable(),
  startDate: isoDateString().nullable(),
  endDate: isoDateString().nullable(),
  currency: currencyCode().nullable(),
  accounts: z.array(
    z.strictObject({
      glAccountId: z.string().nullable(),
      code: z.string().nullable(),
      description: z.string().nullable(),
      balanceType: z.enum(['balance_sheet', 'profit_and_loss']),
      opening: decimal(),
      debit: decimal(),
      credit: decimal(),
      movement: decimal(),
      closing: decimal(),
    }),
  ),
  totals: z.strictObject({ opening: decimal(), debit: decimal(), credit: decimal(), movement: decimal(), closing: decimal() }),
  complete: z.boolean(),
  note: z.string().optional(),
};

const agingShape = (report: 'aged_receivables' | 'aged_payables') => ({
  report: z.literal(report),
  ageGroups: z.array(z.string().nullable()).length(4),
  accounts: z.array(
    z.strictObject({
      accountId: z.string().nullable(),
      code: z.string().nullable(),
      name: z.string().nullable(),
      currency: currencyCode().nullable(),
      total: decimal(),
      ageGroups: z.array(decimal()).length(4),
    }),
  ),
  totals: z.array(agingTotalShape),
  complete: z.boolean(),
  note: z.string().optional(),
});

export const agedReceivablesShape = agingShape('aged_receivables');
export const agedPayablesShape = agingShape('aged_payables');
