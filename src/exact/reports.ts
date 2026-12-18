import type { UpstreamClient } from './client.js';
import { eqGuid, eqNumber, eqText, listPage, ownDivision, UnexpectedAnswerError, type CollectionName, type Condition, type Json } from './resources.js';
import { isGuid, isIsoDate } from './values.js';

/**
 * Reports in a fixed form. Exact gives the figures as lists of rows (one per
 * account and period in ReportingBalance, one per relation in the aging
 * lists); the tools read every page of the rows asked for and give named
 * fields per account, totals, the currency and the period, never Exact's own
 * rows. Amounts are added up in cents, so totals do not drift, and given as
 * decimal strings with two decimals ("12400.50").
 *
 * A financial year in Exact is not always a calendar year: periods are
 * numbered within the administration's financial year (period 0 holds the
 * opening balances), and the dates of the periods asked for are read from
 * FinancialPeriods and given with the report.
 */

/** At most this many pages (60 rows each) are read for one report; beyond that the answer says it is not complete. */
export const MAX_REPORT_PAGES = 30;

/** Given with a report that has more rows than one answer reads: our own text. */
export const REPORT_INCOMPLETE =
  'The report has more rows than one answer reads; the accounts and totals cover only part of it. Ask for fewer periods.';

const toCents = (value: unknown): number => (typeof value === 'number' && Number.isFinite(value) ? Math.round(value * 100) : 0);
/** Cents as a decimal string with two decimals ("12400.50"), written from the integer, never through a float. */
const fromCents = (cents: number): string => {
  const abs = Math.abs(Math.trunc(cents));
  return `${cents < 0 ? '-' : ''}${Math.floor(abs / 100)}.${String(abs % 100).padStart(2, '0')}`;
};
const textOf = (value: unknown): string | null => (typeof value === 'string' ? value : null);
const currencyOf = (value: unknown): string | null => (typeof value === 'string' && /^[A-Z]{3}$/.test(value) ? value : null);

/** Every row of a collection for the conditions, up to MAX_REPORT_PAGES pages. */
async function allRows(client: UpstreamClient, name: CollectionName, conditions: readonly Condition[]): Promise<{ rows: Json[]; complete: boolean }> {
  const rows: Json[] = [];
  let pageToken: string | undefined;
  for (let page = 0; page < MAX_REPORT_PAGES; page += 1) {
    const answer = await listPage(client, name, conditions, { pageToken });
    rows.push(...answer.rows);
    if (!answer.nextPageToken) return { rows, complete: true };
    pageToken = answer.nextPageToken;
  }
  return { rows, complete: false };
}

/** The first and last date of the periods asked for, from FinancialPeriods; null when Exact does not give them. */
async function periodDates(
  client: UpstreamClient,
  year: number,
  fromPeriod: number | undefined,
  toPeriod: number | undefined,
): Promise<{ startDate: string | null; endDate: string | null }> {
  let rows: Json[];
  try {
    ({ rows } = await listPage(client, 'financialPeriods', [eqNumber('FinYear', year)]));
  } catch {
    // The dates are extra: without them the report still holds, with the year and period numbers.
    return { startDate: null, endDate: null };
  }
  const periods = rows
    .filter(row => row.FinYear === year && typeof row.FinPeriod === 'number')
    .filter(row => (row.FinPeriod as number) >= Math.max(1, fromPeriod ?? 1) && (row.FinPeriod as number) <= (toPeriod ?? 99))
    .sort((a, b) => (a.FinPeriod as number) - (b.FinPeriod as number));
  const first = periods[0]?.StartDate;
  const last = periods[periods.length - 1]?.EndDate;
  return { startDate: isIsoDate(first) ? first : null, endDate: isIsoDate(last) ? last : null };
}

/** The administration's own currency: ReportingBalance gives amounts in it. */
async function divisionCurrency(client: UpstreamClient): Promise<string | null> {
  return currencyOf((await ownDivision(client))?.Currency);
}

interface AccountTotal {
  glAccountId: string | null;
  code: string | null;
  description: string | null;
  /** In cents while adding up. */
  debit: number;
  credit: number;
  amount: number;
}

/**
 * The balance sheet (BalanceType B) or the profit and loss (W) for a
 * financial year and a range of its periods, per general ledger account
 * (the periods added up), with totals. `amount` is debit minus credit, as
 * Exact gives it; for the profit and loss, `profit` is credit minus debit
 * (positive a profit, negative a loss).
 */
