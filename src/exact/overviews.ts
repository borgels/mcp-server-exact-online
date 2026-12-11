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
  receivables: z.array(openItemsShape).describe('What the customer owes, per currency: open, of which overdue.'),
  recentInvoices: z.array(documentShape).describe('The latest sales invoices, newest first.'),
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

/** Open items per currency, with the overdue part (due before asOf) and the oldest due date. */
export function openItemsByCurrency(rows: readonly Json[], asOf: string): Array<z.infer<typeof openItemsShape>> {
  const byCurrency = new Map<string, { count: number; open: number; overdue: number; oldest: string | null }>();
  for (const row of rows) {
    const currency = currencyOf(row.Currency) ?? '';
    const entry = byCurrency.get(currency) ?? { count: 0, open: 0, overdue: 0, oldest: null };
    const cents = Math.abs(toCents(row.AmountFC));
    const due = dateOf(row.DueDate);
    entry.count += 1;
    entry.open += cents;
    if (due !== null && due < asOf) entry.overdue += cents;
    if (due !== null && (entry.oldest === null || due < entry.oldest)) entry.oldest = due;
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
  const receivables = await rowsOf(client, 'receivables', [eqGuid('Account', input.accountId), eqNumber('Status', 20)]);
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
  hours: hoursShape.describe('Hours written, by status: draft and rejected, submitted, approved (final).'),
  hoursLeft: z.string().regex(/^-?\d+\.\d{2}$/).nullable().describe('Budgeted hours minus all hours written; null without a budget.'),
  timeAmount: decimal().describe('The amount of the hours written, as Exact values them.'),
  byEmployee: z.array(z.strictObject({ employeeId: z.string().nullable(), hours: z.string().regex(/^-?\d+\.\d{2}$/) })),
  complete: z.boolean(),
};

const hundredths = (value: unknown): number => (typeof value === 'number' && Number.isFinite(value) ? Math.round(value * 100) : 0);

export async function projectOverview(client: UpstreamClient, input: { projectId: string; to?: string }): Promise<Json> {
  const project = await getOne(client, 'projects', input.projectId, 'projectId');
  const time = await rowsOf(client, 'timeTransactions', [eqGuid('Project', input.projectId), dateTo('Date', input.to)], 20);
  const sums = { draft: 0, submitted: 0, approved: 0, total: 0, amount: 0 };
  const perEmployee = new Map<string, number>();
  for (const row of time.rows) {
    const h = hundredths(row.Quantity);
    const status = intOf(row.HourStatus);
    if (status === 20) sums.approved += h;
    else if (status === 10 || status === 11 || status === 14 || status === 16 || status === 19) sums.submitted += h;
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

export const financialOverviewShape = {
  financialYear: z.number().int(),
  fromPeriod: z.number().int().nullable(),
  toPeriod: z.number().int().nullable(),
  startDate: isoDateString().nullable(),
  endDate: isoDateString().nullable(),
  currency: currencyCode().nullable(),
  result: z.strictObject({
    profit: decimal().describe('Credit minus debit on the profit and loss accounts: positive a profit, negative a loss.'),
    previousYearProfit: decimal().nullable().describe('The same periods of the previous financial year; null when not asked for.'),
  }),
  receivables: z.strictObject({ ageGroups: z.array(z.string().nullable()).length(4), totals: z.array(agingTotalShape) }),
  payables: z.strictObject({ ageGroups: z.array(z.string().nullable()).length(4), totals: z.array(agingTotalShape) }),
  complete: z.boolean(),
};

export async function financialOverview(
  client: UpstreamClient,
  input: { year: number; fromPeriod?: number; toPeriod?: number; compareWithPreviousYear?: boolean },
): Promise<Json> {
  const periods = { fromPeriod: input.fromPeriod, toPeriod: input.toPeriod };
  const now = await reportingBalanceReport(client, 'W', { year: input.year, ...periods });
  const previous = input.compareWithPreviousYear === false ? undefined : await reportingBalanceReport(client, 'W', { year: input.year - 1, ...periods });
  const receivables = await agingReport(client, 'receivables', {});
  const payables = await agingReport(client, 'payables', {});
  const profitOf = (report: Json | undefined) => ((report?.totals as Json | undefined)?.profit as string | undefined) ?? null;
  return {
    financialYear: input.year,
    fromPeriod: input.fromPeriod ?? null,
    toPeriod: input.toPeriod ?? null,
    startDate: (now.startDate as string | null) ?? null,
    endDate: (now.endDate as string | null) ?? null,
    currency: (now.currency as string | null) ?? null,
    result: { profit: profitOf(now) ?? '0.00', previousYearProfit: profitOf(previous) },
    receivables: { ageGroups: receivables.ageGroups, totals: receivables.totals },
    payables: { ageGroups: payables.ageGroups, totals: payables.totals },
    complete: now.complete === true && (previous?.complete ?? true) === true && receivables.complete === true && payables.complete === true,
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
