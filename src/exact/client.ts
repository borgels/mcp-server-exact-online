import { ConfigError, readEnvBoolean, readEnvInteger, readEnvString, type Env } from '../config-env.js';
import { ExactHttpError, ExactTokenError, describeUrl, parseRetryAfterMs, requestIdFrom, SecretRedactor, UpstreamRedirectError } from '../errors.js';
import { USER_AGENT } from '../version.js';
import { isGuid, parseDivision } from './values.js';

export { ExactTokenError };

/**
 * How the client gets its access token: Exact Online's OAuth 2.0
 * authorization code flow for an app registered in the Exact App Center
 * (https://support.exactonline.com, "OAuth" in the developer knowledge
 * base). A person with access to the administration connects it to the app
 * once; the host keeps the refresh token from that and the division (the
 * administration's number). The client exchanges the refresh token, with the
 * app's client id and secret in the form body, at
 * https://start.exactonline.<country>/api/oauth2/token for an access token of
 * ten minutes. Exact hands out a new refresh token at every renewal and the
 * old one stops working, so the client gives the new one to the host at once
 * (`onRefreshToken`). A refresh token not used for 30 days expires.
 */
export interface ExactClientOptions {
  /**
   * The division (administration) in Exact Online: its number, as the
   * Divisions list and `Me.CurrentDivision` give it. Every API request is
   * made in it (`/api/v1/{division}/...`); no tool can choose another. When
   * omitted, read from EXACT_DIVISION in `credentialEnv`.
   */
  division?: number | string;
  /**
   * The country site the customer's Exact Online runs on: nl, be, de, uk, fr
   * or es. Sets the API and token addresses. When omitted, read from
   * EXACT_REGION; default nl.
   */
  region?: ExactRegion;
  /** The app's client id. When omitted, read from EXACT_CLIENT_ID. */
  clientId?: string;
  /** The app's client secret. A secret. When omitted, read from EXACT_CLIENT_SECRET. */
  clientSecret?: string;
  /** The refresh token the connection gave. A secret. When omitted, read from EXACT_REFRESH_TOKEN. */
  refreshToken?: string;
  /**
   * Called when the token endpoint answers with a refresh token that differs
   * from the one in use (Exact rotates it at every renewal). The client uses
   * the new one from then on; a host that stores tokens must save it here, or
   * the connection is lost.
   */
  onRefreshToken?: (refreshToken: string) => void | Promise<void>;
  /** API base URL (default the region's site, e.g. https://start.exactonline.nl; env EXACT_BASE_URL). */
  baseUrl?: string;
  /** Token endpoint (default <base URL>/api/oauth2/token; env EXACT_TOKEN_URL). */
  tokenUrl?: string;
  /**
   * Where omitted credentials are read from. Defaults to process.env for the
   * standalone server. The gateway passes `{}`, so an embedded instance only
   * ever uses the credentials it was given.
   */
  credentialEnv?: Env;
  fetchImpl?: typeof fetch;
  /** Per-attempt timeout covering headers and body (default 30 s, env EXACT_TIMEOUT_MS). */
  timeoutMs?: number;
  /** Most API requests this client sends in any 60 seconds (default 55, env EXACT_MAX_CALLS_PER_MINUTE; Exact allows 60 per division). */
  maxCallsPerMinute?: number;
  /** Largest successful response body read, in bytes (default 10 MB, env EXACT_MAX_RESPONSE_BYTES). */
  maxResponseBytes?: number;
  /** Total attempts for reads on 429/502/503/504 and transient network errors (default 3). Changes are sent once. */
  maxAttempts?: number;
  /** Base delay of the exponential backoff between retries (default 500 ms). */
  retryBaseDelayMs?: number;
  /**
   * Total time one call may spend waiting between retries or for a free place
   * within the minute limit (default 10 s). A wait that does not fit is not
   * made; the call fails with our own text instead.
   */
  retryBudgetMs?: number;
  /** Allow hosts other than Exact's (env EXACT_ALLOW_CUSTOM_BASE_URL=true). Loopback http is always allowed for mocks. */
  allowCustomBaseUrl?: boolean;
  /** Injectable for tests. */
  sleep?: (ms: number) => Promise<void>;
  /** Injectable for tests: the clock used for the access token's lifetime and the rate limits. */
  now?: () => number;
}

export type QueryValue = string | number | boolean | null | undefined;

type HttpMethod = 'GET' | 'POST' | 'PUT' | 'DELETE';

/** The header that carries the access token ("Authorization: Bearer ..."); error text redaction follows it. */
export const API_KEY_HEADER = 'Authorization';

/** The country sites of Exact Online and their hosts (exact host match, no subdomains). */
export const REGION_HOSTS = {
  nl: 'start.exactonline.nl',
  be: 'start.exactonline.be',
  de: 'start.exactonline.de',
  uk: 'start.exactonline.co.uk',
  fr: 'start.exactonline.fr',
  es: 'start.exactonline.es',
} as const;

export type ExactRegion = keyof typeof REGION_HOSTS;
export const REGIONS = Object.keys(REGION_HOSTS) as ExactRegion[];

export function isRegion(value: unknown): value is ExactRegion {
  return typeof value === 'string' && Object.hasOwn(REGION_HOSTS, value);
}

/** The REST API, relative to the base URL. */
export const API_ROOT = '/api/v1';
/** The token endpoint, relative to the base URL. */
export const TOKEN_PATH = '/api/oauth2/token';
/** The signed-in user and the division they work in; the only path outside a division. */
export const ME_PATH = '/current/Me';
/** Where Exact serves the content of an attached file (DocumentAttachments.Url), relative to the base URL. */
export const ATTACHMENT_PATH = '/docs/SysAttachment.aspx';
/** Our own text for a file withheld because it holds a secret of the connection. */
export const ATTACHMENT_WITHHELD = 'Refused: the file holds a value that is kept secret by this connection, so it is not passed on. Open it in Exact Online.';

const GUID = '[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}';

/** One allowed write: the method and the path after /api/v1/{division}, `{key}` an OData GUID key. */
const write = (method: 'POST' | 'PUT' | 'DELETE', rest: string) => ({
  method,
  path: new RegExp(`^${rest.replaceAll('(', '\\(').replaceAll(')', '\\)').replaceAll('{key}', `guid'${GUID}'`)}$`),
});

