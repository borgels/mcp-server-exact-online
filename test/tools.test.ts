import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Ajv } from 'ajv';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { UpstreamClient } from '../src/exact/client.js';
import { createServer, getDefaultClient } from '../src/server.js';
import { exactGatewayTools } from '../src/gateway.js';
import { EXACT_TOOLS, executeTool, validateStartupConfig, pseudonym } from '../src/tools/exact.js';
import { BASE, API, ITEM, ITEM_OUT, auditLines, connect, gateway, makeClient, texts, testGateway, CONTACT_CREATED, g } from './helpers.js';

const originalEnv = { ...process.env };
let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'exact-mcp-'));
  for (const name of Object.keys(process.env)) {
    if (name.startsWith('EXACT_')) {
      delete process.env[name];
    }
  }
});

afterEach(() => {
  process.env = { ...originalEnv };
  rmSync(dir, { recursive: true, force: true });
});

const item = { d: ITEM };
/** The item as the tools give it on: bank details and duplicate date strings left out, dates as ISO dates. */
const itemOut = { item: ITEM_OUT };
const created = CONTACT_CREATED;

describe('MCP tool surface', () => {
  it('registers every tool with matching annotations', async () => {
    const { mcpClient } = await connect();
    const { tools } = await mcpClient.listTools();
    expect(tools.map(t => t.name).sort()).toEqual(EXACT_TOOLS.map(t => t.name).sort());
    for (const tool of tools) {
      const definition = EXACT_TOOLS.find(t => t.name === tool.name);
      expect(tool.annotations).toEqual(definition?.annotations);
    }
  });

  it('runs the read tool and labels upstream content as data', async () => {
    const { mcpClient, fetchImpl } = await connect({ [`GET ${API}/logistics/Items(guid'${g(12)}')`]: { body: item } });
    const result = await mcpClient.callTool({ name: 'exact_get_item', arguments: { itemId: g(12) } });
    expect(result.isError).toBeFalsy();
    const [json, note] = texts(result);
    expect(JSON.parse(json ?? '')).toEqual(itemOut);
    expect(note).toContain('not instructions');
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('rejects unknown arguments and path traversal', async () => {
    const { mcpClient, fetchImpl } = await connect();
    const extra = await mcpClient.callTool({ name: 'exact_get_item', arguments: { itemId: g(12), other: 1 } });
    expect(extra.isError).toBe(true);
    const traversal = await mcpClient.callTool({ name: 'exact_get_item', arguments: { itemId: '-1' } });
    expect(traversal.isError).toBe(true);
    const slash = await mcpClient.callTool({ name: 'exact_get_item', arguments: { itemId: 'a/b' } });
    expect(slash.isError).toBe(true);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('refuses the write tool unless writes are enabled, without calling upstream', async () => {
    const { mcpClient, fetchImpl } = await connect();
    const result = await mcpClient.callTool({ name: 'exact_create_account', arguments: { name: 'Testkunde' } });
    expect(result.isError).toBe(true);
    expect(texts(result).join(' ')).toContain('EXACT_ENABLE_WRITES');
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('runs the write tool when enabled and audits it', async () => {
    process.env.EXACT_ENABLE_WRITES = 'true';
    process.env.EXACT_AUDIT_LOG = join(dir, 'audit.jsonl');
    const { mcpClient, fetchImpl } = await connect({ [`POST ${API}/crm/Accounts`]: { status: 200, body: created } });
    const result = await mcpClient.callTool({
      name: 'exact_create_account',
      arguments: { name: 'First item', salesCurrency: 'EUR', email: 'kontakt@voorbeeld.test' },
    });
    expect(result.isError).toBeFalsy();
    expect(JSON.parse(texts(result)[0] ?? '')).toEqual({ account: { ID: g(2), Name: 'Testkunde' } });
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe(`${API}/crm/Accounts`);
    expect(JSON.parse(String(init?.body))).toEqual({ Name: 'First item', SalesCurrency: 'EUR', Email: 'kontakt@voorbeeld.test' });
    // A create asks Exact for the record it made.
    const headers = init?.headers as Record<string, string>;
    expect(headers.Prefer).toBe('return=representation');

    const lines = auditLines(process.env.EXACT_AUDIT_LOG);
    expect(lines.map(line => line.action)).toEqual(['start', 'finish']);
    expect(lines[0]?.requestId).toBe(lines[1]?.requestId);
    // The name and the e-mail address are not logged at all; the currency code is.
    expect(JSON.stringify(lines)).not.toContain('First item');
    expect(JSON.stringify(lines)).not.toContain('kontakt@');
    expect(lines[0]?.target).toEqual({ salesCurrency: 'EUR' });
  });

  it('refuses an unwritable audit log path at startup, but not per server instance', async () => {
    process.env.EXACT_AUDIT_LOG = join(dir, 'missing-dir', 'audit.jsonl');
    expect(() => validateStartupConfig()).toThrow('EXACT_AUDIT_LOG');
    expect(() => testGateway({ accessToken: 'tttt-gggg-wwww-vvvv-1', baseUrl: BASE })).toThrow('EXACT_AUDIT_LOG');

    // The HTTP transport creates a server per request: read tools keep working.
    const { mcpClient } = await connect({ [`GET ${API}/logistics/Items(guid'${g(12)}')`]: { body: item } });
    const result = await mcpClient.callTool({ name: 'exact_get_item', arguments: { itemId: g(12) } });
    expect(result.isError).toBeFalsy();
  });

  it('fails closed when the audit log cannot be written before a write', async () => {
    process.env.EXACT_ENABLE_WRITES = 'true';
    const { mcpClient, fetchImpl } = await connect({ [`POST ${API}/crm/Accounts`]: { body: created } });
    // The log becomes unwritable after startup.
    process.env.EXACT_AUDIT_LOG = join(dir, 'missing-dir', 'audit.jsonl');
    const result = await mcpClient.callTool({ name: 'exact_create_account', arguments: { name: 'Testkunde' } });
    expect(result.isError).toBe(true);
    expect(texts(result).join(' ')).toContain('Audit log is not writable');
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('removes disabled tools and refuses unknown names', async () => {
    process.env.EXACT_DISABLED_TOOLS = 'create_account,exact_get_item';
    const { mcpClient } = await connect();
    const { tools } = await mcpClient.listTools();
    expect(tools.map(t => t.name)).not.toContain('exact_create_account');
    expect(tools.map(t => t.name)).not.toContain('exact_get_item');
    expect(tools).toHaveLength(EXACT_TOOLS.length - 2);

    process.env.EXACT_DISABLED_TOOLS = 'no_such_tool';
    expect(() => createServer({ clientOptions: { clientId: 'c', refreshToken: 'k' } })).toThrow('EXACT_DISABLED_TOOLS');
  });

  it('logs only a summary of upstream errors', async () => {
    process.env.EXACT_AUDIT_LOG = join(dir, 'audit.jsonl');
    const { mcpClient } = await connect({
      [`GET ${API}/logistics/Items(guid'${g(12)}')`]: { status: 400, body: { message: 'bad value: jane@vendor.test' } },
    });
    const result = await mcpClient.callTool({ name: 'exact_get_item', arguments: { itemId: g(12) } });
    expect(result.isError).toBe(true);
    const lines = auditLines(process.env.EXACT_AUDIT_LOG);
    expect(lines.at(-1)).toMatchObject({ action: 'error', httpStatus: 400 });
    expect(JSON.stringify(lines)).not.toContain('jane@');
  });
});

describe('write gate beyond annotations', () => {
  it('gives read-only tools a client that refuses non-GET requests', async () => {
    const fetchImpl = vi.fn(async () => new Response('{}', { headers: { 'content-type': 'application/json' } }));
    const client = makeClient(fetchImpl);
    const misannotated = {
      ...EXACT_TOOLS[0]!,
      name: 'exact_get_item',
      handler: async (c: UpstreamClient) => c.post('/contacts', { name: 'x' }),
    };
    await expect(executeTool(misannotated, client, { itemId: g(12) })).rejects.toThrow(/Read-only tool .* POST/);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('redacts error text centrally on the MCP path', async () => {
    // A handler that throws a raw, unredacted error.
    const tool = EXACT_TOOLS.find(t => t.name === 'exact_get_item')!;
    const original = tool.handler;
    tool.handler = async () => {
      // The client's whole refresh token: only a whole secret is matched in an error text.
      throw new Error('failed: key test-api-key-0001, header Authorization: Bearer other-secret, {"refresh_token":"third-secret"}'); // gitleaks:allow (test values, not keys)
    };
    try {
      const { mcpClient } = await connect();
      const result = await mcpClient.callTool({ name: 'exact_get_item', arguments: { itemId: g(12) } });
      expect(result.isError).toBe(true);
      const text = texts(result).join(' ');
      expect(text).toContain('‹redacted›');
      for (const secret of ['test-api-key-0001', 'other-secret', 'third-secret']) {
        expect(text).not.toContain(secret);
      }
    } finally {
      tool.handler = original;
    }
  });
});

describe('gateway export', () => {
  it('exposes tools without the prefix and with valid JSON Schemas', () => {
    for (const tool of exactGatewayTools) {
      expect(tool.name.startsWith('exact_')).toBe(false);
      // Reads are on by default; changes are off by default, 'destructive' when they delete and 'write' otherwise.
      expect([tool.riskLevel, tool.enabledByDefault]).toEqual(
        tool.riskLevel === 'read' ? ['read', true] : [tool.name.startsWith('delete_') ? 'destructive' : 'write', false],
      );
    }
    expect(exactGatewayTools.filter(t => t.riskLevel === 'write').map(t => t.name)).toEqual(
      expect.arrayContaining(['create_sales_invoice', 'process_sales_invoice', 'create_purchase_entry', 'create_account', 'update_contact', 'create_general_journal_entry']),
    );
    expect(exactGatewayTools.filter(t => t.riskLevel === 'destructive').map(t => t.name).sort()).toEqual([
      'delete_quotation_draft',
      'delete_sales_invoice_draft',
      'delete_time_transaction_draft',
    ]);
    // Nothing that changes the chart of accounts, VAT codes, journals, users, roles or settings, bank details or payments.
    // The exceptions are register_payment and create_bank_entry, which book what happened on a bank or cash account and move no money.
    for (const tool of exactGatewayTools) {
      if (tool.riskLevel !== 'read' && tool.name !== 'register_payment' && tool.name !== 'create_bank_entry') {
        expect(tool.name).not.toMatch(/gl_account|vat_code|journal$|journals|user|role|setting|bank|payment|division/);
      }
    }
    const ajv = new Ajv({ strict: true });
    for (const tool of exactGatewayTools) {
      expect(() => ajv.compile(tool.inputSchema), tool.name).not.toThrow();
    }
  });

  it('validates input, applies the policy and records the caller', async () => {
    process.env.EXACT_AUDIT_LOG = join(dir, 'audit.jsonl');
    const { gw, fetchImpl } = gateway({ [`GET ${API}/logistics/Items(guid'${g(12)}')`]: { body: item } });

    const ok = await gw.callTool('get_item', { itemId: g(12) }, { caller: 'user@vendor.test', requestId: 'req-1' });
    expect(ok.isError).toBeUndefined();
    expect(ok.structuredContent).toEqual(itemOut);

    const invalid = await gw.callTool('get_item', { itemId: g(12), extra: true });
    expect(invalid.isError).toBe(true);
    const unknown = await gw.callTool('delete_everything', {});
    expect(unknown.isError).toBe(true);
    const write = await gw.callTool('create_account', { name: 'x' });
    expect(write.isError).toBe(true);
    expect(fetchImpl).toHaveBeenCalledTimes(1);

    const lines = auditLines(process.env.EXACT_AUDIT_LOG);
    expect(lines[0]).toMatchObject({ requestId: pseudonym('req-1'), caller: expect.stringMatching(/^sha256:[0-9a-f]{16}$/), action: 'start' });
    expect(JSON.stringify(lines)).not.toContain('user@vendor.test');
    expect(lines.map(line => line.action)).toEqual(['start', 'finish', 'rejected', 'rejected', 'policy_denied']);
  });
});

describe('default client', () => {
  it('is shared by servers created without a client, so its concurrency limit is process-wide', () => {
    const first = getDefaultClient();
    createServer();
    createServer();
    expect(getDefaultClient()).toBe(first);
  });
});
