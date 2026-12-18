import { Buffer } from 'node:buffer';
import {
  decodeFileInput,
  FILE_TYPES,
  fileReference,
  inlineImage,
  MAX_INLINE_IMAGE_BYTES,
  safeContentType,
  safeFileName,
  withImages,
  type FileType,
  type InlineImage,
} from '../attachments.js';
import type { UpstreamClient } from './client.js';
import { currentFileLinks } from './policy.js';
import { createdRecord, getOne, pathOf, type Json } from './resources.js';
import { isGuid } from './values.js';

/**
 * Files on documents in Exact Online, on top of the shared attachments code (src/attachments.ts).
 *
 * In: attach_file and create_document take a file as `fileName`, `contentBase64` and, when the sender knows it,
 * `contentType`, and check it with decodeFileInput: strict base64, the size from its length before anything is
 * decoded, and the type read from the first bytes. Exact also takes plain text, CSV and Office files (xlsx, docx),
 * which the shared code cannot recognise: such a file is taken once its base64 and size have passed, as the type its
 * name or the given content type says, with a light check of its first bytes (an Office file is a zip; a text has no
 * NUL bytes). Exact reads the type from the file name, so the name always ends in the type's extension.
 *
 * Out: get_attachment_file gives the host's short-lived link to the file (the `fileLinks` hook, with the attachment's
 * id only) and, for a small JPEG or PNG, the image itself. When the link is opened, the gateway's openFile reads the
 * attachment again and passes the file on. Without file links (the MCP server, or a host that gives none) the file's
 * content comes as base64, as before. Nothing is kept.
 */

/** The largest file put on a document, in bytes. */
export const ATTACHMENT_MAX_BYTES = 7 * 1024 * 1024;
/** The longest base64 text of a file within ATTACHMENT_MAX_BYTES. */
export const ATTACHMENT_MAX_BASE64 = Math.ceil(ATTACHMENT_MAX_BYTES / 3) * 4;
/** The types the shared code recognises that Exact takes as an attachment (the catalog's `file` mark). */
export const ATTACHMENT_FILE_TYPES: readonly FileType[] = Object.freeze(['pdf', 'jpeg', 'png', 'gif', 'tiff', 'xml'] as FileType[]);

/** The extensions of each recognised type; the first is the one added to a name without one. */
const KNOWN_EXTENSIONS: Readonly<Record<string, readonly string[]>> = {
  pdf: ['pdf'],
  jpeg: ['jpg', 'jpeg'],
  png: ['png'],
  gif: ['gif'],
  tiff: ['tif', 'tiff'],
  xml: ['xml'],
};

/** The other types Exact takes, by extension, with their content type. */
const OTHER_TYPES = {
  txt: 'text/plain',
  csv: 'text/csv',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
} as const;
type OtherType = keyof typeof OTHER_TYPES;

/** Content types a sender may give for the other types. */
const OTHER_CONTENT_TYPES: Readonly<Record<string, OtherType>> = {
  'text/plain': 'txt',
  'text/csv': 'csv',
  'application/csv': 'csv',
  [OTHER_TYPES.xlsx]: 'xlsx',
  [OTHER_TYPES.docx]: 'docx',
};

/** Every extension Exact takes here, for the messages. */
export const ATTACHMENT_EXTENSIONS: readonly string[] = Object.freeze([
  ...Object.values(KNOWN_EXTENSIONS).flat(),
  ...Object.keys(OTHER_TYPES),
]);