/**
 * The only writes the client sends: method and path relative to
 * /api/v1/{division}. Anything else is refused before it is sent, whatever a
 * tool or a policy says. Never sent: the chart of accounts (GLAccounts), VAT
 * codes, journals, bank accounts and direct debit mandates, payment runs
 * (ProcessPayments), bank statement uploads, users, roles and settings, and
 * a DELETE of anything but a sales invoice, a quotation, a time entry or a
 * line of a sales invoice, sales order, quotation or purchase order, which
 * the tools send only when the status they read right before allows it.
 */
export const ALLOWED_WRITES: ReadonlyArray<{ method: 'POST' | 'PUT' | 'DELETE'; path: RegExp }> = [
  write('POST', '/crm/Accounts'),
  write('PUT', '/crm/Accounts({key})'),
  write('POST', '/crm/Contacts'),
  write('PUT', '/crm/Contacts({key})'),
  write('POST', '/salesinvoice/SalesInvoices'),
  write('PUT', '/salesinvoice/SalesInvoices({key})'),
  write('DELETE', '/salesinvoice/SalesInvoices({key})'),
  write('POST', '/salesinvoice/PrintedSalesInvoices'),
  write('POST', '/salesentry/SalesEntries'),
  write('POST', '/purchaseentry/PurchaseEntries'),
  write('POST', '/salesorder/SalesOrders'),
  write('PUT', '/salesorder/SalesOrders({key})'),
  write('POST', '/crm/Quotations'),
  write('PUT', '/crm/Quotations({key})'),
  write('DELETE', '/crm/Quotations({key})'),
  write('POST', '/crm/AcceptQuotation'),
  write('POST', '/crm/RejectQuotation'),
  write('POST', '/generaljournalentry/GeneralJournalEntries'),
  write('POST', '/financialtransaction/BankEntries'),
  write('POST', '/financialtransaction/CashEntries'),
  write('POST', '/logistics/Items'),
  write('PUT', '/logistics/Items({key})'),
  write('POST', '/project/Projects'),
  write('PUT', '/project/Projects({key})'),
  write('POST', '/project/TimeTransactions'),
  write('PUT', '/project/TimeTransactions({key})'),
  write('DELETE', '/project/TimeTransactions({key})'),
  write('POST', '/documents/Documents'),
  write('POST', '/documents/DocumentAttachments'),
  // Lines of a document that is not processed, checked right before (issue #6).
  write('POST', '/salesinvoice/SalesInvoiceLines'),
  write('PUT', '/salesinvoice/SalesInvoiceLines({key})'),
  write('DELETE', '/salesinvoice/SalesInvoiceLines({key})'),
  write('POST', '/salesorder/SalesOrderLines'),
  write('PUT', '/salesorder/SalesOrderLines({key})'),
  write('DELETE', '/salesorder/SalesOrderLines({key})'),
  write('POST', '/crm/QuotationLines'),
  write('PUT', '/crm/QuotationLines({key})'),
  write('DELETE', '/crm/QuotationLines({key})'),
  // Purchase orders, and lines of an open one with nothing received or invoiced (issue #7).
  write('POST', '/purchaseorder/PurchaseOrders'),
  write('PUT', '/purchaseorder/PurchaseOrders({key})'),
  write('PUT', '/purchaseorder/PurchaseOrderLines({key})'),
  write('DELETE', '/purchaseorder/PurchaseOrderLines({key})'),
  // Sales prices of items and variable payroll entries of days and hours (issue #11).
  write('POST', '/logistics/SalesItemPrices'),
  write('PUT', '/logistics/SalesItemPrices({key})'),
  write('POST', '/payroll/VariableMutations'),
  write('PUT', '/payroll/VariableMutations({key})'),
];

/**
 * Keys that never go into a write body, at any depth: bank details (IBAN,
 * BIC, bank account numbers and names) and the division, which only the
 * address of the request names.
 */
export const FORBIDDEN_WRITE_KEY = /iban|bic|bankaccount|bankname|^division$/i;

/** Why a write body was refused, or undefined. Looks at every key at any depth. */
export function writeBodyRefusal(body: unknown, depth = 0): string | undefined {
  if (depth > 20 || body === null || typeof body !== 'object') return undefined;
  if (Array.isArray(body)) {
    for (const entry of body) {
      const refusal = writeBodyRefusal(entry, depth + 1);
      if (refusal) return refusal;
    }
    return undefined;
  }
  for (const [key, value] of Object.entries(body)) {
    if (FORBIDDEN_WRITE_KEY.test(key)) {
      return /^division$/i.test(key)
        ? 'Refused: the division is set by the connection, never in a change.'
        : 'Refused: this server never sends bank details to Exact Online.';
    }
    const refusal = writeBodyRefusal(value, depth + 1);
    if (refusal) return refusal;
  }
  return undefined;
}

/**
 * An access token is renewed this long before it expires. Exact refuses a
 * renewal sooner than 570 seconds after the last one (its tokens last 600
 * seconds), so the margin is 30 seconds.
 */
const TOKEN_EARLY_RENEWAL_MS = 30_000;

export const DEFAULT_MAX_RESPONSE_BYTES = 10 * 1024 * 1024;
const MAX_RESPONSE_BYTES_LIMIT = 100 * 1024 * 1024;
/** The largest JSON body a write sends (Exact takes at most 10 MB in a POST). */
export const MAX_WRITE_BODY_BYTES = 10 * 1024 * 1024;

/** Statuses on which a read is sent again. A change is never sent again (Exact has no idempotency key). */
const RETRYABLE_STATUS = new Set([429, 502, 503, 504]);
// Failures where the request never left this machine.
const NOT_SENT_NETWORK_CODES = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN']);
// Exact refuses to renew an access token sooner than this after the last renewal.
const MIN_RENEWAL_INTERVAL_MS = 570_000;
/** Largest delay accepted by Node timers. */
const MAX_TIMER_MS = 2_147_483_647;
/** System error codes a network error may name: a fixed list, so no other text from a cause is ever shown. */
const SHOWN_NETWORK_CODES: ReadonlySet<string> = new Set([
  'ECONNRESET',
  'ECONNREFUSED',
  'ECONNABORTED',
  'ETIMEDOUT',
  'EPIPE',
  'EAI_AGAIN',
  'ENOTFOUND',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
  'UND_ERR_SOCKET',
  'CERT_HAS_EXPIRED',
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'SELF_SIGNED_CERT_IN_CHAIN',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'ERR_TLS_CERT_ALTNAME_INVALID',
]);

