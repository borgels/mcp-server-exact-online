import { createServer as createHttpServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { API_KEY_HEADER, ExactClient, ExactTokenError, type ExactClientOptions } from '../src/exact/client.js';
import { accessTokenFor, CLIENT_ID, CLIENT_SECRET, DIVISION, TOKEN_URL, rotatedFor, g, withToken } from './helpers.js';
import { ExactHttpError, parseRetryAfterMs, redactSecrets, SecretRedactor } from '../src/errors.js';
import { USER_AGENT } from '../src/version.js';

const originalEnv = { ...process.env };

afterEach(() => {
  process.env = { ...originalEnv };
});

const BASE = 'https://start.exactonline.nl';

/**
 * A client in the shape the error, retry and redirect tests were written in
 * (`accessToken`): the key becomes the refresh token, and the fetch answers
 * the token endpoint itself, so the test's stub sees only API requests.
 */
function pc(options: Record<string, unknown> & { accessToken?: string }) {
  const { accessToken, fetchImpl, ...rest } = options;
  return new ExactClient({
    division: DIVISION,
    clientId: CLIENT_ID,
    clientSecret: CLIENT_SECRET,
    refreshToken: accessToken,
    fetchImpl: withToken(fetchImpl ?? fetch),
    ...rest,
  } as ExactClientOptions);
}

type Handler = (url: string, init?: RequestInit) => Response | unknown | Promise<Response | unknown>;

function makeFetch(handler: Handler) {
  return vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const result = await handler(String(input), init);
    if (result instanceof Response) {
      return result;
    }
    return new Response(JSON.stringify(result), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  }) as unknown as typeof fetch & ReturnType<typeof vi.fn>;
}