/** decodeFileInput's refusal of a type outside the list: the file may still be one of the other types. */
const NOT_A_KNOWN_TYPE = `The file is not one of the accepted types: ${ATTACHMENT_FILE_TYPES.join(', ')}.`;
const TYPE_REFUSED = `The file is not one of the types Exact Online takes here (${ATTACHMENT_EXTENSIONS.join(', ')}): give a file name with one of these extensions or a matching contentType. Nothing was sent.`;
const CONTENT_TYPE_FORM = /^[a-z0-9][a-z0-9!#$&^_.+-]{0,126}\/[a-z0-9][a-z0-9!#$&^_.+-]{0,126}$/i;

/** A file as attach_file and create_document take it. */
export interface AttachmentInput {
  fileName?: string;
  contentBase64: string;
  contentType?: string;
}

/** A checked file: its bytes and a name that ends in its type's extension. */
export interface CheckedAttachment {
  bytes: Uint8Array;
  fileName: string;
}

function extensionOf(name: string): string {
  const dot = name.lastIndexOf('.');
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : '';
}

/** The name with the extension: kept when it has one of `extensions`, else the first one added. */
function withExtension(name: string, extensions: readonly string[]): string {
  return extensions.includes(extensionOf(name)) ? name : `${name}.${extensions[0]}`;
}

/**
 * Check a file before anything is sent. Throws with a short message of our own (never the content, the name or the
 * given type) when the base64 is not strict, the file is empty or larger than 7 MB, or it is not a type Exact takes.
 */
export function checkAttachment(input: AttachmentInput): CheckedAttachment {
  const name = typeof input.fileName === 'string' ? input.fileName : '';
  // The given content type is left out here: a recognised type is read from the bytes, never taken from the sender.
  const decoded = decodeFileInput({ fileName: name, contentBase64: input.contentBase64 }, { maxBytes: ATTACHMENT_MAX_BYTES, types: ATTACHMENT_FILE_TYPES });
  if (decoded.ok) {
    const type = (Object.keys(KNOWN_EXTENSIONS) as FileType[]).find(known => decoded.contentType === FILE_TYPES[known])!;
    const extensions = KNOWN_EXTENSIONS[type]!;
    const extension = extensionOf(decoded.fileName);
    // A name that says another type Exact knows would make Exact read the file as that type.
    if (ATTACHMENT_EXTENSIONS.includes(extension) && !extensions.includes(extension)) {
      throw new Error(`The file name's extension does not match the file, which is ${type}. Nothing was sent.`);
    }
    return { bytes: decoded.bytes, fileName: withExtension(decoded.fileName, extensions) };
  }
  // Only the type check comes after the base64 and size checks, so a file refused for its type has passed them.
  if (decoded.message !== NOT_A_KNOWN_TYPE) throw new Error(`${decoded.message} Nothing was sent.`);
  const given = typeof input.contentType === 'string' ? (input.contentType.split(';')[0] ?? '').trim().toLowerCase() : '';
  if (given !== '' && !CONTENT_TYPE_FORM.test(given)) throw new Error('The given contentType is not a content type. Nothing was sent.');
  const byType = given === '' ? undefined : OTHER_CONTENT_TYPES[given];
  const extension = extensionOf(name);
  const byName = Object.prototype.hasOwnProperty.call(OTHER_TYPES, extension) ? (extension as OtherType) : undefined;
  if (byName && byType && byName !== byType) {
    throw new Error('The file name and the given contentType name different types. Nothing was sent.');
  }
  const kind = byName ?? byType;
  if (!kind) throw new Error(TYPE_REFUSED);
  const bytes = new Uint8Array(Buffer.from(input.contentBase64, 'base64'));
  if (kind === 'xlsx' || kind === 'docx') {
    // An Office file is a zip archive: it starts with a local file header.
    if (!(bytes[0] === 0x50 && bytes[1] === 0x4b && bytes[2] === 0x03 && bytes[3] === 0x04)) {
      throw new Error(`The file is not a ${kind} file. Nothing was sent.`);
    }
  } else if (bytes.subarray(0, 8192).includes(0)) {
    throw new Error(`The file is not a ${kind} file (it is not text). Nothing was sent.`);
  }
  return { bytes, fileName: withExtension(safeFileName(name, 'attachment'), [kind]) };
}

/** Put a checked file on a document that exists in this administration. The file itself is not given back. */
export async function postAttachment(client: UpstreamClient, documentId: string, file: CheckedAttachment): Promise<Json> {
  const answer = await client.post(pathOf('documentAttachments'), {
    Document: documentId.toLowerCase(),
    FileName: file.fileName,
    Attachment: Buffer.from(file.bytes.buffer, file.bytes.byteOffset, file.bytes.byteLength).toString('base64'),
  });
  const attachment = createdRecord(answer, 'ID');
  return { ID: attachment.ID, Document: attachment.Document ?? null, FileName: attachment.FileName ?? null, FileSize: attachment.FileSize ?? null };
}

/** exact_attach_file: check the file, check that the document is in this administration, then send it. */
export async function attachFile(client: UpstreamClient, input: { documentId: string } & AttachmentInput): Promise<Json> {
  const file = checkAttachment(input);
  // The document must exist in this administration before a file is put on it.
  await getOne(client, 'documents', input.documentId, 'documentId');
  return { attachment: await postAttachment(client, input.documentId, file) };
}

// ---------------------------------------------------------------------------
// Out

/** The largest file given as base64 when the host has no file links; a larger one is refused before it is fetched. */
export const MAX_ATTACHMENT_BYTES = 5 * 1024 * 1024;
/** The largest file opened through a link (and never more than the client's response limit). */
export const OPEN_ATTACHMENT_MAX_BYTES = 25 * 1024 * 1024;
/** The download name when Exact gives none that can be used: fixed, never built from a value. */
const FALLBACK_NAME = 'attachment';

/** The content type of a file by its extension, for the link: Exact's record names the file, not its type. */
const TYPE_BY_EXTENSION: Readonly<Record<string, string>> = {
  pdf: 'application/pdf',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  gif: 'image/gif',
  tif: 'image/tiff',
  tiff: 'image/tiff',
  xml: 'application/xml',
  ...OTHER_TYPES,
};

interface AttachmentMetadata {
  attachmentId: string;
  documentId: string | null;
  fileName: string;
  contentType: string;
  sizeBytes?: number;
}

/** The attachment's record in this administration (it must exist here), made safe. */
async function attachmentMetadata(client: UpstreamClient, attachmentId: string): Promise<AttachmentMetadata> {
  const attachment = await getOne(client, 'documentAttachments', attachmentId, 'attachmentId');
  const fileName = safeFileName(attachment.FileName, FALLBACK_NAME);
  const size = attachment.FileSize;
  return {
    attachmentId: attachmentId.toLowerCase(),
    documentId: isGuid(attachment.Document) ? attachment.Document.toLowerCase() : null,
    fileName,
    contentType: TYPE_BY_EXTENSION[extensionOf(fileName)] ?? 'application/octet-stream',
    ...(typeof size === 'number' && Number.isSafeInteger(size) && size >= 0 ? { sizeBytes: size } : {}),
  };
}

/** A small JPEG or PNG to show next to the link, or none. A failure here never fails the answer: the link is enough. */
async function smallImage(client: UpstreamClient, metadata: AttachmentMetadata): Promise<InlineImage | undefined> {
  if (metadata.contentType !== 'image/jpeg' && metadata.contentType !== 'image/png') return undefined;
  if (metadata.sizeBytes !== undefined && metadata.sizeBytes > MAX_INLINE_IMAGE_BYTES) return undefined;
  try {
    const file = await client.downloadAttachment(metadata.attachmentId, MAX_INLINE_IMAGE_BYTES);
    return inlineImage(file.bytes);
  } catch {
    return undefined;
  }
}

/**
 * exact_get_attachment_file. With the host's file links: the attachment's name, type and size and the host's link
 * (never the bytes), and a small JPEG or PNG as an image. Without them: the content as base64, at most 5 MB.
 */
export async function getAttachmentFile(client: UpstreamClient, input: { attachmentId: string }): Promise<unknown> {
  const links = currentFileLinks();
  const metadata = await attachmentMetadata(client, input.attachmentId);
  if (links) {
    const { attachmentId, documentId, ...file } = metadata;
    const link = await links({ ids: { attachmentId }, ...file });
    const image = await smallImage(client, metadata);
    return withImages({ attachmentId, documentId, ...fileReference(file, link) }, image ? [image] : []);
  }
  if (metadata.sizeBytes !== undefined && metadata.sizeBytes > MAX_ATTACHMENT_BYTES) {
    throw new Error(`Refused: the file is larger than ${MAX_ATTACHMENT_BYTES / 1024 / 1024} MB. Open it in Exact Online. Nothing was fetched.`);
  }
  const file = await client.downloadAttachment(metadata.attachmentId, MAX_ATTACHMENT_BYTES);
  return {
    attachmentId: metadata.attachmentId,
    documentId: metadata.documentId,
    fileName: metadata.fileName,
    contentType: file.contentType === null ? metadata.contentType : safeContentType(file.contentType),
    size: file.bytes.byteLength,
    contentBase64: Buffer.from(file.bytes.buffer, file.bytes.byteOffset, file.bytes.byteLength).toString('base64'),
  };
}

/** A file opened for the gateway's openFile: the body, and the name, type and size to give it. */
export interface OpenedUpstreamFile {
  body: ReadableStream<Uint8Array>;
  fileName: string;
  contentType: string;
  sizeBytes?: number;
}

/**
 * Open the attachment for a link made by get_attachment_file. The record is read again (it must still be in this
 * administration, and the name is Exact's current one), then the file is fetched from Exact's own download address,
 * checked for the connection's secrets (the client), and passed on. It is held in memory for this call only.
 */
export async function openAttachmentFile(client: UpstreamClient, input: { attachmentId: string }): Promise<OpenedUpstreamFile> {
  const metadata = await attachmentMetadata(client, input.attachmentId);
  if (metadata.sizeBytes !== undefined && metadata.sizeBytes > OPEN_ATTACHMENT_MAX_BYTES) {
    throw new Error(`Refused: the file is larger than ${OPEN_ATTACHMENT_MAX_BYTES / 1024 / 1024} MB. Open it in Exact Online.`);
  }
  const file = await client.downloadAttachment(metadata.attachmentId, OPEN_ATTACHMENT_MAX_BYTES);
  const given = file.contentType === null ? 'application/octet-stream' : safeContentType(file.contentType);
  let bytes: Uint8Array | undefined = file.bytes;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (bytes) controller.enqueue(bytes);
      bytes = undefined;
      controller.close();
    },
    cancel() {
      bytes = undefined;
    },
  });
  return {
    body,
    fileName: metadata.fileName,
    contentType: given === 'application/octet-stream' ? metadata.contentType : given,
    sizeBytes: file.bytes.byteLength,
  };
}