/** Error codes (on `error.cause`) of connection-level failures worth retrying. */
const TRANSIENT_NETWORK_CODES = new Set([
  'ECONNRESET',
  'ECONNREFUSED',
  'ECONNABORTED',
  'ETIMEDOUT',
  'EPIPE',
  'EAI_AGAIN',
  'ENETUNREACH',
  'EHOSTUNREACH',
  'UND_ERR_SOCKET',
  'UND_ERR_CLOSED',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
]);

/**
 * The client as handed to tool handlers. Paths are relative to
 * /api/v1/{division}: the client puts the instance's own division in front,
 * so no handler can name another. Read-only tools get a view whose non-GET
 * methods throw (see readOnlyClient).
 */
export interface UpstreamClient {
  /** The division every API request is made in (0 when none was given, and then nothing is sent). */
  readonly division: number;
  get<T>(path: string, query?: Record<string, QueryValue>): Promise<T>;
  /** The signed-in user and their current division (`/api/v1/current/Me`), the one read outside the division. */
  me<T>(query?: Record<string, QueryValue>): Promise<T>;
  post<T>(path: string, body: unknown): Promise<T>;
  put<T>(path: string, body: unknown): Promise<T>;
  delete<T>(path: string): Promise<T>;
  /**
   * The content of one file attached to a document in the instance's division, from Exact's own download address
   * for it (built here, never taken from an answer), at most `maxBytes`. A read.
   */
  downloadAttachment(attachmentId: string, maxBytes: number): Promise<{ bytes: Uint8Array; contentType: string | null }>;
}

/** A view of the client that only allows reads. */
export function readOnlyClient(client: UpstreamClient, toolName: string): UpstreamClient {
  const refuse = (method: string) => async () => {
    throw new Error(`Read-only tool ${toolName} attempted an upstream ${method}; refused.`);
  };
  return {
    division: client.division,
    get: (path, query) => client.get(path, query),
    me: query => client.me(query),
    downloadAttachment: (attachmentId, maxBytes) => client.downloadAttachment(attachmentId, maxBytes),
    post: refuse('POST'),
    put: refuse('PUT'),
    delete: refuse('DELETE'),
  };
}

/**
 * Client for the Exact Online REST API. The access token comes from a
 * refresh token (see ExactClientOptions) and is sent as a Bearer token. It is
 * kept in memory, renewed 30 seconds before it expires, and renewed once when
 * the API answers 401 (Exact did nothing with the request).
 *
 * Redirects are never followed, so no token can be forwarded to another
 * origin. One request at a time (Exact does not allow parallel calls), at
 * most 55 in any minute, and none while Exact's own counters say the
 * division's minute or day limit is used up (X-RateLimit-Minutely-Remaining,
 * X-RateLimit-Remaining). Reads are retried with backoff on throttling,
 * gateway errors and transient network failures; a change is sent exactly
 * once, also when it times out or fails. Missing credentials only fail when
 * a request is made, so the tool list can be read without credentials.
 *
 * Each client owns a SecretRedactor holding its client secret, its refresh
 * tokens and the access token in use; errors raised by the client, and the
 * audit and tool results of calls made through it, are redacted with it.
 */
export class ExactClient implements UpstreamClient {
  readonly redactor: SecretRedactor;
  readonly division: number;
  readonly region: ExactRegion;
  private readonly clientId?: string;
  private readonly clientSecret?: string;
  private refreshToken?: string;
  private readonly onRefreshToken?: (refreshToken: string) => void | Promise<void>;
  readonly baseUrl: string;
  private readonly tokenUrl: string;
  private access?: { token: string; expiresAt: number };
  // When the access token was last renewed: Exact refuses a renewal sooner than 570 s after the last one.
  private lastRenewalAt = Number.NEGATIVE_INFINITY;
  private readonly retired: string[] = [];
  private pendingToken?: Promise<string>;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;
  private readonly maxResponseBytes: number;
  private readonly maxAttempts: number;
  private readonly retryBaseDelayMs: number;
  private readonly retryBudgetMs: number;
  private readonly maxCallsPerMinute: number;
  private readonly sent: number[] = [];
  /** Until when Exact's counters say no call may be made: the minute limit and the day limit. */
  private minuteBlockedUntil = 0;
  private dayBlockedUntil = 0;
  private readonly semaphore = new Semaphore(1);
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly now: () => number;