export async function reportingBalanceReport(
  client: UpstreamClient,
  balanceType: 'B' | 'W',
  input: { year: number; fromPeriod?: number; toPeriod?: number },
): Promise<Json> {
  if (input.fromPeriod !== undefined && input.toPeriod !== undefined && input.toPeriod < input.fromPeriod) {
    throw new Error('toPeriod is before fromPeriod.');
  }
  const { rows, complete } = await allRows(client, 'reportingBalance', [
    eqText('BalanceType', balanceType),
    eqNumber('ReportingYear', input.year),
    input.fromPeriod === undefined ? undefined : `ReportingPeriod ge ${Math.trunc(input.fromPeriod)}`,
    input.toPeriod === undefined ? undefined : `ReportingPeriod le ${Math.trunc(input.toPeriod)}`,
  ]);
  const byAccount = new Map<string, AccountTotal>();
  for (const row of rows) {
    // Only rows of the year and balance type asked for are counted, whatever else an answer holds.
    if (row.BalanceType !== balanceType || row.ReportingYear !== input.year) continue;
    const glAccountId = isGuid(row.GLAccount) ? row.GLAccount.toLowerCase() : null;
    const code = textOf(row.GLAccountCode);
    const keyOf = glAccountId ?? `code:${code ?? ''}`;
    const entry = byAccount.get(keyOf) ?? { glAccountId, code, description: textOf(row.GLAccountDescription), debit: 0, credit: 0, amount: 0 };
    entry.debit += toCents(row.AmountDebit);
    entry.credit += toCents(row.AmountCredit);
    entry.amount += toCents(row.Amount);
    byAccount.set(keyOf, entry);
  }
  const accounts = [...byAccount.values()]
    .sort((a, b) => (a.code ?? '').localeCompare(b.code ?? '', 'en', { numeric: true }))
    .map(entry => ({ ...entry, debit: fromCents(entry.debit), credit: fromCents(entry.credit), amount: fromCents(entry.amount) }));
  const sum = (key: 'debit' | 'credit' | 'amount') => [...byAccount.values()].reduce((total, entry) => total + entry[key], 0);
  const amount = sum('amount');
  const [currency, dates] = await Promise.all([divisionCurrency(client), periodDates(client, input.year, input.fromPeriod, input.toPeriod)]);
  return {
    report: balanceType === 'B' ? 'balance_sheet' : 'profit_and_loss',
    financialYear: input.year,
    fromPeriod: input.fromPeriod ?? null,
    toPeriod: input.toPeriod ?? null,
    startDate: dates.startDate,
    endDate: dates.endDate,
    currency,
    accounts,
    totals: {
      debit: fromCents(sum('debit')),
      credit: fromCents(sum('credit')),
      amount: fromCents(amount),
      ...(balanceType === 'W' ? { profit: fromCents(-amount) } : {}),
    },
    complete,
    ...(complete ? {} : { note: REPORT_INCOMPLETE }),
  };
}

interface TrialBalanceAccount {
  glAccountId: string | null;
  code: string | null;
  description: string | null;
  balanceType: 'balance_sheet' | 'profit_and_loss';
  /** In cents while adding up. */
  opening: number;
  debit: number;
  credit: number;
  movement: number;
}

/**
 * The trial balance (saldobalance) for a financial year and a range of its periods: every general ledger account
 * with rows in ReportingBalance, balance sheet (B) and profit and loss (W) alike. `opening` is the balance before
 * fromPeriod (the periods before it, period 0 holding the opening balances of the balance sheet), `debit`, `credit`
 * and `movement` cover fromPeriod to toPeriod, and `closing` is opening plus movement. Amounts are debit minus
 * credit, as Exact gives them.
 */
