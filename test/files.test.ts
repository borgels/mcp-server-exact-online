// Files in and out of Exact Online (src/exact/files.ts, on top of the shared src/attachments.ts): the `file` mark on
// attach_file and create_document, the types Exact takes beyond the shared list, and get_attachment_file as a link
// from the host (fileLinks) with openFile, against a fake Exact Online.
import { Buffer } from 'node:buffer';
import { describe, expect, it, vi } from 'vitest';
import { exactToolCatalog, type FileLinks } from '../src/gateway.js';
import { checkAttachment } from '../src/exact/files.js';
import { API, BASE, CLIENT_SECRET, g, testGateway, texts } from './helpers.js';

const KEY = 'rT9-qq7Lm2-Zp4Vw8Jk'; // gitleaks:allow (a test value, not a key)
const DOCUMENT = g(15);
const FILE = g(19);
const at = (path: string, id: string) => `${API}${path}(guid'${id}')`;
const b64 = (value: string | Uint8Array) => Buffer.from(value).toString('base64');

const PDF = b64('%PDF-1.4\n%test\n');
const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 73, 72, 68, 82]);
const ZIP = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 20, 0, 0, 0, 8, 0]);

/** A fake Exact Online that records what is sent; the download answers with `download`. */
function fake(options: { download?: { bytes: Uint8Array; type?: string }; attachment?: Record<string, unknown>; fileLinks?: FileLinks; refuseAttachment?: boolean } = {}) {
  const sent: Array<{ method: string; url: string; body?: Record<string, unknown> }> = [];
  const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    sent.push({ method, url: url.split('?')[0] ?? '', ...(typeof init?.body === 'string' ? { body: JSON.parse(init.body) as Record<string, unknown> } : {}) });
    const path = url.split('?')[0];
    if (method === 'GET' && path === at('/documents/Documents', DOCUMENT)) return Response.json({ d: { ID: DOCUMENT, Subject: 'Factuur' } });
    if (method === 'POST' && path === `${API}/documents/Documents`) return Response.json({ d: { ID: DOCUMENT, Subject: 'Factuur' } }, { status: 201 });
    if (method === 'POST' && path === `${API}/documents/DocumentAttachments`) {
      if (options.refuseAttachment) return Response.json({ error: { message: { value: 'Not allowed' } } }, { status: 400 });
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return Response.json({ d: { ID: g(16), Document: body.Document, FileName: body.FileName, FileSize: 9 } }, { status: 201 });
    }
    if (method === 'GET' && path === at('/documents/DocumentAttachments', FILE)) {
      return Response.json({ d: { ID: FILE, Document: DOCUMENT, FileName: 'factuur.pdf', FileSize: 15, ...options.attachment } });
    }
    if (method === 'GET' && path === `${BASE}/docs/SysAttachment.aspx` && options.download) {
      return new Response(new Uint8Array(options.download.bytes), { headers: { 'content-type': options.download.type ?? 'application/octet-stream' } });
    }
    return new Response(null, { status: 404 });
  });
  const gw = testGateway({ accessToken: KEY, fetchImpl, policy: { enableWrites: true }, maxAttempts: 1, ...(options.fileLinks ? { fileLinks: options.fileLinks } : {}) });
  return { gw, sent, writes: () => sent.filter(call => call.method !== 'GET') };
}

/** All the bytes of a stream. */
async function readAll(body: ReadableStream<Uint8Array>): Promise<Uint8Array> {
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
  }
  return new Uint8Array(Buffer.concat(chunks));
}

const LINK = { url: 'https://host.example/f/abc', expiresAt: '2026-12-18T12:15:00Z' };

describe('the file mark', () => {
  it('names the file fields of attach_file and create_document, and no other tool has one', () => {
    const marked = exactToolCatalog.filter(tool => tool.file !== undefined).map(tool => tool.name).sort();
    expect(marked).toEqual(['attach_file', 'create_document']);
    for (const name of marked) {
      expect(exactToolCatalog.find(tool => tool.name === name)!.file).toEqual({
        field: 'contentBase64',
        nameField: 'fileName',
        typeField: 'contentType',
        maxBytes: 7 * 1024 * 1024,
        types: ['pdf', 'jpeg', 'png', 'gif', 'tiff', 'xml'],
      });
    }
  });
});