  constructor(options: ExactClientOptions = {}) {
    const credentialEnv = options.credentialEnv ?? process.env;
    // The division goes into every API path: a number, or nothing is sent (see request()).
    this.division = parseDivision(options.division ?? readEnvString('EXACT_DIVISION', credentialEnv)) ?? 0;
    const region = options.region ?? readEnvString('EXACT_REGION', credentialEnv) ?? 'nl';
    if (!isRegion(region)) throw new ConfigError(`EXACT_REGION must be one of ${REGIONS.join(', ')}.`);
    this.region = region;
    this.clientId = options.clientId ?? readEnvString('EXACT_CLIENT_ID', credentialEnv);
    this.clientSecret = options.clientSecret ?? readEnvString('EXACT_CLIENT_SECRET', credentialEnv);
    this.refreshToken = options.refreshToken ?? readEnvString('EXACT_REFRESH_TOKEN', credentialEnv);
    this.onRefreshToken = options.onRefreshToken;
    this.redactor = new SecretRedactor().addHeader(API_KEY_HEADER).addSecret(this.clientSecret).addSecret(this.refreshToken);
    const allowCustom = options.allowCustomBaseUrl ?? readEnvBoolean('EXACT_ALLOW_CUSTOM_BASE_URL', false);
    const host = REGION_HOSTS[region];
    this.baseUrl = trimTrailingSlash(options.baseUrl ?? readEnvString('EXACT_BASE_URL', credentialEnv) ?? `https://${host}`);
    assertSafeUrl(this.baseUrl, host, 'EXACT_BASE_URL', allowCustom);
    this.tokenUrl = options.tokenUrl ?? readEnvString('EXACT_TOKEN_URL', credentialEnv) ?? `${this.baseUrl}${TOKEN_PATH}`;
    assertSafeUrl(this.tokenUrl, host, 'EXACT_TOKEN_URL', allowCustom);
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.timeoutMs = intOption('timeoutMs', options.timeoutMs, 'EXACT_TIMEOUT_MS', 30_000, 1, MAX_TIMER_MS);
    this.maxResponseBytes = intOption(
      'maxResponseBytes',
      options.maxResponseBytes,
      'EXACT_MAX_RESPONSE_BYTES',
      DEFAULT_MAX_RESPONSE_BYTES,
      1,
      MAX_RESPONSE_BYTES_LIMIT,
    );
    this.maxCallsPerMinute = intOption('maxCallsPerMinute', options.maxCallsPerMinute, 'EXACT_MAX_CALLS_PER_MINUTE', 55, 1, 60);
    this.maxAttempts = intOption('maxAttempts', options.maxAttempts, undefined, 3, 1, 10);
    this.retryBaseDelayMs = intOption('retryBaseDelayMs', options.retryBaseDelayMs, undefined, 500, 0, 60_000);
    this.retryBudgetMs = intOption('retryBudgetMs', options.retryBudgetMs, undefined, 10_000, 0, 600_000);
    this.sleep = options.sleep ?? (ms => new Promise(resolve => setTimeout(resolve, ms)));
    this.now = options.now ?? Date.now;
  }

  async get<T>(path: string, query?: Record<string, QueryValue>): Promise<T> {
    return this.request<T>('GET', this.divisionPath(path), query);
  }

  async me<T>(query?: Record<string, QueryValue>): Promise<T> {
    return this.request<T>('GET', `${API_ROOT}${ME_PATH}`, query);
  }

  /**
   * The divisions the connected user can open, for a host choosing the one a connection works in (issue #9): Me's
   * CurrentDivision, then system/Divisions read in that division. Works on a client made without a division. Reads
   * only; the division of this client is never changed by it.
   */
  async divisionsOfUser<T>(): Promise<{ currentDivision: number; answer: T }> {
    const me = (await this.request<unknown>('GET', `${API_ROOT}${ME_PATH}`, { $select: 'CurrentDivision' })) as {
      d?: { results?: Array<{ CurrentDivision?: unknown }> } | Array<{ CurrentDivision?: unknown }>;
    };
    const rows = Array.isArray(me?.d) ? me.d : Array.isArray(me?.d?.results) ? me.d.results : [];
    const current = parseDivision(rows[0]?.CurrentDivision);
    if (current === undefined) throw new Error('Exact Online answered without the expected data. Nothing in the answer was used.');
    const answer = await this.request<T>('GET', `${API_ROOT}/${current}/system/Divisions`, {
      $select: 'Code,Description,Country,Currency,Status,Current',
    });
    return { currentDivision: current, answer };
  }

  async post<T>(path: string, body: unknown): Promise<T> {
    return this.request<T>('POST', this.divisionPath(path), undefined, body ?? {});
  }

  async put<T>(path: string, body: unknown): Promise<T> {
    return this.request<T>('PUT', this.divisionPath(path), undefined, body ?? {});
  }

  async delete<T>(path: string): Promise<T> {
    return this.request<T>('DELETE', this.divisionPath(path));
  }

  /**
   * The content of an attached file: GET {base}/docs/SysAttachment.aspx with the attachment's id, the division and
   * Download=1, the address Exact gives in DocumentAttachments.Url. Built here from a validated GUID and the
   * instance's own division, so no answer can send the token elsewhere. Same limits as any read.
   */
  async downloadAttachment(attachmentId: string, maxBytes: number): Promise<{ bytes: Uint8Array; contentType: string | null }> {
    if (!isGuid(attachmentId)) throw new Error('Refused: attachmentId must be a GUID.');
    if (!this.division) throw new Error('Missing or invalid EXACT_DIVISION. Set it in the MCP server environment.');
    const limit = Math.min(Math.max(1, Math.trunc(maxBytes)), this.maxResponseBytes);
    const url = `${this.baseUrl}${ATTACHMENT_PATH}?ID=${attachmentId.toLowerCase()}&_Division_=${this.division}&Download=1`;
    for (let attempt = 1; ; attempt += 1) {
      const token = await this.accessToken();
      const init: RequestInit = { method: 'GET', headers: { 'User-Agent': USER_AGENT, [API_KEY_HEADER]: `Bearer ${token}` } };
      const result = await this.execute('GET', url, init, true, async response => {
        if (isRedirect(response.status)) {
          await discardBody(response);
          throw new UpstreamRedirectError(this.redactor.redact(redirectRefusedMessage(response, 'GET')), {
            status: response.status,
            requestId: requestIdFrom(response.headers),
          });
        }
        if (response.status === 401 && attempt === 1 && this.now() - this.lastRenewalAt >= MIN_RENEWAL_INTERVAL_MS) {
          await discardBody(response);
          return { unauthorised: true as const };
        }
        if (!response.ok) {
          await discardBody(response);
          throw new ExactHttpError({
            status: response.status,
            url: describeUrl(url),
            retryAfter: response.headers.get('retry-after') ?? undefined,
            requestId: requestIdFrom(response.headers),
            rateLimitProblem: response.status === 429 ? limitReached(response.headers) : undefined,
          });
        }
        const declared = Number(response.headers.get('content-length') ?? 0);
        if (Number.isFinite(declared) && declared > limit) {
          await discardBody(response);
          throw new Error(`Refused: the file is larger than ${limit} bytes. Open it in Exact Online.`);
        }
        const { bytes, exceeded } = await readUpTo(response, limit);
        if (exceeded) throw new Error(`Refused: the file is larger than ${limit} bytes. Open it in Exact Online.`);
        // The file is passed on base64-encoded, a form the result's redaction cannot see into: a file that holds a
        // secret of this connection (as it is, URL-encoded or JSON-escaped) is withheld here, before it is encoded.
        // Read as every text encoding a secret could be written in (8-bit, UTF-8, UTF-16 both ways round). Compressed
        // content (a PDF stream, a zip) cannot be read here; such a file is the customer's own document in Exact.
        const raw = Buffer.from(bytes);
        const swapped = Buffer.from(raw.subarray(0, raw.length - (raw.length % 2)));
        swapped.swap16();
        const odd = Buffer.from(raw.subarray(1, 1 + ((raw.length - 1) - ((raw.length - 1) % 2))));
        odd.swap16();
        const texts = [
          raw.toString('latin1'),
          raw.toString('utf8'),
          raw.toString('utf16le'),
          raw.subarray(1).toString('utf16le'),
          swapped.toString('utf16le'),
          odd.toString('utf16le'),
        ];
        for (const text of texts) {
          if (this.redactor.redact(text) !== text) throw new Error(ATTACHMENT_WITHHELD);
        }
        const type = response.headers.get('content-type');
        return { file: { bytes, contentType: type && /^[\w.+-]+\/[\w.+-]+/.test(type) ? (type.split(';')[0] ?? '').trim() : null } };
      });
      if ('unauthorised' in result) {
        this.dropAccessToken(token);
        continue;
      }
      return result.file;
    }
  }

