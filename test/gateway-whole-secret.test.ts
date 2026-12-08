// What goes back to the caller is matched against whole secrets only (docs/security.md, "Threat model"). The system's data is
// passed on as it came: a text that only shares some characters with a secret is ordinary data, so nothing in it is
// replaced and nothing is withheld, and the answer is the same whatever the secrets of the instance. That holds for
// each secret an instance has: the client secret, the refresh token, the access token Exact Online gives, a refresh
// token it rotates, and the host's pseudonym key. It holds for results, error texts and the values resolveChange gives
// the host's log. The whole secret, in each of its forms, is still removed, and audit records still have every piece
// of it redacted.
import { describe, expect, it, vi } from 'vitest';
import { FRAGMENT_LENGTH, redactDeep, SecretRedactor } from '../src/errors.js';
import { createExactGateway, resolveExactChange } from '../src/gateway.js';
import { writeAuditEvent } from '../src/exact/audit.js';
import { resolveInstancePolicy, runInCallScope } from '../src/exact/policy.js';
import { CLIENT_ID, DIVISION, g, TOKEN_URL } from './helpers.js';

/** Made-up, vendor-like secrets that our own texts share nothing with, and a second set for a second instance. */
const SECRETS = {
  clientSecret: 'Zq7pX2vK9mWb4TnR8yLc3HdJ6fGs1QeU', // gitleaks:allow
  refreshToken: 'Hd3Lc8yRn4TbWm9Kv2Xp7qZUeQ1sGf6J', // gitleaks:allow
  accessToken: 'Wm4Tb9Kv2Xp7qZUeHd3Lc8yRn1sGf6JQ', // gitleaks:allow
  rotated: 'Kv2Xp7qZUeQ1sGf6JHd3Lc8yRn4TbWm9',
  pseudonymKey: 'Pf6JQWm4Tb9Kv2Xp7qZUeHd3Lc8yRn1sGx', // gitleaks:allow
};
const OTHER = {
  clientSecret: 'Yc6Nd1qVw5Lr8Ft3Bp0Mk7Sj2Hg9Xz4A', // gitleaks:allow
  refreshToken: 'Bp0Mk7Sj2Hg9Xz4AYc6Nd1qVw5Lr8Ft3', // gitleaks:allow
  accessToken: 'Lr8Ft3Bp0Mk7Sj2Hg9Xz4AYc6Nd1qVw5', // gitleaks:allow
  rotated: 'Sj2Hg9Xz4AYc6Nd1qVw5Lr8Ft3Bp0Mk7',
  pseudonymKey: 'Ng9Xz4AYc6Nd1qVw5Lr8Ft3Bp0Mk7Sj2Hy', // gitleaks:allow
};
type Secrets = typeof SECRETS;
const NAMES = Object.keys(SECRETS) as Array<keyof Secrets>;
/** A secret with a quote, a backslash and a slash, so each of its encoded forms differs. */
const ODD = 'Zq7"pX2\\vK9/mWb4+TnR8=yLc3';
const MARKER = '‹redacted›';
const ITEM = g(12);

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

/** A gateway whose token endpoint gives `secrets.accessToken` and rotates to `secrets.rotated`; an item read answers `item`. */
function gatewayFor(secrets: Secrets, item: Record<string, unknown>, records?: unknown[]) {
  return createExactGateway({
    division: DIVISION,
    region: 'nl',
    clientId: CLIENT_ID,
    clientSecret: secrets.clientSecret,
    refreshToken: secrets.refreshToken,
    maxAttempts: 1,
    fetchImpl: (async (input: string | URL | Request) =>
      String(input) === TOKEN_URL
        ? json({ access_token: secrets.accessToken, expires_in: '600', token_type: 'bearer', refresh_token: secrets.rotated })
        : json({ d: { ID: ITEM, ...item } })) as typeof fetch,
    policy: {
      enableWrites: true,
      pseudonymKey: secrets.pseudonymKey,
      ...(records ? { audit: (record: Record<string, unknown>) => void records.push(record) } : {}),
    },
  });
}

const getItem = (gw: ReturnType<typeof gatewayFor>) => gw.callTool('get_item', { itemId: ITEM });

/** Every piece of FRAGMENT_LENGTH characters of a value. */
function pieces(value: string): string[] {
  const out: string[] = [];
  for (let i = 0; i + FRAGMENT_LENGTH <= value.length; i += 1) out.push(value.slice(i, i + FRAGMENT_LENGTH));
  return out;
}

