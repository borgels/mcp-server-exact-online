/**
 * Value rules shared by tool schemas, handlers and the change resolution.
 *
 * Exact Online names records by a GUID (`Edm.Guid` in its REST API,
 * https://start.exactonline.nl/docs/HlpRestAPIResources.aspx), and a
 * division (an administration) by a number. Dates are written `YYYY-MM-DD`
 * in requests; in answers Exact writes `/Date(1518685950940)/`.
 */

/** A GUID: 8-4-4-4-12 hexadecimal digits. */
export const GUID_PATTERN = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

export function isGuid(value: unknown): value is string {
  return typeof value === 'string' && GUID_PATTERN.test(value);
}

/** The division (administration) an instance serves: a whole number, as Exact's Me and Divisions give it. */
export function isDivision(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1 && value <= 999_999_999;
}

/** A division given as text or number, as a number when it is one; otherwise undefined. */
export function parseDivision(value: unknown): number | undefined {
  if (typeof value === 'number') return isDivision(value) ? value : undefined;
  if (typeof value !== 'string' || !/^\d{1,9}$/.test(value.trim())) return undefined;
  const number = Number(value.trim());
  return isDivision(number) ? number : undefined;
}

/** A calendar date written YYYY-MM-DD that exists. */
export function isIsoDate(value: unknown): value is string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

/** Whole days from `from` to `to` (both YYYY-MM-DD). */
export function daysBetween(from: string, to: string): number {
  return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000);
}

/** A GUID as an OData key or filter value: guid'...'. Only for a validated GUID. */
export function odataGuid(id: string): string {
  if (!isGuid(id)) throw new Error('Not a GUID.');
  return `guid'${id.toLowerCase()}'`;
}

/** A date YYYY-MM-DD as an OData filter value: datetime'2026-01-31'. Only for a validated date. */
export function odataDate(date: string): string {
  if (!isIsoDate(date)) throw new Error('Not a date.');
  return `datetime'${date}'`;
}

/**
 * A text as an OData string literal: in single quotes, a quote doubled. The
 * tool schemas allow no quotes, backslashes or control characters in a
 * search text; this is the last guard.
 */
export function odataString(value: string): string {
  if (/[\u0000-\u001f\\]/.test(value)) throw new Error('Not a plain text.');
  return `'${value.replaceAll("'", "''")}'`;
}

/**
 * Exact's JSON writes dates as `/Date(1518685950940)/` (milliseconds since
 * 1970, optionally with an offset). Such a string becomes an ISO date
 * (`YYYY-MM-DD`) when it is midnight UTC, else an ISO timestamp; any other
 * value is returned as it is.
 */
export function fromODataDate(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  const match = /^\/Date\((-?\d{1,15})([+-]\d{4})?\)\/$/.exec(value);
  if (!match) return value;
  const date = new Date(Number(match[1]));
  if (Number.isNaN(date.getTime())) return value;
  const iso = date.toISOString();
  return iso.endsWith('T00:00:00.000Z') ? iso.slice(0, 10) : iso;
}