  /** The full path in the instance's division. A path that is not one of ours (no leading slash, a dot segment) is refused. */
  private divisionPath(path: string): string {
    if (!/^(?:\/read)?\/[A-Za-z]+\/[A-Za-z]+(?:\(guid'[0-9a-fA-F-]{36}'\))?$/.test(path)) {
      throw new Error('Refused: that is not a path in the Exact Online REST API.');
    }
    const key = /\(guid'([0-9a-fA-F-]{36})'\)$/.exec(path)?.[1];
    if (key !== undefined && !isGuid(key)) throw new Error('Refused: that is not a path in the Exact Online REST API.');
    if (!this.division) throw new Error('Missing or invalid EXACT_DIVISION. Set it in the MCP server environment.');
    return `${API_ROOT}/${this.division}${path}`;
  }

  /**
   * The URL of a request. OData's query names (`$filter`, `$select`, ...) are
   * sent as they are, and each value is percent-encoded (a space as %20).
   */
  buildUrl(fullPath: string, query?: Record<string, QueryValue>): string {
    const parts: string[] = [];
    for (const [key, value] of Object.entries(query ?? {})) {
      if (value === undefined || value === null || value === '') continue;
      if (!/^\$?[A-Za-z]{1,30}$/.test(key)) throw new Error('Refused: that is not a query name of the Exact Online REST API.');
      parts.push(`${key}=${encodeURIComponent(String(value))}`);
    }
    const url = new URL(`${this.baseUrl}${fullPath}`);
    return parts.length > 0 ? `${url.toString()}?${parts.join('&')}` : url.toString();
  }

  /** The access token in use, renewed when it is about to expire. One renewal at a time per client. */
  private async accessToken(): Promise<string> {
    if (this.access && this.access.expiresAt - TOKEN_EARLY_RENEWAL_MS > this.now()) return this.access.token;
    this.pendingToken ??= this.renewAccessToken().finally(() => {
      this.pendingToken = undefined;
    });
    return this.pendingToken;
  }

  /** Forget the access token (after a 401), so the next request renews it. */
  private dropAccessToken(token: string): void {
    if (this.access?.token === token) {
      this.access = undefined;
    }
  }

  /** The token request: a refresh-token grant, form-encoded, with the app's client id and secret in the body. */
  private tokenRequest(): RequestInit {
    if (!this.clientId) throw new Error('Missing EXACT_CLIENT_ID. Set it in the MCP server environment.');
    if (!this.clientSecret) throw new Error('Missing EXACT_CLIENT_SECRET. Set it in the MCP server environment.');
    if (!this.refreshToken) throw new Error('Missing EXACT_REFRESH_TOKEN. Set it in the MCP server environment.');
    return {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        'User-Agent': USER_AGENT,
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: new URLSearchParams({
        grant_type: 'refresh_token',
        refresh_token: this.refreshToken,
        client_id: this.clientId,
        client_secret: this.clientSecret,
      }).toString(),
    };
  }

  /**
   * POST to the token endpoint. The answer must hold an access_token;
   * expires_in (seconds, a number or a numeric text as Exact writes it) sets
   * its lifetime (600 seconds when absent). A new refresh_token replaces the
   * one in use.
   */
  private async renewAccessToken(): Promise<string> {
    const init = this.tokenRequest();
    const answer = await this.execute('POST', this.tokenUrl, init, false, async response => {
      if (isRedirect(response.status)) {
        await discardBody(response);
        throw new UpstreamRedirectError(redirectRefusedMessage(response, 'POST'), {
          status: response.status,
          requestId: requestIdFrom(response.headers),
        });
      }
      if (!response.ok) {
        // The body is the token service's text: never read into an error.
        await discardBody(response);
        if (response.status === 400 || response.status === 401) {
          throw new ExactTokenError(response.status, requestIdFrom(response.headers));
        }
        throw new ExactHttpError({
          status: response.status,
          url: describeUrl(this.tokenUrl),
          retryAfter: response.headers.get('retry-after') ?? undefined,
          requestId: requestIdFrom(response.headers),
        });
      }
      return readResponseBody(response, this.maxResponseBytes);
    });
    const value = answer && typeof answer === 'object' && !Array.isArray(answer) ? (answer as Record<string, unknown>) : {};
    const token = value.access_token;
    if (typeof token !== 'string' || !/^[\x21-\x7e]{16,16384}$/.test(token)) {
      throw new Error('Exact Online answered the token request without an access token. Nothing in the answer was used.');
    }
    if (value.token_type !== undefined && (typeof value.token_type !== 'string' || value.token_type.toLowerCase() !== 'bearer')) {
      throw new Error('Exact Online answered the token request with another token type than Bearer. Nothing in the answer was used.');
    }
    const given = typeof value.expires_in === 'string' && /^\d{1,6}$/.test(value.expires_in) ? Number(value.expires_in) : value.expires_in;
    const expiresIn = typeof given === 'number' && Number.isInteger(given) && given > 0 && given <= 86_400 ? given : 600;
    // Earlier access tokens stay redacted for two renewals: one dropped after a 401 may still be valid, and errors
    // in flight may hold it. Older ones have expired and are let go.
    const previous = this.access?.token;
    this.redactor.addSecret(token);
    if (previous && previous !== token) {
      this.retired.push(previous);
      while (this.retired.length > 2) this.redactor.removeSecret(this.retired.shift() as string);
    }
    this.access = { token, expiresAt: this.now() + expiresIn * 1000 };
    this.lastRenewalAt = this.now();
    const rotated = value.refresh_token;
    if (typeof rotated === 'string' && /^[\x21-\x7e]{16,8192}$/.test(rotated) && rotated !== this.refreshToken) {
      // Exact rotates refresh tokens: the new one is used from now on, and both stay redacted.
      this.redactor.addSecret(rotated);
      this.refreshToken = rotated;
      try {
        const stored: unknown = this.onRefreshToken?.(rotated);
        // A host that stores the token asynchronously: a rejected promise must not become an unhandled
        // rejection (which ends a Node process). The token is in use in memory either way.
        if (stored && typeof (stored as Promise<void>).then === 'function') {
          (stored as Promise<void>).then(undefined, () => undefined);
        }
      } catch {
        // A host's callback failing does not fail the call; the token is in use in memory.
      }
    }
    return token;
  }