export async function trialBalanceReport(client: UpstreamClient, input: { year: number; fromPeriod?: number; toPeriod?: number }): Promise<Json> {
  if (input.fromPeriod !== undefined && input.toPeriod !== undefined && input.toPeriod < input.fromPeriod) {
    throw new Error('toPeriod is before fromPeriod.');
  }
  const fromPeriod = input.fromPeriod ?? 1;
  const { rows, complete } = await allRows(client, 'reportingBalance', [
    eqNumber('ReportingYear', input.year),
    input.toPeriod === undefined ? undefined : `ReportingPeriod le ${Math.trunc(input.toPeriod)}`,
  ]);
  const byAccount = new Map<string, TrialBalanceAccount>();
  for (const row of rows) {
    // Only rows of the year and periods asked for, with a balance type Exact defines, are counted.
    if (row.ReportingYear !== input.year || (row.BalanceType !== 'B' && row.BalanceType !== 'W')) continue;
    const period = row.ReportingPeriod;
    if (typeof period !== 'number' || (input.toPeriod !== undefined && period > input.toPeriod)) continue;
    const balanceType = row.BalanceType === 'B' ? 'balance_sheet' : 'profit_and_loss';
    const glAccountId = isGuid(row.GLAccount) ? row.GLAccount.toLowerCase() : null;
    const code = textOf(row.GLAccountCode);
    const keyOf = glAccountId ?? `code:${code ?? ''}`;
    const entry = byAccount.get(keyOf) ?? {
      glAccountId,
      code,
      description: textOf(row.GLAccountDescription),
      balanceType,
      opening: 0,
      debit: 0,
      credit: 0,
      movement: 0,
    };
    if (period < fromPeriod) {
      entry.opening += toCents(row.Amount);
    } else {
      entry.debit += toCents(row.AmountDebit);
      entry.credit += toCents(row.AmountCredit);
      entry.movement += toCents(row.Amount);
    }
    byAccount.set(keyOf, entry);
  }
  const entries = [...byAccount.values()].sort((a, b) => (a.code ?? '').localeCompare(b.code ?? '', 'en', { numeric: true }));
  const accounts = entries.map(entry => ({
    ...entry,
    opening: fromCents(entry.opening),
    debit: fromCents(entry.debit),
    credit: fromCents(entry.credit),
    movement: fromCents(entry.movement),
    closing: fromCents(entry.opening + entry.movement),
  }));
  const sum = (key: 'opening' | 'debit' | 'credit' | 'movement') => entries.reduce((total, entry) => total + entry[key], 0);
  const [currency, dates] = await Promise.all([divisionCurrency(client), periodDates(client, input.year, fromPeriod, input.toPeriod)]);
  return {
    report: 'trial_balance',
    financialYear: input.year,
    fromPeriod: input.fromPeriod ?? null,
    toPeriod: input.toPeriod ?? null,
    startDate: dates.startDate,
    endDate: dates.endDate,
    currency,
    accounts,
    totals: {
      opening: fromCents(sum('opening')),
      debit: fromCents(sum('debit')),
      credit: fromCents(sum('credit')),
      movement: fromCents(sum('movement')),
      closing: fromCents(sum('opening') + sum('movement')),
    },
    complete,
    ...(complete ? {} : { note: REPORT_INCOMPLETE }),
  };
}

const AGE_GROUPS = [1, 2, 3, 4] as const;

/**
 * What each relation owes or is owed by age group (AgingReceivablesList or
 * AgingPayablesList), with the names of Exact's four age groups and totals
 * per currency (amounts in different currencies are never added together).
 */
export async function agingReport(
  client: UpstreamClient,
  kind: 'receivables' | 'payables',
  input: { accountId?: string },
): Promise<Json> {
  const { rows, complete } = await allRows(client, kind === 'receivables' ? 'agingReceivables' : 'agingPayables', [eqGuid('AccountId', input.accountId)]);
  if (rows.some(row => row.AccountId !== undefined && row.AccountId !== null && !isGuid(row.AccountId))) throw new UnexpectedAnswerError();
  const labels = AGE_GROUPS.map(group => textOf(rows[0]?.[`AgeGroup${group}Description`]));
  const totals = new Map<string, { total: number; groups: number[] }>();
  const accounts = rows.map(row => {
    const currency = currencyOf(row.CurrencyCode);
    const groups = AGE_GROUPS.map(group => toCents(row[`AgeGroup${group}Amount`]));
    const total = toCents(row.TotalAmount);
    const sum = totals.get(currency ?? '') ?? { total: 0, groups: [0, 0, 0, 0] };
    sum.total += total;
    groups.forEach((cents, index) => (sum.groups[index] = (sum.groups[index] ?? 0) + cents));
    totals.set(currency ?? '', sum);
    return {
      accountId: isGuid(row.AccountId) ? row.AccountId.toLowerCase() : null,
      code: textOf(row.AccountCode)?.trim() ?? null,
      name: textOf(row.AccountName),
      currency,
      total: fromCents(total),
      ageGroups: groups.map(fromCents),
    };
  });
  return {
    report: kind === 'receivables' ? 'aged_receivables' : 'aged_payables',
    ageGroups: labels,
    accounts,
    totals: [...totals.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([currency, sum]) => ({ currency: currency || null, total: fromCents(sum.total), ageGroups: sum.groups.map(fromCents) })),
    complete,
    ...(complete ? {} : { note: REPORT_INCOMPLETE }),
  };
}