describe('an answer that holds a piece of a secret', () => {
  it.each(NAMES)('is passed on unchanged, as data and as text (%s)', async name => {
    const secret = SECRETS[name];
    const item = {
      Description: `${secret.slice(0, 6)} ${secret.slice(5, 17)} ${secret.slice(0, -1)}`,
      [secret.slice(3, 9)]: secret.slice(10, 16),
      lines: pieces(secret),
    };
    const result = await getItem(gatewayFor(SECRETS, item));
    expect(result.isError, JSON.stringify(result.content)).toBeUndefined();
    expect(result.structuredContent).toEqual({ item: { ID: ITEM, ...item } });
    expect(result.content[0]?.text.endsWith(JSON.stringify(result.structuredContent))).toBe(true);
    expect(JSON.stringify(result)).not.toContain(MARKER);
  });

  it.each(NAMES)('is the same answer whatever the secrets of the instance (%s)', async name => {
    const secret = SECRETS[name];
    // Many short values that share five characters with the secret; one of them shares six.
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
    const values = [...alphabet].map(next => `${secret.slice(0, 5)}${next}`);
    expect(values.filter(value => secret.includes(value))).toHaveLength(1);
    const item = { Description: values.join(' '), values };
    const result = await getItem(gatewayFor(SECRETS, item));
    expect(result.isError).toBeUndefined();
    expect(result.structuredContent).toEqual({ item: { ID: ITEM, ...item } });
    expect(result).toEqual(await getItem(gatewayFor(OTHER, item)));
  });

  it.each(NAMES)('is not changed in an error text either: an unknown field is named as it came (%s)', async name => {
    const piece = SECRETS[name].slice(4, 12);
    const call = (gw: ReturnType<typeof gatewayFor>) => gw.callTool('get_item', { itemId: ITEM, [piece]: 1 });
    const result = await call(gatewayFor(SECRETS, {}));
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result)).toContain(piece);
    expect(JSON.stringify(result)).not.toContain(MARKER);
    expect(result).toEqual(await call(gatewayFor(OTHER, {})));
  });
});

describe('the whole secret', () => {
  it.each(NAMES)('is still removed in each of its forms, from values, keys and texts (%s)', async name => {
    const secret = SECRETS[name];
    const gw = gatewayFor(SECRETS, {
      Description: `before ${secret} after`,
      url: `https://shop.example/?k=${encodeURIComponent(secret)}`,
      json: JSON.stringify({ k: secret }),
      [secret]: 1,
      deeper: [{ value: secret }],
    });
    const result = await getItem(gw);
    expect(result.isError).toBeUndefined();
    expect(result.structuredContent).toEqual({
      item: {
        ID: ITEM,
        Description: `before ${MARKER} after`,
        url: `https://shop.example/?k=${MARKER}`,
        json: `{"k":"${MARKER}"}`,
        [MARKER]: 1,
        deeper: [{ value: MARKER }],
      },
    });
    expect(JSON.stringify(result)).not.toContain(secret);
  });

  it('is still removed in each of its forms when it has a quote, a backslash and a slash', async () => {
    const encoded = encodeURIComponent(ODD);
    const escaped = JSON.stringify(ODD).slice(1, -1);
    const item = { Description: `before ${ODD} after`, url: `https://shop.example/?k=${encoded}`, json: JSON.stringify({ k: ODD }) };
    const result = await getItem(gatewayFor({ ...SECRETS, refreshToken: ODD }, item));
    expect(result.isError).toBeUndefined();
    expect(result.structuredContent).toEqual({
      item: { ID: ITEM, Description: `before ${MARKER} after`, url: `https://shop.example/?k=${MARKER}`, json: `{"k":"${MARKER}"}` },
    });
    const serialised = JSON.stringify(result);
    for (const form of [ODD, encoded, escaped]) expect(serialised).not.toContain(form);
  });

  it.each(NAMES)('is still removed from an error text (%s)', async name => {
    const secret = SECRETS[name];
    const gw = gatewayFor(SECRETS, {});
    // The access token and the rotated refresh token are known once a call has fetched them.
    await getItem(gw);
    const result = await gw.callTool('get_item', { itemId: ITEM, [secret]: 1 });
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain(MARKER);
    expect(JSON.stringify(result)).not.toContain(secret);
  });
});

describe('resolveChange', () => {
  it('keeps a value that only shares a piece with a secret, and leaves out one that holds it whole', () => {
    // An item code is one of the values a change logs. As a piece of a secret it is kept; as a whole secret it is left
    // out.
    const input = { code: 'Zq7pX2vK', description: 'Bolt' };
    const piece = resolveExactChange('create_item', input, { redactor: new SecretRedactor().addSecret(SECRETS.clientSecret) });
    expect(piece).toMatchObject({ ok: true, change: { values: { code: 'Zq7pX2vK' } } });
    const whole = resolveExactChange('create_item', input, { redactor: new SecretRedactor().addSecret('Zq7pX2vK') });
    expect(whole.ok && whole.change.values).toEqual({ fields: 'code,description' });
    expect(JSON.stringify(whole)).not.toContain('Zq7pX2vK');
  });

  it.each(NAMES)('bound to an instance, keeps a value that only shares a piece with one of its secrets (%s)', async name => {
    const gw = gatewayFor(SECRETS, {});
    await getItem(gw);
    const code = SECRETS[name].slice(2, 14);
    const change = gw.resolveChange('create_item', { code, description: 'Bolt' });
    expect(change).toMatchObject({ ok: true, change: { values: { code } } });
  });
});