  /**
   * Keep to Exact's limits for the division: refuse while the day limit is
   * used up, and wait for a free place within the minute (our own count, and
   * Exact's when it said the minute is used up) if that fits in the retry
   * budget; else refuse with our own text. Nothing is sent when refused.
   */
  private async takeRateSlot(budgetLeft: number): Promise<number> {
    let waited = 0;
    for (;;) {
      const now = this.now();
      if (this.dayBlockedUntil > now) {
        throw new Error(
          'Exact Online allows 5,000 calls a day per administration, and this administration has used them for today. Nothing was sent; retry after the limit resets.',
        );
      }
      while (this.sent.length > 0 && (this.sent[0] as number) <= now - 60_000) this.sent.shift();
      const ownWait = this.sent.length < this.maxCallsPerMinute ? 0 : (this.sent[0] as number) + 60_000 - now;
      const exactWait = Math.max(0, this.minuteBlockedUntil - now);
      const wait = Math.max(ownWait, exactWait);
      if (wait === 0) {
        this.sent.push(now);
        return waited;
      }
      if (waited + wait > budgetLeft) {
        throw new Error(
          'Exact Online allows 60 calls a minute per administration, and this connection has used them in the last minute. Nothing was sent; wait a minute and retry.',
        );
      }
      await this.sleep(wait);
      waited += wait;
    }
  }

  /** Read Exact's own counters from a response: a used-up minute or day blocks further calls until it resets. */
  private noteRateLimits(headers: Headers): void {
    const now = this.now();
    const minuteLeft = headerInteger(headers, 'x-ratelimit-minutely-remaining');
    const minuteReset = headerInteger(headers, 'x-ratelimit-minutely-reset');
    if (minuteLeft === 0) {
      // The reset is a time in milliseconds since 1970; one that is missing or not within the next minute counts as a minute.
      this.minuteBlockedUntil = minuteReset !== undefined && minuteReset > now && minuteReset <= now + 60_000 ? minuteReset : now + 60_000;
    }
    const dayLeft = headerInteger(headers, 'x-ratelimit-remaining');
    const dayReset = headerInteger(headers, 'x-ratelimit-reset');
    if (dayLeft === 0) {
      this.dayBlockedUntil = dayReset !== undefined && dayReset > now && dayReset <= now + 86_400_000 ? dayReset : now + 3_600_000;
    }
  }

  private async request<T>(method: HttpMethod, fullPath: string, query?: Record<string, QueryValue>, json?: unknown): Promise<T> {
    if (method !== 'GET') {
      // The fixed list of writes: anything else is refused before any token is put in a header.
      const prefix = `${API_ROOT}/${this.division}`;
      const rest = fullPath.startsWith(`${prefix}/`) ? fullPath.slice(prefix.length) : '';
      if (!rest || !ALLOWED_WRITES.some(entry => entry.method === method && entry.path.test(rest))) {
        throw new Error(`Refused: ${method} to that Exact Online path is not among the writes this server sends.`);
      }
      const refusal = json === undefined ? undefined : writeBodyRefusal(json);
      if (refusal) throw new Error(refusal);
    }
    const url = this.buildUrl(fullPath, query);
    let body: string | undefined;
    if (json !== undefined) {
      body = JSON.stringify(json);
      if (Buffer.byteLength(body, 'utf8') > MAX_WRITE_BODY_BYTES) {
        throw new Error(`Refused: a change sent to Exact Online may be at most ${MAX_WRITE_BODY_BYTES} bytes. Nothing was sent.`);
      }
    }
    // A 401 means the access token was not accepted and nothing was done: renew it once and send again.
    for (let attempt = 1; ; attempt += 1) {
      const token = await this.accessToken();
      const headers: Record<string, string> = {
        Accept: 'application/json',
        'User-Agent': USER_AGENT,
        [API_KEY_HEADER]: `Bearer ${token}`,
      };
      // Exact answers a POST with the record it made only when asked to.
      if (method === 'POST') headers.Prefer = 'return=representation';
      const init: RequestInit = { method, headers };
      if (body !== undefined) {
        headers['Content-Type'] = 'application/json';
        init.body = body;
      }
      const result = await this.execute(method, url, init, true, async response => {
        if (isRedirect(response.status)) {
          await discardBody(response);
          throw new UpstreamRedirectError(this.redactor.redact(redirectRefusedMessage(response, method)), {
            status: response.status,
            requestId: requestIdFrom(response.headers),
          });
        }
        // Renewed only when Exact allows it (570 s since the last renewal); else the 401 is the answer.
        if (response.status === 401 && attempt === 1 && this.now() - this.lastRenewalAt >= MIN_RENEWAL_INTERVAL_MS) {
          await discardBody(response);
          return { unauthorised: true as const };
        }
        if (!response.ok) {
          // The body is Exact's text: it is never read into an error, a result or an audit record.
          await discardBody(response);
          throw new ExactHttpError({
            status: response.status,
            url: describeUrl(url),
            retryAfter: response.headers.get('retry-after') ?? undefined,
            requestId: requestIdFrom(response.headers),
            rateLimitProblem: response.status === 429 ? limitReached(response.headers) : undefined,
          });
        }
        return { body: (await readResponseBody(response, this.maxResponseBytes)) as T };
      });
      if ('unauthorised' in result) {
        this.dropAccessToken(token);
        continue;
      }
      return result.body;
    }
  }