describe('files in', () => {
  it('reads a recognised type from the bytes, and adds the extension Exact needs to a name without one', () => {
    expect(checkAttachment({ fileName: 'Faktura 2026', contentBase64: PDF }).fileName).toBe('Faktura 2026.pdf');
    expect(checkAttachment({ fileName: 'scan.jpeg', contentBase64: b64(new Uint8Array([0xff, 0xd8, 0xff, 0xe0])) }).fileName).toBe('scan.jpeg');
    expect(checkAttachment({ contentBase64: b64(PNG_BYTES) }).fileName).toBe('attachment.png');
    expect(checkAttachment({ fileName: 'dir/../kvittering.pdf', contentBase64: PDF }).fileName).toBe('kvittering.pdf');
  });

  it('refuses a name that says another type Exact knows', () => {
    expect(() => checkAttachment({ fileName: 'factuur.png', contentBase64: PDF })).toThrow(/does not match the file, which is pdf/);
    expect(() => checkAttachment({ fileName: 'factuur.xlsx', contentBase64: PDF })).toThrow(/does not match/);
  });

  it('takes text, CSV and Office files by their name or the given type, with a check of their first bytes', () => {
    expect(checkAttachment({ fileName: 'noter.txt', contentBase64: b64('hello\n') }).fileName).toBe('noter.txt');
    expect(checkAttachment({ fileName: 'eksport', contentBase64: b64('a;b\n1;2\n'), contentType: 'text/csv; charset=utf-8' }).fileName).toBe('eksport.csv');
    expect(checkAttachment({ fileName: 'budget.xlsx', contentBase64: b64(ZIP) }).fileName).toBe('budget.xlsx');
    expect(
      checkAttachment({ fileName: 'kontrakt', contentBase64: b64(ZIP), contentType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' }).fileName,
    ).toBe('kontrakt.docx');
    expect(() => checkAttachment({ fileName: 'budget.xlsx', contentBase64: b64('not a zip') })).toThrow(/not a xlsx file/);
    expect(() => checkAttachment({ fileName: 'noter.txt', contentBase64: b64(new Uint8Array([0x41, 0, 0x42])) })).toThrow(/not text/);
    expect(() => checkAttachment({ fileName: 'noter.txt', contentBase64: b64('x'), contentType: 'text/csv' })).toThrow(/different types/);
    expect(() => checkAttachment({ fileName: 'noter', contentBase64: b64('x'), contentType: 'not a type' })).toThrow(/not a content type/);
    expect(() => checkAttachment({ fileName: 'program.exe', contentBase64: b64('MZ') })).toThrow(/types Exact Online takes/);
  });

  it('refuses bad base64 and a file over 7 MB before it is decoded, with a message that repeats nothing of the input', () => {
    expect(() => checkAttachment({ fileName: 'a.pdf', contentBase64: 'JVBERi0x LjQK' })).toThrow(/not valid base64/);
    expect(() => checkAttachment({ fileName: 'a.pdf', contentBase64: 'A'.repeat(9_786_716) })).toThrow(/larger than the limit/);
    try {
      checkAttachment({ fileName: 'geheim-naam.exe', contentBase64: b64('geheime inhoud') });
    } catch (error) {
      expect(String(error)).not.toMatch(/geheim/);
    }
  });

  it('attaches a CSV to a document as the type its name says', async () => {
    const { gw, writes } = fake();
    const result = await gw.callTool('attach_file', { documentId: DOCUMENT, fileName: 'bank.csv', contentBase64: b64('a;b\n') });
    expect(result.isError, texts(result).join(' ')).toBeUndefined();
    expect(writes()).toEqual([{ method: 'POST', url: `${API}/documents/DocumentAttachments`, body: { Document: DOCUMENT, FileName: 'bank.csv', Attachment: b64('a;b\n') } }]);
  });

  it('creates a document with its file in one call, and checks the file before anything is sent', async () => {
    const { gw, writes } = fake();
    const refused = await gw.callTool('create_document', { subject: 'Factuur', type: 20, fileName: 'factuur.pdf', contentBase64: 'not base64!' });
    expect(refused.isError).toBe(true);
    expect((await gw.callTool('create_document', { subject: 'Factuur', type: 20, fileName: 'factuur.pdf' })).isError).toBe(true);
    expect(writes()).toEqual([]);

    const result = await gw.callTool('create_document', { subject: 'Factuur', type: 20, accountId: g(21), fileName: 'factuur', contentBase64: PDF });
    expect(result.isError, texts(result).join(' ')).toBeUndefined();
    expect(writes().map(call => call.url)).toEqual([`${API}/documents/Documents`, `${API}/documents/DocumentAttachments`]);
    expect(writes()[0]!.body).toEqual({ Subject: 'Factuur', Type: 20, Account: g(21) });
    expect(writes()[1]!.body).toEqual({ Document: DOCUMENT, FileName: 'factuur.pdf', Attachment: PDF });
    expect(result.structuredContent).toMatchObject({ document: { ID: DOCUMENT }, attachment: { ID: g(16), FileName: 'factuur.pdf' } });
  });

  it('keeps the document and says so when Exact refuses the file after it was made', async () => {
    const { gw } = fake({ refuseAttachment: true });
    const result = await gw.callTool('create_document', { subject: 'Factuur', type: 20, fileName: 'factuur.pdf', contentBase64: PDF });
    expect(result.isError).toBeUndefined();
    expect(result.structuredContent).toMatchObject({ document: { ID: DOCUMENT }, attachment: null });
    expect(String((result.structuredContent as Record<string, unknown>).fileNotAttached)).toMatch(/attach_file/);
  });
});

describe('files out', () => {
  it('gives the host\'s link with the attachment\'s ids only, never the bytes, and opens the file through openFile', async () => {
    const fileLinks = vi.fn(async () => LINK);
    const bytes = Buffer.from('%PDF-1.4\n%test\n');
    const { gw, sent } = fake({ fileLinks, download: { bytes, type: 'application/pdf; charset=binary' } });
    const result = await gw.callTool('get_attachment_file', { attachmentId: FILE.toUpperCase() });
    expect(result.isError, texts(result).join(' ')).toBeUndefined();
    expect(fileLinks).toHaveBeenCalledWith({ tool: 'get_attachment_file', ids: { attachmentId: FILE }, fileName: 'factuur.pdf', contentType: 'application/pdf', sizeBytes: 15 });
    expect(result.structuredContent).toEqual({ attachmentId: FILE, documentId: DOCUMENT, fileName: 'factuur.pdf', contentType: 'application/pdf', sizeBytes: 15, ...LINK });
    expect(result.shown).toBeUndefined();
    expect(JSON.stringify(result)).not.toContain(b64(bytes));
    // A PDF is not fetched for the answer: only the record is read.
    expect(sent.some(call => call.url.includes('SysAttachment'))).toBe(false);

    const opened = await gw.openFile('get_attachment_file', { attachmentId: FILE });
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;
    expect(opened).toMatchObject({ fileName: 'factuur.pdf', contentType: 'application/pdf', sizeBytes: bytes.byteLength });
    expect(await readAll(opened.body)).toEqual(new Uint8Array(bytes));
    expect(sent.map(call => call.url)).toContain(`${BASE}/docs/SysAttachment.aspx`);
  });

  it('shows a small PNG next to the link', async () => {
    const { gw } = fake({ fileLinks: async () => LINK, attachment: { FileName: 'bon.png', FileSize: PNG_BYTES.byteLength }, download: { bytes: PNG_BYTES, type: 'image/png' } });
    const result = await gw.callTool('get_attachment_file', { attachmentId: FILE });
    expect(result.isError, texts(result).join(' ')).toBeUndefined();
    expect(result.shown).toEqual([{ type: 'image', data: b64(PNG_BYTES), mimeType: 'image/png' }]);
    expect(result.structuredContent).toMatchObject({ fileName: 'bon.png', contentType: 'image/png', url: LINK.url });
  });

  it('leaves out an image whose bytes hold a secret of the connection, and keeps the link', async () => {
    const bytes = Buffer.concat([Buffer.from(PNG_BYTES), Buffer.from(CLIENT_SECRET)]);
    const { gw } = fake({ fileLinks: async () => LINK, attachment: { FileName: 'bon.png', FileSize: bytes.byteLength }, download: { bytes, type: 'image/png' } });
    const result = await gw.callTool('get_attachment_file', { attachmentId: FILE });
    expect(result.isError).toBeUndefined();
    expect(result.shown).toBeUndefined();
    expect(JSON.stringify(result)).not.toContain(CLIENT_SECRET);
  });

  it('refuses openFile for a tool that does not show files, and ids that are not the tool\'s', async () => {
    const { gw, sent } = fake({ fileLinks: async () => LINK });
    const other = await gw.openFile('get_document', { documentId: DOCUMENT });
    expect(other.ok).toBe(false);
    const bad = await gw.openFile('get_attachment_file', { attachmentId: 'not-a-guid' });
    expect(bad.ok).toBe(false);
    const extra = await gw.openFile('get_attachment_file', { attachmentId: FILE, other: 'x' });
    expect(extra.ok).toBe(false);
    expect(sent).toEqual([]);
  });

  it('turns a failing host into our own fixed text', async () => {
    const { gw } = fake({ fileLinks: async () => { throw new Error(`host down ${CLIENT_SECRET}`); } });
    const result = await gw.callTool('get_attachment_file', { attachmentId: FILE });
    expect(result.isError).toBe(true);
    expect(texts(result).join(' ')).toContain('The host did not give a usable link for the file.');
    const plain = await fake({ fileLinks: async () => ({ url: 'http://host.example/f', expiresAt: LINK.expiresAt }) }).gw.callTool('get_attachment_file', { attachmentId: FILE });
    expect(plain.isError).toBe(true);
  });

  it('gives the content as base64 when the host has no file links', async () => {
    const bytes = Buffer.from('%PDF-1.4');
    const { gw } = fake({ download: { bytes, type: 'application/pdf' } });
    const result = await gw.callTool('get_attachment_file', { attachmentId: FILE });
    expect(result.structuredContent).toEqual({
      attachmentId: FILE,
      documentId: DOCUMENT,
      fileName: 'factuur.pdf',
      contentType: 'application/pdf',
      size: bytes.byteLength,
      contentBase64: b64(bytes),
    });
  });
});