describe('audit records', () => {
  it.each(NAMES)('hold no piece of the secret: they never go back to the caller (%s)', async name => {
    const secret = SECRETS[name];
    const records: unknown[] = [];
    const piece = secret.slice(4, 12);
    const gw = gatewayFor(SECRETS, { Description: 'x' }, records);
    await gw.callTool('get_item', { itemId: ITEM }, { caller: `person ${piece}`, requestId: 'r1' });
    await gw.callTool(`get_item_${piece}`, {}, { caller: 'person-1', requestId: 'r2' });
    expect(records.length).toBeGreaterThan(1);
    const written = JSON.stringify(records);
    expect(pieces(secret).filter(part => written.includes(part))).toEqual([]);
  });

  it.each(NAMES)('have a piece of the secret redacted in a text they hold (%s)', async name => {
    const secret = SECRETS[name];
    const piece = secret.slice(4, 12);
    const records: Array<Record<string, unknown>> = [];
    const redactor = new SecretRedactor().addSecret(secret);
    const policy = resolveInstancePolicy({ audit: record => void records.push(record) }, []);
    await runInCallScope({ policy, redactor }, () =>
      writeAuditEvent({ requestId: 'r1', tool: 'exact_get_item', action: 'finish', status: 'error', error: new Error(`failed near ${piece}`) }),
    );
    expect(records).toHaveLength(1);
    const written = JSON.stringify(records);
    expect(written).toContain(`failed near ${MARKER}`);
    expect(pieces(secret).filter(part => written.includes(part))).toEqual([]);
  });

  it('gives the tool back in the error of a refused write with the whole secret removed only', async () => {
    const secret = SECRETS.clientSecret;
    const piece = secret.slice(4, 12);
    const redactor = new SecretRedactor().addSecret(secret);
    const policy = resolveInstancePolicy(
      {
        audit: () => {
          throw new Error('sink is down');
        },
      },
      [],
    );
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    let message = '';
    try {
      await runInCallScope({ policy, redactor }, () =>
        writeAuditEvent({ requestId: 'r1', tool: `get_${piece}_${secret}`, action: 'start' }, { required: true }),
      );
    } catch (error) {
      message = (error as Error).message;
    } finally {
      stderr.mockRestore();
    }
    expect(message).toBe(`Audit log is not writable on this instance; get_${piece}_${MARKER} was not run.`);
  });
});

describe('SecretRedactor', () => {
  it('matches and redacts whole secrets only; forRecords also takes every piece', () => {
    const key = SECRETS.refreshToken;
    const redactor = new SecretRedactor().addSecret(key);
    const piece = key.slice(0, 12);
    expect(redactor.matches(piece)).toBe(false);
    expect(redactor.redact(`a ${piece} b`)).toBe(`a ${piece} b`);
    expect(redactDeep({ [piece]: [piece] }, redactor)).toEqual({ [piece]: [piece] });
    expect(redactor.matches(`a ${key} b`)).toBe(true);
    expect(redactor.redact(`a ${key} b`)).toBe(`a ${MARKER} b`);

    expect(redactor.forRecords.matches(piece)).toBe(true);
    expect(redactor.forRecords.redact(`a ${piece} b`)).toBe(`a ${MARKER} b`);
    expect(redactor.forRecords.redact(`a ${key} b`)).toBe(`a ${MARKER} b`);
    expect(redactDeep({ [piece]: [piece] }, redactor.forRecords)).toEqual({ [MARKER]: [MARKER] });
  });

  it('replaces the longer of two secrets first, so one that contains another is removed whole', () => {
    const key = SECRETS.clientSecret;
    const redactor = new SecretRedactor().addSecret(key.slice(0, 16)).addSecret(key);
    expect(redactor.redact(`a ${key} b`)).toBe(`a ${MARKER} b`);
    expect(redactor.redact(`a ${key.slice(0, 16)} b`)).toBe(`a ${MARKER} b`);
  });

  it('matches a derived value whole and never by piece, in records either, also after a secret is removed', () => {
    // Base64 of a public id and the secret: its beginning is known to anyone who knows the id.
    const derived = Buffer.from(`public-client-id:${SECRETS.clientSecret}`).toString('base64');
    const redactor = new SecretRedactor().addSecret(SECRETS.clientSecret).addDerived(derived).addSecret(SECRETS.accessToken);
    // A replaced access token is let go; the rest is rebuilt, the derived value as derived.
    redactor.removeSecret(SECRETS.accessToken);
    expect(redactor.matches(SECRETS.accessToken)).toBe(false);
    expect(redactor.matches(derived)).toBe(true);
    expect(redactor.redact(`Basic ${derived}`)).toBe(`Basic ${MARKER}`);
    for (const view of [redactor, redactor.forRecords]) {
      for (const part of [derived.slice(0, 12), derived.slice(8, 30), derived.slice(-12)]) {
        expect(view.matches(part), part).toBe(false);
        expect(view.redact(`a ${part} b`), part).toBe(`a ${part} b`);
      }
    }
    // The secret itself is still taken by piece in records.
    expect(redactor.forRecords.matches(SECRETS.clientSecret.slice(0, 8))).toBe(true);
  });
});