  /**
   * Run one logical request: one at a time, within the rate limits, with the
   * timeout, and retry reads on retryable statuses and transient network
   * errors within the retry budget. A change is sent once. `handle` runs
   * while the slot is held, so body reads count against it.
   */
  private async execute<R>(
    method: HttpMethod,
    url: string,
    init: RequestInit,
    countsAgainstLimit: boolean,
    handle: (response: Response) => Promise<R>,
  ): Promise<R> {
    // A read may be sent again. The token request is sent again only when it never left this machine: Exact
    // rotates the refresh token on every renewal, so a request that reached it may have used up the one we hold.
    const isRead = method === 'GET';
    const mayRetry = isRead || !countsAgainstLimit;
    let slept = 0;

    for (let attempt = 1; ; attempt += 1) {
      const canRetry = mayRetry && attempt < this.maxAttempts;
      let delayMs: number | undefined;
      const release = await this.semaphore.acquire();
      try {
        if (countsAgainstLimit) slept += await this.takeRateSlot(this.retryBudgetMs - slept);
        const signal = AbortSignal.timeout(this.timeoutMs);
        let response: Response | undefined;
        try {
          response = await this.fetchImpl(url, { ...init, redirect: 'manual', signal });
        } catch (error) {
          // A change that may have reached Exact is never sent again.
          delayMs = canRetry && (isRead ? isTransientNetworkError(error) : isNotSentError(error)) ? this.retryDelay(attempt, undefined, slept) : undefined;
          if (delayMs === undefined) {
            throw this.transportError(method, error);
          }
        }

        if (response) {
          if (countsAgainstLimit) this.noteRateLimits(response.headers);
          if (canRetry && isRead && RETRYABLE_STATUS.has(response.status) && !(response.status === 429 && limitReached(response.headers) === 'day')) {
            delayMs = this.retryDelay(attempt, retryAfterMs(response.headers, this.now()), slept);
          }
          if (delayMs === undefined) {
            try {
              return await handle(response);
            } catch (error) {
              // Failures while reading the body surface as raw fetch errors.
              if (isTimeoutError(error)) {
                throw this.transportError(method, error);
              }
              if (!isTransientNetworkError(error)) {
                throw error;
              }
              delayMs = canRetry && isRead ? this.retryDelay(attempt, undefined, slept) : undefined;
              if (delayMs === undefined) {
                throw this.transportError(method, error);
              }
            }
          }
          await discardBody(response);
        }
      } finally {
        release();
      }
      // Wait outside the slot.
      const wait = delayMs ?? 0;
      slept += wait;
      await this.sleep(wait);
    }
  }

  /**
   * Delay before the next attempt: exponential backoff with jitter, or the
   * server's Retry-After if longer. Undefined when the wait would exceed the
   * remaining retry budget (the caller then gives up).
   */
  private retryDelay(attempt: number, retryAfter: number | undefined, slept: number): number | undefined {
    const backoff = this.retryBaseDelayMs * 2 ** (attempt - 1) + Math.random() * this.retryBaseDelayMs;
    const delay = Math.max(backoff, retryAfter ?? 0);
    return slept + delay > this.retryBudgetMs ? undefined : delay;
  }

  // Our own words with the method only: the address is configuration and is not quoted.
  private transportError(method: HttpMethod, error: unknown): Error {
    const unsure = method === 'GET' ? '' : ' Whether Exact made the change is not known: read the record before trying again.';
    if (isTimeoutError(error)) {
      return new Error(this.redactor.redact(`Exact Online API request timed out after ${this.timeoutMs} ms (${method}).${unsure}`));
    }
    // Only a system error code (ECONNREFUSED, ENOTFOUND, ...) from the cause, never its message.
    const code = (error instanceof Error ? (error.cause as { code?: unknown } | undefined)?.code : undefined) ?? undefined;
    const shown = typeof code === 'string' && SHOWN_NETWORK_CODES.has(code) ? ` (${code})` : '';
    return new Error(this.redactor.redact(`Network error calling the Exact Online API (${method})${shown}.${unsure}`), { cause: error });
  }
}

/** A header holding a whole number, or undefined. */
function headerInteger(headers: Headers, name: string): number | undefined {
  const value = headers.get(name)?.trim();
  return value && /^\d{1,16}$/.test(value) ? Number(value) : undefined;
}

/** On a 429: which of Exact's limits its counters say was reached. */
function limitReached(headers: Headers): 'minute' | 'day' | undefined {
  if (headerInteger(headers, 'x-ratelimit-remaining') === 0) return 'day';
  if (headerInteger(headers, 'x-ratelimit-minutely-remaining') === 0) return 'minute';
  return undefined;
}

/** How long to wait on a 429 or 5xx: Retry-After, else the minute counter's reset when it is within the minute. */
function retryAfterMs(headers: Headers, now: number): number | undefined {
  const given = parseRetryAfterMs(headers.get('retry-after'));
  if (given !== undefined) return given;
  const reset = headerInteger(headers, 'x-ratelimit-minutely-reset');
  return reset !== undefined && reset > now && reset <= now + 60_000 ? reset - now : undefined;
}

/** Option value if given (validated), else the environment variable (if any), else the default. */
function intOption(
  optionName: string,
  value: number | undefined,
  envName: string | undefined,
  fallback: number,
  min: number,
  max: number,
): number {
  if (value !== undefined) {
    if (!Number.isSafeInteger(value) || value < min || value > max) {
      // The value is not quoted: an option may hold a secret put there by mistake.
      throw new ConfigError(`${optionName} must be an integer between ${min} and ${max}.`);
    }
    return value;
  }
  return envName ? readEnvInteger(envName, fallback, { min, max }) : fallback;
}