function jsonResponse(body: unknown, status: number, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

function headersOf(init?: RequestInit): Record<string, string> {
  return (init?.headers ?? {}) as Record<string, string>;
}

const noSleep = vi.fn(async (_ms: number) => undefined);

function makeClient(fetchImpl: typeof fetch, extra: Partial<ConstructorParameters<typeof ExactClient>[0]> = {}) {
  return pc({ accessToken: 'k', baseUrl: BASE, fetchImpl, sleep: noSleep, ...extra });
}

const P = '/logistics/Items';
const KEYED = (path: string, id: string) => `${path}(guid'${id}')`;

describe('ExactClient', () => {
  it('sends the access token as Bearer with the User-Agent, in the division, and never follows redirects', async () => {
    let seenUrl = '';
    let seenInit: RequestInit | undefined;
    const fetchImpl = makeFetch((url, init) => {
      seenUrl = url;
      seenInit = init;
      return { d: { results: [] } };
    });

    await pc({ accessToken: 'refresh-token-0001', baseUrl: `${BASE}/`, fetchImpl }).get(P, { $filter: "Code eq 'A B'", $top: 60 });

    expect(seenUrl).toBe(`${BASE}/api/v1/${DIVISION}${P}?$filter=Code%20eq%20'A%20B'&$top=60`);
    expect(headersOf(seenInit)[API_KEY_HEADER]).toBe(`Bearer ${accessTokenFor('refresh-token-0001')}`);
    expect(headersOf(seenInit)['User-Agent']).toBe(USER_AGENT);
    expect(headersOf(seenInit).Accept).toBe('application/json');
    expect(JSON.stringify(seenInit)).not.toContain('refresh-token-0001');
    expect(seenInit?.redirect).toBe('manual');
  });

  it('refuses a path that is not one of the API, or a query name that is not OData', async () => {
    const fetchImpl = makeFetch(() => ({}));
    const client = makeClient(fetchImpl);
    for (const path of ['/x', '../current/Me', '/crm/Accounts/../../1', `/crm/Accounts(guid'1')`, 'crm/Accounts', '/a/b/c/d']) {
      await expect(client.get(path), path).rejects.toThrow('Refused');
    }
    await expect(client.get(P, { 'a&b': 'x' })).rejects.toThrow('Refused');
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('reads the signed-in user outside the division only through me()', async () => {
    const fetchImpl = makeFetch(() => ({ d: { results: [{ CurrentDivision: 1 }] } }));
    await makeClient(fetchImpl).me({ $select: 'CurrentDivision' });
    expect(String(fetchImpl.mock.calls[0]?.[0])).toBe(`${BASE}/api/v1/current/Me?$select=CurrentDivision`);
  });

  it('throws before sending anything when a credential or the division is missing, and uses the region’s site by default', async () => {
    const fetchImpl = makeFetch(() => ({}));
    for (const name of Object.keys(process.env)) if (name.startsWith('EXACT_')) delete process.env[name];
    const full = { division: DIVISION, clientId: CLIENT_ID, clientSecret: CLIENT_SECRET, refreshToken: 'k', fetchImpl };

    await expect(new ExactClient({ ...full, clientId: undefined }).get(P)).rejects.toThrow('EXACT_CLIENT_ID');
    await expect(new ExactClient({ ...full, clientSecret: undefined }).get(P)).rejects.toThrow('EXACT_CLIENT_SECRET');
    await expect(new ExactClient({ ...full, refreshToken: undefined }).get(P)).rejects.toThrow('EXACT_REFRESH_TOKEN');
    await expect(new ExactClient({ ...full, division: undefined }).get(P)).rejects.toThrow('EXACT_DIVISION');
    await expect(new ExactClient({ ...full, division: '12/../1' }).get(P)).rejects.toThrow('EXACT_DIVISION');
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(new ExactClient(full).baseUrl).toBe('https://start.exactonline.nl');
    expect(new ExactClient({ ...full, region: 'be' }).baseUrl).toBe('https://start.exactonline.be');
    expect(new ExactClient({ ...full, region: 'uk' }).baseUrl).toBe('https://start.exactonline.co.uk');
    expect(() => new ExactClient({ ...full, region: 'dk' as never })).toThrow('EXACT_REGION');
  });

  it('pins the tokens to the region’s Exact Online site', () => {
    delete process.env.EXACT_ALLOW_CUSTOM_BASE_URL;
    expect(() => pc({ accessToken: 'k', baseUrl: 'https://start.exactonline.nl' })).not.toThrow();
    expect(() => pc({ accessToken: 'k', region: 'de', baseUrl: 'https://start.exactonline.de' })).not.toThrow();
    expect(() => pc({ accessToken: 'k', baseUrl: 'https://start.exactonline.de' })).toThrow(/must be on/);
    expect(() => pc({ accessToken: 'k', baseUrl: 'https://start.exactonline.nl.evil.test' })).toThrow(/must be on/);
    expect(() => pc({ accessToken: 'k', baseUrl: 'https://evil.test' })).toThrow(/must be on/);
    expect(() => pc({ accessToken: 'k', tokenUrl: 'https://start.exactonline.nl.evil.test/api/oauth2/token' })).toThrow(/must be on/);
    expect(() => pc({ accessToken: 'k', tokenUrl: 'https://evil.test/api/oauth2/token' })).toThrow(/must be on/);
  });

  it('sends only the writes on its fixed list: never the chart of accounts, VAT codes, bank accounts, payments, users or a stray DELETE', async () => {
    const fetchImpl = makeFetch(() => jsonResponse({ d: {} }, 200));
    const client = makeClient(fetchImpl);
    await expect(client.post('/financial/GLAccounts', {})).rejects.toThrow('Refused');
    await expect(client.put(KEYED('/financial/GLAccounts', g(1)), {})).rejects.toThrow('Refused');
    await expect(client.post('/vat/VATCodes', {})).rejects.toThrow('Refused');
    await expect(client.post('/financial/Journals', {})).rejects.toThrow('Refused');
    await expect(client.post('/crm/BankAccounts', {})).rejects.toThrow('Refused');
    await expect(client.put(KEYED('/cashflow/Payments', g(1)), {})).rejects.toThrow('Refused');
    await expect(client.post('/cashflow/ProcessPayments', {})).rejects.toThrow('Refused');
    await expect(client.post('/cashflow/DirectDebitMandates', {})).rejects.toThrow('Refused');
    await expect(client.post('/users/Users', {})).rejects.toThrow('Refused');
    await expect(client.delete(KEYED('/crm/Accounts', g(1)))).rejects.toThrow('Refused');
    await expect(client.delete(KEYED('/generaljournalentry/GeneralJournalEntries', g(1)))).rejects.toThrow('Refused');
    await expect(client.delete(KEYED('/salesentry/SalesEntries', g(1)))).rejects.toThrow('Refused');
    await expect(client.delete(KEYED('/system/Divisions', g(1)))).rejects.toThrow('Refused');
    await expect(client.put('/crm/Accounts', {})).rejects.toThrow('Refused');
    expect(fetchImpl).not.toHaveBeenCalled();
    await expect(client.post('/crm/Accounts', {})).resolves.toEqual({ d: {} });
    await expect(client.put(KEYED('/salesinvoice/SalesInvoices', g(7)), {})).resolves.toEqual({ d: {} });
    await expect(client.delete(KEYED('/salesinvoice/SalesInvoices', g(7)))).resolves.toEqual({ d: {} });
    await expect(client.post('/salesinvoice/PrintedSalesInvoices', {})).resolves.toEqual({ d: {} });
    await expect(client.delete(KEYED('/project/TimeTransactions', g(7)))).resolves.toEqual({ d: {} });
  });

  it('never sends bank details or a division, at any depth of a write body', async () => {
    const fetchImpl = makeFetch(() => jsonResponse({ d: {} }, 200));
    const client = makeClient(fetchImpl);
    await expect(client.post('/crm/Accounts', { Name: 'x', BankAccounts: [{ BankAccount: 'NL00' }] })).rejects.toThrow('bank details');
    await expect(client.post('/crm/Accounts', { Name: 'x', Extra: { IBAN: 'NL00' } })).rejects.toThrow('bank details');
    await expect(client.post('/crm/Contacts', { Name: 'x', BICCode: 'X' })).rejects.toThrow('bank details');
    await expect(client.post('/crm/Accounts', { Name: 'x', Division: 1 })).rejects.toThrow('division');
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('asks Exact to answer a create with the record it made', async () => {
    const fetchImpl = makeFetch(() => jsonResponse({ d: { ID: g(1) } }, 201));
    await makeClient(fetchImpl).post('/crm/Accounts', { Name: 'x' });
    expect(headersOf(fetchImpl.mock.calls[0]?.[1]).Prefer).toBe('return=representation');
  });

  it('never sends a change again: not after a 429, a 5xx or a network error', async () => {
    const throttled = makeFetch(() => jsonResponse({}, 429, { 'retry-after': '0' }));
    await expect(makeClient(throttled).post('/crm/Accounts', {})).rejects.toThrow('HTTP 429');
    expect(throttled).toHaveBeenCalledTimes(1);
    const failing = makeFetch(() => jsonResponse({}, 503));
    await expect(makeClient(failing).post('/crm/Accounts', {})).rejects.toThrow('HTTP 503');
    expect(failing).toHaveBeenCalledTimes(1);
    const offline = vi.fn(async () => {
      throw new TypeError('fetch failed', { cause: { code: 'ECONNRESET' } });
    });
    await expect(makeClient(withToken(offline) as typeof fetch).post('/crm/Accounts', {})).rejects.toThrow(/Network error.*not known/);
    expect(offline).toHaveBeenCalledTimes(1);
  });

  it('does not wait out the day limit, says which limit was reached, and sends nothing more that day', async () => {
    let now = 1_000_000;
    const fetchImpl = makeFetch(() =>
      jsonResponse({}, 429, { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(now + 3_600_000) }),
    );
    const client = makeClient(fetchImpl, { now: () => now });
    const error = (await client.get(P).catch((e: unknown) => e)) as ExactHttpError;
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(error.rateLimit).toBe('day');
    expect(error.message).toContain('calls a day');
    await expect(client.get(P)).rejects.toThrow('5,000 calls a day');
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    now += 3_600_001;
    await expect(client.get(P)).rejects.toBeInstanceOf(ExactHttpError);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it('keeps to the limit of calls a minute, its own count and Exact’s', async () => {
    let now = 1_000_000;
    const fetchImpl = makeFetch(() => ({ d: { results: [] } }));
    const client = makeClient(fetchImpl, { maxCallsPerMinute: 2, now: () => now, retryBudgetMs: 0 });
    await client.get(P);
    await client.get(P);
    await expect(client.get(P)).rejects.toThrow('60 calls a minute');
    now += 60_001;
    await expect(client.get(P)).resolves.toEqual({ d: { results: [] } });

    const used = makeFetch(() =>
      jsonResponse({ d: { results: [] } }, 200, { 'x-ratelimit-minutely-remaining': '0', 'x-ratelimit-minutely-reset': String(now + 30_000) }),
    );
    const other = makeClient(used, { now: () => now, retryBudgetMs: 0 });
    await other.get(P);
    await expect(other.get(P)).rejects.toThrow('60 calls a minute');
    expect(used).toHaveBeenCalledTimes(1);
  });

  it('waits for the minute to reset when that fits in the budget', async () => {
    let now = 1_000_000;
    const sleep = vi.fn(async (ms: number) => {
      now += ms;
    });
    const used = makeFetch(() =>
      jsonResponse({ d: { results: [] } }, 200, { 'x-ratelimit-minutely-remaining': '0', 'x-ratelimit-minutely-reset': String(now + 2_000) }),
    );
    const client = makeClient(used, { now: () => now, sleep });
    await client.get(P);
    await client.get(P);
    expect(sleep).toHaveBeenCalledWith(2_000);
  });

  it('refuses a change larger than 10 MB before sending it', async () => {
    const fetchImpl = makeFetch(() => ({}));
    await expect(makeClient(fetchImpl).post('/documents/DocumentAttachments', { Attachment: 'x'.repeat(10 * 1024 * 1024 + 1) })).rejects.toThrow(
      'at most',
    );
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('refuses unsafe base URLs without echoing credentials', () => {
    expect(() => pc({ accessToken: 'k', baseUrl: 'http://api.vendor.test' })).toThrow('https://');
    expect(() => pc({ accessToken: 'k', baseUrl: 'not a url' })).toThrow('not a valid URL');
    expect(() => pc({ accessToken: 'k', baseUrl: 'http://127.0.0.1:8080/api' })).not.toThrow();
    expect(() => pc({ accessToken: 'k', baseUrl: 'http://localhost:8080/api' })).not.toThrow();
    expect(() => pc({ accessToken: 'k', baseUrl: 'http://[::1]:8080/api' })).not.toThrow();

    for (const baseUrl of ['https://user:hunter2@api.vendor.test/v1', 'https://start.exactonline.nl?x=1', 'https://start.exactonline.nl#frag']) {
      let message = '';
      try {
        pc({ accessToken: 'k', baseUrl });
      } catch (error) {
        message = (error as Error).message;
      }
      expect(message).toContain('credentials, a query string or a fragment');
      expect(message).not.toContain('hunter2');
    }
  });

  it('validates numeric environment variables and options instead of producing NaN', () => {
    process.env.EXACT_TIMEOUT_MS = '30s';
    expect(() => pc({ accessToken: 'k' })).toThrow('EXACT_TIMEOUT_MS');
    process.env.EXACT_TIMEOUT_MS = '3000000000';
    expect(() => pc({ accessToken: 'k' })).toThrow('EXACT_TIMEOUT_MS');
    delete process.env.EXACT_TIMEOUT_MS;
    process.env.EXACT_MAX_CALLS_PER_MINUTE = '61';
    expect(() => pc({ accessToken: 'k' })).toThrow('EXACT_MAX_CALLS_PER_MINUTE');
    delete process.env.EXACT_MAX_CALLS_PER_MINUTE;
    process.env.EXACT_MAX_RESPONSE_BYTES = '10MB';
    expect(() => pc({ accessToken: 'k' })).toThrow('EXACT_MAX_RESPONSE_BYTES');
    delete process.env.EXACT_MAX_RESPONSE_BYTES;
    process.env.EXACT_ALLOW_CUSTOM_BASE_URL = 'perhaps';
    expect(() => pc({ accessToken: 'k', baseUrl: BASE })).toThrow('EXACT_ALLOW_CUSTOM_BASE_URL');
    delete process.env.EXACT_ALLOW_CUSTOM_BASE_URL;

    expect(() => pc({ accessToken: 'k', maxCallsPerMinute: 0 })).toThrow('maxCallsPerMinute');
    expect(() => pc({ accessToken: 'k', maxCallsPerMinute: Number.NaN })).toThrow('maxCallsPerMinute');
    expect(() => pc({ accessToken: 'k', timeoutMs: 2 ** 31 })).toThrow('timeoutMs');
    expect(() => pc({ accessToken: 'k', maxAttempts: 0 })).toThrow('maxAttempts');
  });
});

describe('error handling', () => {
  it('gives the status and our own hint, never the vendor body or code', async () => {
    const fetchImpl = makeFetch(() => jsonResponse({ code: 'invalid_key', message: 'Unrecognized key' }, 401));
    const error = await makeClient(fetchImpl).get(P).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(ExactHttpError);
    expect((error as ExactHttpError).status).toBe(401);
    expect((error as Error).message).toContain('HTTP 401');
    expect((error as Error).message).toContain('connects it to the app again');
    expect((error as Error).message).not.toContain('Unrecognized key');
    expect((error as Error).message).not.toContain('invalid_key');
  });

  it('never puts an error body in the error', async () => {
    const html = `<html>${'x'.repeat(5000)}</html>`;
    const fetchImpl = makeFetch(() => new Response(html, { status: 502, headers: { 'content-type': 'text/html' } }));
    const error = (await makeClient(fetchImpl, { maxAttempts: 1 })
      .get(P)
      .catch((e: unknown) => e)) as ExactHttpError;
    expect(error.message).toBe('Exact API request failed with HTTP 502');
  });

  it('reads at most 64 KB of an error body', async () => {
    let pulled = 0;
    const fetchImpl = makeFetch(
      () =>
        new Response(
          new ReadableStream<Uint8Array>({
            pull(controller) {
              pulled += 1;
              controller.enqueue(new TextEncoder().encode('e'.repeat(16 * 1024)));
            },
          }),
          { status: 500, headers: { 'content-type': 'text/html' } },
        ),
    );
    const error = (await makeClient(fetchImpl)
      .get(P)
      .catch((e: unknown) => e)) as ExactHttpError;
    expect(error).toBeInstanceOf(ExactHttpError);
    expect(pulled).toBeLessThan(10);
    expect(error.message.length).toBeLessThan(700);
  });

  it('redacts the configured access token wherever it appears, before truncating', async () => {
    const accessToken = 'live-key-0123456789abcdef'; // gitleaks:allow (a test value, not a key)
    const respond = (body: string, type = 'text/plain') =>
      pc({
        accessToken,
        baseUrl: BASE,
        fetchImpl: makeFetch(() => new Response(body, { status: 400, headers: { 'content-type': type } })),
      });

    const echoed = (await respond(`proxy error: ${accessToken} and ${encodeURIComponent(accessToken)}`)
      .get(P)
      .catch((e: unknown) => e)) as ExactHttpError;
    expect(echoed.message).not.toContain(accessToken);
    expect(echoed.message).not.toContain('proxy error');

    const boundary = (await respond(`${'x'.repeat(490)}${accessToken}`)
      .get(P)
      .catch((e: unknown) => e)) as ExactHttpError;
    expect(boundary.message).not.toContain(accessToken.slice(0, 6));

    const nested = (await respond(JSON.stringify({ message: 'bad', nested: { echo: accessToken } }), 'application/json')
      .get(P)
      .catch((e: unknown) => e)) as ExactHttpError;
    expect(JSON.stringify(nested)).not.toContain(accessToken);

    expect(redactSecrets('X-API-KEY: abc123')).not.toContain('abc123');
    expect(redactSecrets('Authorization: Bearer abc123')).not.toContain('abc123');
    expect(redactSecrets('EXACT_ACCESS_TOKEN=abc123')).not.toContain('abc123');
  });

  it('redacts the configured key header by name', () => {
    const redactor = new SecretRedactor().addHeader('X-Vendor-Token').addHeader(API_KEY_HEADER);
    const redactSecrets = (text: string) => redactor.redact(text);
    expect(redactSecrets('sent x-vendor-token: abc123, ok')).toBe('sent x-vendor-token: ‹redacted›, ok');
    expect(redactSecrets(`${API_KEY_HEADER}: abc123`)).not.toContain('abc123');
    for (const text of [
      '{"X-Vendor-Token":"abc123"}',
      "{'x-vendor-token': 'abc123'}",
      'x-vendor-token=abc123',
      `{"${API_KEY_HEADER}": "abc123"}`,
      '{"authorization":"Bearer abc123"}',
      'authorization=abc123',
      'x-api-key=abc123:def',
      'X-Vendor-Token=abc123=def',
      'authorization=abc123:pass',
      'Authorization: Basic abc123',
      'Authorization: Token abc123',
      '"Authorization": "Digest abc123"',
    ]) {
      expect(redactSecrets(text), text).not.toContain('abc123');
    }
  });

  it('keeps query strings out of error URLs', async () => {
    const fetchImpl = makeFetch(() => jsonResponse({}, 400));
    const error = (await makeClient(fetchImpl)
      .get('/crm/Contacts', { $filter: 'secret-cursor' })
      .catch((e: unknown) => e)) as ExactHttpError;
    expect(error.url).toBe(`${BASE}/api/v1/${DIVISION}/crm/Contacts`);
    expect(error.message).not.toContain('secret-cursor');
  });

  it('parses Retry-After as seconds or an HTTP date', async () => {
    const now = Date.parse('2026-01-01T00:00:00Z');
    expect(parseRetryAfterMs('5', now)).toBe(5000);
    expect(parseRetryAfterMs('Thu, 01 Jan 2026 00:00:10 GMT', now)).toBe(10_000);
    for (const value of ['0', 'Wed, 31 Dec 2025 23:59:00 GMT', 'soon', '1.5', '-1', '+5', '']) {
      expect(parseRetryAfterMs(value, now)).toBeUndefined();
    }
    expect(parseRetryAfterMs(null, now)).toBeUndefined();
  });

  it('names only the system error code of a network error, never its message', async () => {
    const fetchImpl = makeFetch(() => {
      throw new TypeError('fetch failed somewhere odd', {
        cause: Object.assign(new Error('getaddrinfo ENOTFOUND api.vendor.test'), { code: 'ENOTFOUND' }),
      });
    });
    const message = await makeClient(fetchImpl, { maxAttempts: 1 })
      .get(P)
      .catch((e: Error) => e.message);
    expect(message).toMatch(/Network error calling the Exact Online API \(GET\) \(ENOTFOUND\)\./);
    expect(message).not.toMatch(/odd|getaddrinfo/);
  });

  it('reports timeouts clearly', async () => {
    const fetchImpl = makeFetch(
      () =>
        new Response(
          new ReadableStream<Uint8Array>({
            pull(controller) {
              controller.error(new DOMException('The operation was aborted due to timeout', 'TimeoutError'));
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
    );
    await expect(makeClient(fetchImpl).get(P, { $skiptoken: 'c' })).rejects.toThrow(
      /timed out after \d+ ms \(GET\)/,
    );
  });

  it('caps successful response bodies', async () => {
    const big = makeFetch(
      () => new Response('x'.repeat(100), { status: 200, headers: { 'content-type': 'text/plain' } }),
    );
    await expect(makeClient(big, { maxResponseBytes: 10 }).get(P)).rejects.toThrow('exceeds the 10 byte limit');
    await expect(makeClient(big, { maxResponseBytes: 1000 }).get(P)).resolves.toBe('x'.repeat(100));
  });
});

describe('redirects', () => {
  it('never follows redirects and names the target without its query', async () => {
    const fetchImpl = makeFetch(
      () => new Response(null, { status: 302, headers: { location: 'https://other.vendor.test/v1/items?t=1' } }),
    );
    const message = await makeClient(fetchImpl)
      .get('/crm/Contacts')
      .catch((e: Error) => e.message);
    expect(message).toContain('redirect (HTTP 302) for GET');
    expect(message).toContain('EXACT_BASE_URL');
    // The Location is the vendor's text: never quoted.
    expect(message).not.toContain('other.vendor.test');
    await expect(makeClient(fetchImpl).post('/crm/Contacts', {})).rejects.toThrow(/redirect/);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(fetchImpl.mock.calls.every(([url]) => !String(url).includes('other.vendor.test'))).toBe(true);
  });
});

describe('retries and concurrency', () => {
  it('retries idempotent GETs on 429/502/503/504 honouring Retry-After', async () => {
    const statuses = [503, 429];
    const fetchImpl = makeFetch(() => {
      const status = statuses.shift();
      if (status === 429) {
        return jsonResponse({}, 429, { 'retry-after': '2' });
      }
      if (status) {
        return jsonResponse({}, status);
      }
      return { ok: true };
    });
    const sleep = vi.fn(async (_ms: number) => undefined);
    const client = makeClient(fetchImpl, { sleep, retryBaseDelayMs: 10 });

    await expect(client.get(P)).resolves.toEqual({ ok: true });
    expect(fetchImpl).toHaveBeenCalledTimes(3);
    expect(sleep).toHaveBeenCalledTimes(2);
    expect(sleep.mock.calls[1]).toEqual([2000]);
  });

  it('does not wait for a Retry-After beyond the retry budget and surfaces it', async () => {
    const fetchImpl = makeFetch(() => jsonResponse({}, 503, { 'retry-after': '3600' }));
    const sleep = vi.fn(async (_ms: number) => undefined);
    const error = (await makeClient(fetchImpl, { sleep })
      .get(P)
      .catch((e: unknown) => e)) as ExactHttpError;

    expect(error).toBeInstanceOf(ExactHttpError);
    expect(error.message).toContain('retry-after=3600s');
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(sleep).not.toHaveBeenCalled();
  });

  it('retries GETs on transient network errors only', async () => {
    let calls = 0;
    const fetchImpl = makeFetch(() => {
      calls += 1;
      if (calls === 1) {
        throw new TypeError('fetch failed', { cause: Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }) });
      }
      return { ok: true };
    });
    await expect(makeClient(fetchImpl).get(P)).resolves.toEqual({ ok: true });
    expect(calls).toBe(2);

    const permanent = makeFetch(() => {
      throw new TypeError('Headers.append: invalid header value');
    });
    await expect(makeClient(permanent).get(P)).rejects.toThrow('Network error');
    expect(permanent).toHaveBeenCalledTimes(1);
  });

  it('never retries POST or PUT', async () => {
    const fetchImpl = makeFetch(() => jsonResponse({}, 503));
    const client = makeClient(fetchImpl);
    await expect(client.post('/crm/Contacts', {})).rejects.toBeInstanceOf(ExactHttpError);
    await expect(client.put(KEYED('/crm/Contacts', g(7)), {})).rejects.toBeInstanceOf(ExactHttpError);
    expect(fetchImpl).toHaveBeenCalledTimes(2);

    const failing = makeFetch(() => {
      throw new TypeError('fetch failed', { cause: Object.assign(new Error('reset'), { code: 'ECONNRESET' }) });
    });
    await expect(makeClient(failing).post('/crm/Contacts', {})).rejects.toThrow('Network error');
    expect(failing).toHaveBeenCalledTimes(1);
  });

  it('releases the concurrency slot after failures', async () => {
    let calls = 0;
    const fetchImpl = makeFetch(() => {
      calls += 1;
      if (calls === 1) {
        throw new DOMException('timeout', 'TimeoutError');
      }
      if (calls === 2) {
        return jsonResponse({}, 500);
      }
      return { ok: true };
    });
    const client = makeClient(fetchImpl);
    await expect(client.get(P)).rejects.toThrow('timed out');
    await expect(client.get(P)).rejects.toBeInstanceOf(ExactHttpError);
    await expect(client.get(P)).resolves.toEqual({ ok: true });
  });

  it('sends one request at a time per client, as Exact allows no parallel calls', async () => {
    let inFlight = 0;
    let peak = 0;
    const fetchImpl = makeFetch(async () => {
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      await new Promise(resolve => setTimeout(resolve, 5));
      inFlight -= 1;
      return { ok: true };
    });
    const client = makeClient(fetchImpl);

    await Promise.all(Array.from({ length: 8 }, () => client.get(P)));
    expect(fetchImpl).toHaveBeenCalledTimes(8);
    expect(peak).toBe(1);
  });
});

describe('against a local upstream (real sockets)', () => {
  let upstream: Server | undefined;

  afterEach(async () => {
    await new Promise<void>(resolve => (upstream ? upstream.close(() => resolve()) : resolve()));
    upstream = undefined;
  });

  async function startUpstream(handler: Parameters<typeof createHttpServer>[1]): Promise<string> {
    upstream = createHttpServer(handler);
    await new Promise<void>(resolve => upstream?.listen(0, '127.0.0.1', resolve));
    return `http://127.0.0.1:${(upstream.address() as AddressInfo).port}/v1`;
  }

  it('sends the key, refuses a redirect and does not contact the redirect target', async () => {
    const seen: Array<{ url?: string; key?: string }> = [];
    const base = await startUpstream((req, res) => {
      if (req.url === '/v1/api/oauth2/token') {
        res
          .writeHead(200, { 'content-type': 'application/json' })
          .end(JSON.stringify({ access_token: accessTokenFor('local-key-123456'), expires_in: '600' }));
        return;
      }
      seen.push({ url: req.url, key: req.headers[API_KEY_HEADER.toLowerCase()] as string | undefined });
      if (req.url === `/v1/api/v1/${DIVISION}/crm/Contacts`) {
        res.writeHead(200, { 'content-type': 'application/json' }).end('{"id":"1"}');
        return;
      }
      res.writeHead(302, { location: `${base}/api/v1/${DIVISION}/crm/Contacts` }).end();
    });
    const client = pc({ accessToken: 'local-key-123456', baseUrl: base });

    await expect(client.get('/crm/Contacts')).resolves.toEqual({ id: '1' });
    await expect(client.get('/crm/Moved')).rejects.toThrow('redirects are not followed');
    expect(seen).toEqual([
      { url: `/v1/api/v1/${DIVISION}/crm/Contacts`, key: `Bearer ${accessTokenFor('local-key-123456')}` },
      { url: `/v1/api/v1/${DIVISION}/crm/Moved`, key: `Bearer ${accessTokenFor('local-key-123456')}` },
    ]);
  });

  it('times out a stalled upstream', async () => {
    const base = await startUpstream(() => {
      // never answers
    });
    const client = pc({ accessToken: 'k', baseUrl: base, timeoutMs: 100, maxAttempts: 1 });
    await expect(client.get('/crm/Slow')).rejects.toThrow(/timed out after 100 ms/);
    upstream?.closeAllConnections();
  });
});

describe('OAuth with the refresh token', () => {
  const REFRESH = 'refresh-token-0123456789'; // gitleaks:allow (a test value, not a token)
  const tokenAnswer = (access: string, extra: Record<string, unknown> = {}) =>
    jsonResponse({ access_token: access, expires_in: 3600, token_type: 'Bearer', ...extra }, 200);

  /** A fetch that answers the token endpoint from `tokens` in turn and the API from `api`. */
  function oauthFetch(tokens: Array<() => Response>, api: Handler = () => ({ data: [] })) {
    const tokenCalls: Array<{ url: string; init?: RequestInit }> = [];
    const apiCalls: Array<{ url: string; auth?: string }> = [];
    const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url === TOKEN_URL) {
        tokenCalls.push({ url, init });
        const next = tokens[Math.min(tokenCalls.length - 1, tokens.length - 1)];
        return next ? next() : jsonResponse({}, 500);
      }
      apiCalls.push({ url, auth: headersOf(init)[API_KEY_HEADER] });
      const result = await api(url, init);
      return result instanceof Response ? result : jsonResponse(result, 200);
    }) as unknown as typeof fetch;
    return { fetchImpl, tokenCalls, apiCalls };
  }

  function client(fetchImpl: typeof fetch, extra: Partial<ExactClientOptions> = {}) {
    return new ExactClient({
      division: DIVISION,
      clientId: CLIENT_ID,
      clientSecret: CLIENT_SECRET,
      refreshToken: REFRESH,
      baseUrl: BASE,
      fetchImpl,
      sleep: noSleep,
      ...extra,
    });
  }

  it('posts the refresh token form-encoded to the token endpoint with the client id and secret in the body', async () => {
    const { fetchImpl, tokenCalls, apiCalls } = oauthFetch([() => tokenAnswer('access-token-aaaaaaaaaaaa')]);
    const c = client(fetchImpl);
    await c.get(P);
    expect(tokenCalls).toHaveLength(1);
    const init = tokenCalls[0]?.init;
    expect(init?.method).toBe('POST');
    expect(headersOf(init)['Content-Type']).toBe('application/x-www-form-urlencoded');
    expect(Object.fromEntries(new URLSearchParams(String(init?.body)))).toEqual({
      grant_type: 'refresh_token',
      refresh_token: REFRESH,
      client_id: CLIENT_ID,
      client_secret: CLIENT_SECRET,
    });
    expect(headersOf(init).Authorization).toBeUndefined();
    expect(tokenCalls[0]?.url).toBe(`${BASE}/api/oauth2/token`);
    expect(init?.redirect).toBe('manual');
    expect(apiCalls[0]?.auth).toBe('Bearer access-token-aaaaaaaaaaaa');
    const text = c.redactor.redact(`${CLIENT_SECRET}`);
    expect(text).not.toContain(CLIENT_SECRET);
  });

  it('reads Me outside the division, and refreshes with the token Exact rotated to', async () => {
    const seen: string[] = [];
    const { fetchImpl, apiCalls } = oauthFetch([() => tokenAnswer('access-token-aaaaaaaaaaaa', { refresh_token: rotatedFor(REFRESH) })], () => ({ d: {} }));
    await client(fetchImpl, { onRefreshToken: token => void seen.push(token) }).me();
    expect(apiCalls[0]?.url).toBe(`${BASE}/api/v1/current/Me`);
    expect(seen).toEqual([rotatedFor(REFRESH)]);
  });

  it('takes expires_in as Exact writes it, a numeric text, and renews 30 seconds early', async () => {
    let now = 1_000_000;
    const { fetchImpl, tokenCalls } = oauthFetch([
      () => jsonResponse({ access_token: 'access-token-first-000000', expires_in: '600', token_type: 'bearer' }, 200),
      () => jsonResponse({ access_token: 'access-token-second-00000', expires_in: '600', token_type: 'bearer' }, 200),
    ]);
    const c = client(fetchImpl, { now: () => now });
    await c.get(P);
    now += 569_000;
    await c.get(P);
    expect(tokenCalls).toHaveLength(1);
    now += 2_000;
    await c.get(P);
    expect(tokenCalls).toHaveLength(2);
  });

  it('keeps the access token for its lifetime, renews it early, and renews once for parallel calls', async () => {
    let now = 1_000_000;
    const { fetchImpl, tokenCalls, apiCalls } = oauthFetch([
      () => tokenAnswer('access-token-first-000000'),
      () => tokenAnswer('access-token-second-00000'),
    ]);
    const c = client(fetchImpl, { now: () => now });
    await Promise.all([c.get(P), c.get(P), c.get(P)]);
    expect(tokenCalls).toHaveLength(1);
    now += 3_600_000 - 31_000;
    await c.get(P);
    expect(tokenCalls).toHaveLength(1);
    now += 2_000;
    await c.get(P);
    expect(tokenCalls).toHaveLength(2);
    expect(apiCalls.map(call => call.auth)).toEqual([
      'Bearer access-token-first-000000',
      'Bearer access-token-first-000000',
      'Bearer access-token-first-000000',
      'Bearer access-token-first-000000',
      'Bearer access-token-second-00000',
    ]);
  });

  it('renews the access token once on a 401 when Exact allows a renewal, and sends again; a second 401 is an error', async () => {
    let now = 1_000_000;
    let unauthorised = 1;
    const { fetchImpl, tokenCalls, apiCalls } = oauthFetch(
      [() => tokenAnswer('access-token-first-000000'), () => tokenAnswer('access-token-second-00000')],
      () => {
        if (unauthorised-- > 0) {
          now += 571_000;
          return jsonResponse({}, 401);
        }
        return { data: [] };
      },
    );
    const c = client(fetchImpl, { now: () => now });
    await expect(c.get(P)).resolves.toEqual({ data: [] });
    expect(tokenCalls).toHaveLength(2);
    expect(apiCalls.map(call => call.auth)).toEqual(['Bearer access-token-first-000000', 'Bearer access-token-second-00000']);

    let later = 1_000_000;
    const always = oauthFetch([() => tokenAnswer('access-token-first-000000')], () => {
      later += 571_000;
      return jsonResponse({}, 401);
    });
    const error = await client(always.fetchImpl, { now: () => later }).get(P).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ExactHttpError);
    expect((error as ExactHttpError).status).toBe(401);
    expect(always.apiCalls).toHaveLength(2);
  });

  it('does not renew after a 401 sooner than 570 s after the last renewal: the 401 is the answer', async () => {
    let now = 1_000_000;
    const { fetchImpl, tokenCalls, apiCalls } = oauthFetch([() => tokenAnswer('access-token-first-000000')], () => {
      now += 60_000;
      return jsonResponse({}, 401);
    });
    const error = await client(fetchImpl, { now: () => now }).get(P).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ExactHttpError);
    expect((error as ExactHttpError).status).toBe(401);
    expect(tokenCalls).toHaveLength(1);
    expect(apiCalls).toHaveLength(1);
  });

  it('never sends the token request again after it may have reached Exact (5xx, 429, a dropped connection)', async () => {
    const reset = () => {
      throw new TypeError('fetch failed', { cause: { code: 'ECONNRESET' } });
    };
    for (const answer of [() => jsonResponse({}, 503), () => jsonResponse({}, 429), reset]) {
      const { fetchImpl, tokenCalls, apiCalls } = oauthFetch([answer, () => tokenAnswer('access-token-second-00000')]);
      const error = await client(fetchImpl).get(P).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(Error);
      expect(tokenCalls).toHaveLength(1);
      expect(apiCalls).toHaveLength(0);
    }
  });

  it('sends the token request again when the connection was refused before anything was sent', async () => {
    const refused = () => {
      throw new TypeError('fetch failed', { cause: { code: 'ECONNREFUSED' } });
    };
    const { fetchImpl, tokenCalls, apiCalls } = oauthFetch([refused, () => tokenAnswer('access-token-second-00000')]);
    await expect(client(fetchImpl).get(P)).resolves.toEqual({ data: [] });
    expect(tokenCalls).toHaveLength(2);
    expect(apiCalls).toHaveLength(1);
  });

  it('reports a refused refresh token with our own text and sends nothing to the API', async () => {
    for (const status of [400, 401]) {
      const { fetchImpl, apiCalls } = oauthFetch([
        () => jsonResponse({ error: 'invalid_grant', error_description: `vendor text ${REFRESH}` }, status),
      ]);
      const error = await client(fetchImpl).get(P).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(ExactTokenError);
      expect((error as Error).message).toContain('connects it to the app again');
      expect(JSON.stringify(error)).not.toMatch(/invalid_grant|vendor text/);
      expect((error as Error).message).not.toContain(REFRESH);
      expect(apiCalls).toHaveLength(0);
    }
  });

  it('refuses a token answer without a usable access token or with another token type', async () => {
    for (const answer of [
      {},
      { access_token: 'short' },
      { access_token: 42 },
      { access_token: 'access-token-aaaaaaaaaaaa', token_type: 'mac' },
    ]) {
      const { fetchImpl, apiCalls } = oauthFetch([() => jsonResponse(answer, 200)]);
      const error = await client(fetchImpl).get(P).catch((e: unknown) => e);
      expect((error as Error).message, JSON.stringify(answer)).toMatch(/token/);
      expect((error as Error).message).not.toContain('access-token-aaaa');
      expect(apiCalls).toHaveLength(0);
    }
  });

  it('never follows a redirect from the token endpoint', async () => {
    const { fetchImpl, apiCalls } = oauthFetch([
      () => new Response(null, { status: 302, headers: { location: 'https://evil.test/collect?token=x' } }),
    ]);
    await expect(client(fetchImpl).get(P)).rejects.toThrow(/redirect/);
    expect(apiCalls).toHaveLength(0);
  });

  it('uses a rotated refresh token from then on, tells the host, and redacts both', async () => {
    const ROTATED = 'refresh-token-rotated-9876'; // gitleaks:allow (a test value, not a token)
    let now = 1_000_000;
    const seen: string[] = [];
    const { fetchImpl, tokenCalls } = oauthFetch([
      () => tokenAnswer('access-token-first-000000', { refresh_token: ROTATED }),
      () => tokenAnswer('access-token-second-00000'),
    ]);
    const c = client(fetchImpl, { now: () => now, onRefreshToken: token => void seen.push(token) });
    await c.get(P);
    now += 3_600_000;
    await c.get(P);
    expect(seen).toEqual([ROTATED]);
    expect(new URLSearchParams(String(tokenCalls[1]?.init?.body)).get('refresh_token')).toBe(ROTATED);
    const text = c.redactor.redact(`${REFRESH} ${ROTATED} access-token-first-000000 access-token-second-00000`);
    for (const secret of [REFRESH, ROTATED, 'access-token-first-000000', 'access-token-second-00000']) {
      expect(text).not.toContain(secret);
    }
  });

  it('keeps recent access tokens redacted and lets old ones go', async () => {
    let now = 1_000_000;
    let n = 0;
    const { fetchImpl } = oauthFetch([() => tokenAnswer(`access-${'vwxyz'[n++]!.repeat(20)}`)]);
    const c = client(fetchImpl, { now: () => now });
    for (let i = 0; i < 5; i += 1) {
      await c.get(P);
      now += 3_600_000;
    }
    // Five tokens were handed out; the one in use and the two before it stay redacted, the first two are let go.
    for (const kept of ['z', 'y', 'x']) expect(c.redactor.redact(`access-${kept.repeat(20)}`)).not.toContain(kept.repeat(8));
    for (const old of ['v', 'w']) expect(c.redactor.redact(`access-${old.repeat(20)}`)).toContain(old.repeat(20));
    // The refresh token is never let go.
    expect(c.redactor.redact(REFRESH)).not.toContain(REFRESH);
  });

  it('keeps a host callback that throws from failing the call', async () => {
    const { fetchImpl } = oauthFetch([() => tokenAnswer('access-token-first-000000', { refresh_token: 'refresh-token-rotated-9876' })]); // gitleaks:allow (a test value, not a token)
    const c = client(fetchImpl, {
      onRefreshToken: () => {
        throw new Error('host store down');
      },
    });
    await expect(c.get(P)).resolves.toEqual({ data: [] });
  });
});