class Semaphore {
  private active = 0;
  private readonly waiters: Array<() => void> = [];

  constructor(private readonly limit: number) {}

  async acquire(): Promise<() => void> {
    if (this.active >= this.limit) {
      await new Promise<void>(resolve => this.waiters.push(resolve));
    } else {
      this.active += 1;
    }
    let released = false;
    return () => {
      if (released) {
        return;
      }
      released = true;
      const next = this.waiters.shift();
      if (next) {
        next(); // hand the slot over directly
      } else {
        this.active -= 1;
      }
    };
  }
}

function isRedirect(status: number): boolean {
  return status >= 300 && status < 400;
}

/** The redirect's Location is the vendor's text and is never quoted; only the status and our own request. */
function redirectRefusedMessage(response: Response, method: HttpMethod): string {
  return (
    `Exact Online API responded with a redirect (HTTP ${response.status}) for ${method}; ` +
    'redirects are not followed. Check EXACT_REGION, EXACT_BASE_URL and EXACT_TOKEN_URL.'
  );
}

function isTimeoutError(error: unknown): boolean {
  return error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError');
}

/** fetch reports connection failures as TypeError with a coded cause; only those are retried. */
function isTransientNetworkError(error: unknown): boolean {
  if (!(error instanceof TypeError)) {
    return false;
  }
  return causeCodes(error.cause).some(code => TRANSIENT_NETWORK_CODES.has(code));
}

/**
 * A connection that failed before anything was sent (refused, or the name not
 * found): the only failures after which the token request is sent again.
 */
function isNotSentError(error: unknown): boolean {
  if (!(error instanceof TypeError)) {
    return false;
  }
  const codes = causeCodes(error.cause);
  return codes.length > 0 && codes.every(code => NOT_SENT_NETWORK_CODES.has(code));
}

function causeCodes(cause: unknown, depth = 0): string[] {
  if (typeof cause !== 'object' || cause === null || depth > 3) {
    return [];
  }
  const codes: string[] = [];
  const { code, errors, cause: inner } = cause as { code?: unknown; errors?: unknown; cause?: unknown };
  if (typeof code === 'string') {
    codes.push(code);
  }
  if (Array.isArray(errors)) {
    for (const entry of errors) {
      codes.push(...causeCodes(entry, depth + 1));
    }
  }
  codes.push(...causeCodes(inner, depth + 1));
  return codes;
}

/** Read at most `limit` bytes of the body; cancels the rest and reports whether it was longer. */
async function readUpTo(response: Response, limit: number): Promise<{ bytes: Uint8Array; exceeded: boolean }> {
  if (!response.body) {
    return { bytes: new Uint8Array(0), exceeded: false };
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let exceeded = false;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) {
      break;
    }
    if (total + value.byteLength > limit) {
      chunks.push(value.subarray(0, limit - total));
      total = limit;
      exceeded = true;
      await reader.cancel().catch(() => undefined);
      break;
    }
    chunks.push(value);
    total += value.byteLength;
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { bytes, exceeded };
}

async function discardBody(response: Response): Promise<void> {
  try {
    await response.body?.cancel();
  } catch {
    // ignore
  }
}

/** Successful bodies are read up to maxBytes; a larger response is an error, not a truncated result. */
async function readResponseBody(response: Response, maxBytes: number): Promise<unknown> {
  const declared = Number(response.headers.get('content-length') ?? 0);
  if (Number.isFinite(declared) && declared > maxBytes) {
    await discardBody(response);
    throw new Error(`Exact Online API response of ${declared} bytes exceeds the ${maxBytes} byte limit (EXACT_MAX_RESPONSE_BYTES).`);
  }
  let read: { bytes: Uint8Array; exceeded: boolean };
  try {
    read = await readUpTo(response, maxBytes);
  } catch (error) {
    // A timeout or a dropped connection goes on to execute(), which reports it as a transport error. Anything else
    // thrown while reading the body is replaced by a fixed text: its message is not ours.
    if (isTimeoutError(error) || isTransientNetworkError(error)) {
      throw error;
    }
    throw new Error('The Exact Online API response could not be read.');
  }
  const { bytes, exceeded } = read;
  if (exceeded) {
    throw new Error(`Exact Online API response exceeds the ${maxBytes} byte limit (EXACT_MAX_RESPONSE_BYTES).`);
  }
  const text = new TextDecoder().decode(bytes);
  if (!text) {
    return null;
  }
  const contentType = response.headers.get('content-type') ?? '';
  if (!contentType.includes('application/json')) {
    return text;
  }
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return text;
  }
}

function trimTrailingSlash(value: string): string {
  let end = value.length;
  while (end > 0 && value[end - 1] === '/') {
    end -= 1;
  }
  return value.slice(0, end);
}

/**
 * A URL a token may be sent to: https on exactly `host` (the region's Exact
 * Online site), no credentials, query or fragment. Loopback http is allowed
 * for local mocks; another host only with allowCustomHost. The value is
 * never quoted: it is configuration.
 */
function assertSafeUrl(value: string, host: string, name: string, allowCustomHost: boolean): void {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new ConfigError(`${name} is not a valid URL.`);
  }
  if (parsed.username || parsed.password || value.includes('?') || value.includes('#')) {
    throw new ConfigError(`${name} must not contain credentials, a query string or a fragment.`);
  }
  if (isLocalHost(parsed.hostname) && (parsed.protocol === 'http:' || parsed.protocol === 'https:')) return;
  if (parsed.protocol !== 'https:') {
    throw new ConfigError(`Refusing to send a token over a scheme other than https://. ${name} must use https://.`);
  }
  if (parsed.hostname.toLowerCase() === host || allowCustomHost) return;
  throw new ConfigError(
    `Refusing to send a token to that host: ${name} must be on the Exact Online site of EXACT_REGION. Set EXACT_ALLOW_CUSTOM_BASE_URL=true to allow another host.`,
  );
}

function isLocalHost(hostname: string): boolean {
  return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '::1' || hostname === '[::1]';
}
