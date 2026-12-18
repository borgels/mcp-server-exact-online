import { Buffer } from 'node:buffer';
import { z } from 'zod/v4';
import {
  FILE_LINK_REFUSED,
  fileLinkIdsInForm,
  imagesOf,
  safeContentType,
  safeFileName,
  type FileLinkRequest,
  type FileLinkResult,
  type FileLinks,
  type InlineImage,
} from './attachments.js';
import { UNTRUSTED_CONTENT_NOTE } from './exact/annotations.js';
import { ExactClient, isRegion, REGIONS, type ExactClientOptions, type ExactRegion } from './exact/client.js';
import { isDivision, parseDivision } from './exact/values.js';
import { records } from './exact/resources.js';
import {
  isToolDisabled,
  resolveInstancePolicy,
  runInCallScope,
  TOOL_PREFIX,
  type CallFileLinks,
  type InstancePolicy,
} from './exact/policy.js';
import { ConfigError } from './config-env.js';
import { failureMetadata, formatUnknownError, redactDeep, SecretRedactor, vendorRequestId, type FailureMetadata } from './errors.js';
import { fixedOutputs, withheldResult } from './fallbacks.js';
import { MIN_CLIENT_SECRET_LENGTH, admitsKey, keyRefusedText, leaksSecret, sealedError } from './key-admission.js';
import {
  auditRejectedCall,
  EXACT_TOOLS,
  executeTool,
  findTool,
  logFieldValue,
  validateCall,
  validateStartupConfig,
  type ExactChangeAction,
  type ExactChangeRecord,
  type ExactChangeSpec,
  type CallContext,
  type ToolDefinition,
  type ToolFileField,
  type UpstreamOperation,
} from './tools/exact.js';

/**
 * Embeddable entry point (package export `./gateway`): an embedding host,
 * such as an MCP gateway that does its own per-user authorization, lists
 * `tools` and invokes `callTool`. Tool definitions, input validation,
 * instance policy and audit are shared with the MCP server in
 * src/tools/exact.ts.
 *
 * One instance per Exact Online division (administration): every API
 * request is made in the instance's division (`/api/v1/{division}/...`),
 * and no tool input can name another. Several instances can run in one
 * process. Each instance uses only the credentials passed to
 * createExactGateway (never EXACT_DIVISION, EXACT_REGION, EXACT_CLIENT_ID,
 * EXACT_CLIENT_SECRET, EXACT_REFRESH_TOKEN or the URLs from the environment)
 * and redacts errors with its own secrets only.
 *
 * Exact rotates the refresh token at every renewal and refuses a renewal
 * sooner than 570 s after the last. The host keeps one instance per
 * connection (refresh token) in the process and reuses it, and saves the
 * token it gets from onRefreshToken before it creates another instance for
 * that connection; two instances renewing the same refresh token lose it.
 *
 * Instance policy (writes, disabled tools, audit) comes from the host when it
 * passes `policy`: that instance then reads none of EXACT_ENABLE_WRITES,
 * EXACT_DISABLED_TOOLS, EXACT_AUDIT_LOG or EXACT_ALLOW_CUSTOM_BASE_URL,
 * so two tenants in one process can have different settings. Without
 * `policy` the instance uses the environment, as the MCP server does. Limits
 * (timeouts, retries) are still read from the environment and apply to every
 * instance.
 *
 * What no policy can turn on: a request outside the client's fixed list of
 * writes (src/exact/client.ts, ALLOWED_WRITES), a write body with bank
 * details or a division (writeBodyRefusal). A DELETE is sent only for a
 * sales invoice that is not processed, a draft quotation, a draft time
 * entry, or a line of a document that is still open for changes (a sales
 * invoice not processed, a sales or purchase order, a quotation), each read
 * right before. There is no change of the chart of
 * accounts, VAT codes, journals, bank accounts, users, roles or settings, no
 * payment run, and no tool that names a receiver of money or mail.
 */

export type { AuditSink, InstancePolicy } from './exact/policy.js';
export {
  FILE_LINK_REFUSED,
  FILE_LINKS_UNAVAILABLE,
  FILE_TYPES,
  MAX_INLINE_IMAGE_BYTES,
  safeContentType,
  safeFileName,
} from './attachments.js';
export type { FileLinkRequest, FileLinkResult, FileLinks, FileType } from './attachments.js';
export type {
  ExactChangeAction,
  ExactChangeRecord,
  ExactChangeSpec,
  ExactLogField,
  ExactLogFieldType,
} from './tools/exact.js';

export type GatewayRiskLevel = 'read' | 'write' | 'destructive';
export type GatewayJsonValue = string | number | boolean | null | GatewayJsonValue[] | { [key: string]: GatewayJsonValue };
export type GatewayJsonObject = { [key: string]: GatewayJsonValue };

export interface GatewayToolDefinition {
  name: string;
  title: string;
  description: string;
  riskLevel: GatewayRiskLevel;
  enabledByDefault: boolean;
  inputSchema: GatewayJsonObject;
  /**
   * The fixed form of the tool's answer (MCP outputSchema), as JSON Schema with an object root, when the tool has one.
   * A successful call then returns its data as `structuredContent` in this form. Absent for a tool that passes Exact's
   * records on as they are.
   */
  outputSchema?: GatewayJsonObject;
  /** Present on a tool that puts a file into Exact only (see GatewayFileField). */
  file?: GatewayFileField;
}

/**
 * Where a tool that puts a file into Exact takes it (src/attachments.ts): `field` holds the file as base64,
 * `nameField` its name and `typeField` its type, all string fields of the input schema. `maxBytes` is the largest
 * file, decoded, and `types` the recognised types the host may fill in, by short name (keys of FILE_TYPES). Exact also
 * takes txt, csv, xlsx and docx, by the file name's extension. A host can fill the fields itself, for example with a
 * file it copies from another system; the server checks the file again.
 */
export interface GatewayFileField {
  readonly field: string;
  readonly nameField?: string;
  readonly typeField?: string;
  readonly maxBytes: number;
  readonly types: readonly string[];
}

/** An image in an answer (`shown`): base64 JPEG or PNG of at most MAX_INLINE_IMAGE_BYTES, passed on as it is. */
export type GatewayImageContent = InlineImage;

/**
 * Metadata about a failed call, on an error result whose cause is known: the HTTP status the upstream API answered
 * with, and the vendor's own request id when a response header gives one as a UUID or hex id. For a host that counts
 * failures without reading their text. Never the response body, the vendor's error code or message, or the input.
 */
export type GatewayFailure = FailureMetadata;

export interface GatewayToolResult {
  content: Array<{ type: 'text'; text: string }>;
  /**
   * A small image the answer shows (a JPEG or PNG attachment of at most MAX_INLINE_IMAGE_BYTES), in MCP content form,
   * for the host to put after `content` in the answer it passes on. Absent on other answers and on errors. Image data
   * is never redacted or changed: an image whose bytes hold a whole secret is left out.
   */
  shown?: GatewayImageContent[];
  structuredContent?: GatewayJsonValue;
  isError?: boolean;
  /** On an error result from the upstream API only: its HTTP status and request id (see GatewayFailure). */
  failure?: GatewayFailure;
}

export type GatewayCallContext = CallContext;

/** Deeply read-only JSON, as found in the frozen tool catalog. */
export type GatewayReadonlyJsonValue =
  | string
  | number
  | boolean
  | null
  | readonly GatewayReadonlyJsonValue[]
  | { readonly [key: string]: GatewayReadonlyJsonValue };

/** One upstream request a tool may make (method and path template relative to the base URL). */
export type GatewayUpstreamOperation = Readonly<UpstreamOperation>;

/** A tool catalog entry: the gateway definition plus the upstream requests the tool may make. */
export interface GatewayToolCatalogEntry {
  readonly name: string;
  readonly title: string;
  readonly description: string;
  readonly riskLevel: GatewayRiskLevel;
  readonly enabledByDefault: boolean;
  readonly inputSchema: { readonly [key: string]: GatewayReadonlyJsonValue };
  /** The fixed form of the tool's answer, when it has one (see GatewayToolDefinition.outputSchema). */
  readonly outputSchema?: { readonly [key: string]: GatewayReadonlyJsonValue };
  /** Where a tool that puts a file into Exact takes it (see GatewayFileField). */
  readonly file?: GatewayFileField;
  readonly upstream: readonly GatewayUpstreamOperation[];
  /**
   * True when the tool can read more than its name says (anything in the
   * system, chosen by the input). A host that grants tools per role gives a
   * broad tool only to roles that may read everything. From the tool table
   * (`broad`), false unless a tool declares it.
   */
  readonly broad: boolean;
  /**
   * True for a tool a person should confirm outside the chat before it runs.
   * False for every tool here: none moves money.
   */
  readonly requiresConfirmation: boolean;
  /**
   * Write tools only: what the change does, for a host that logs a change
   * before it is sent. `logFields` are the input fields that identify it,
   * each with the one type its value must have (Exact GUIDs, dates,
   * counts, flags, currency codes and the names of changed fields in clear;
   * never names, amounts or free text).
   * `resolveExactChange` returns their values.
   */
  readonly change?: ExactChangeSpec;
}

export interface ExactGatewayOptions
  extends Omit<ExactClientOptions, 'division' | 'region' | 'clientId' | 'clientSecret' | 'refreshToken' | 'credentialEnv'> {
  /** The division (administration) number in Exact Online. Required; never read from the environment. */
  division: number | string;
  /** The country site of the customer's Exact Online: nl, be, de, uk, fr or es. Required. */
  region: ExactRegion;
  /** The app's client id. Required. */
  clientId: string;
  /** The app's client secret. Required; a secret. */
  clientSecret: string;
  /**
   * The refresh token the connection gave. Required; a secret. Exact replaces
   * it at every renewal: save the new one from `onRefreshToken`.
   */
  refreshToken: string;
  /**
   * Instance policy from the host. When given, the instance reads no policy
   * or audit variables from the environment (see InstancePolicy). A host
   * serving several tenants should always pass it.
   */
  policy?: InstancePolicy;
  /**
   * Short-lived file links (src/attachments.ts). get_attachment_file calls it with the tool's gateway name, the
   * file's ids (`attachmentId`) and its name, type and size, and answers with the host's https link and its expiry
   * instead of the bytes. When the link is opened, the host streams the file with `openFile` and the same tool and
   * ids. Without a hook get_attachment_file gives the content as base64 (at most 5 MB), as before.
   */
  fileLinks?: FileLinks;
}

/**
 * An opened file, or the error result that stopped it. `body` streams the bytes Exact gave (read in full first and
 * checked for the connection's secrets, held in memory for this call only). `fileName` is Exact's current name of the
 * file, made safe for a download (no path, no control characters).
 */
export type GatewayOpenedFile =
  | { ok: true; body: ReadableStream<Uint8Array>; fileName: string; contentType: string; sizeBytes?: number }
  | { ok: false; result: GatewayToolResult };

const FILE_LINK_IDS_REFUSED = 'The ids of the file are not in the form a link takes.';
const FILE_LINK_KEY_REFUSED = 'The file was not linked: its name or ids hold a value that is kept secret.';

/**
 * JSON Schema for a gateway tool, derived from the tool's zod schema.
 * `format` is dropped: validators such as Ajv reject unknown formats in
 * strict mode unless format plugins are installed, and zod already checks
 * these values when the call runs.
 */
function toGatewayJsonSchema(zodSchema: z.ZodObject, io: 'input' | 'output' = 'input'): GatewayJsonObject {
  const { $schema: _ignored, ...schema } = z.toJSONSchema(zodSchema, {
    io,
    override: ctx => {
      delete (ctx.jsonSchema as Record<string, unknown>).format;
    },
  }) as Record<string, unknown>;
  return schema as GatewayJsonObject;
}

function stripPrefix(name: string): string {
  return name.startsWith(TOOL_PREFIX) ? name.slice(TOOL_PREFIX.length) : name;
}

function toGatewayDefinition(tool: ToolDefinition): GatewayToolDefinition {
  return {
    name: stripPrefix(tool.name),
    title: tool.title,
    description: tool.description,
    riskLevel: tool.annotations.readOnlyHint ? 'read' : tool.annotations.destructiveHint ? 'destructive' : 'write',
    enabledByDefault: tool.annotations.readOnlyHint,
    inputSchema: toGatewayJsonSchema(tool.inputSchema),
    ...(tool.outputSchema ? { outputSchema: toGatewayJsonSchema(tool.outputSchema, 'output') } : {}),
    ...(tool.file ? { file: fileField(tool.file) } : {}),
  };
}

function fileField(file: ToolFileField): GatewayFileField {
  return {
    field: file.field,
    ...(file.nameField ? { nameField: file.nameField } : {}),
    ...(file.typeField ? { typeField: file.typeField } : {}),
    maxBytes: file.maxBytes,
    types: [...file.types],
  };
}

function deepFreeze<T>(value: T): T {
  if (typeof value === 'object' && value !== null && !Object.isFrozen(value)) {
    for (const entry of Object.values(value)) {
      deepFreeze(entry);
    }
    Object.freeze(value);
  }
  return value;
}

/** All tools, as gateway definitions (names without the prefix). */
export const exactGatewayTools: GatewayToolDefinition[] = EXACT_TOOLS.map(toGatewayDefinition);

/**
 * The tool catalog: every tool with its gateway definition and the upstream
 * requests it may make. Generated from the same tool table as the MCP server
 * and `exactGatewayTools`, and deeply frozen. Hosts can use it to build
 * their own permission model without creating a gateway instance.
 */
export const exactToolCatalog: readonly GatewayToolCatalogEntry[] = deepFreeze(
  EXACT_TOOLS.map(tool => ({
    ...toGatewayDefinition(tool),
    upstream: tool.upstream.map(operation => ({ ...operation })),
    broad: tool.broad === true,
    requiresConfirmation: tool.requiresConfirmation === true,
    ...(tool.change
      ? { change: { ...tool.change, logFields: tool.change.logFields.map(field => ({ ...field })) } }
      : {}),
  })),
);

/** What a write tool call will change, resolved from its input before anything is sent. */
export interface ExactChange {
  readonly tool: string;
  readonly action: ExactChangeAction;
  readonly record: ExactChangeRecord;
  readonly movesMoney: false;
  readonly requiresConfirmation: boolean;
  /**
   * The values of the tool's `logFields` that are present and have their
   * field's type. A value of the wrong type is left out, so a name or a free
   * text can never reach the values.
   */
  readonly values: Readonly<Record<string, string | number | boolean>>;
}

export type ExactChangeResolution =
  | { readonly ok: true; readonly change: ExactChange }
  | { readonly ok: false; readonly reason: string };

/**
 * Resolves what a write tool call will change, for a host that logs the
 * change before the call runs: the action, the record kind and the values of
 * the tool's `logFields`: Exact ids, dates and times in clear, never a
 * name or a comment. A field of type `pseudonym` would come back only as
 * HMAC-SHA-256 with `options.pseudonymKey` (else SHA-256). Refuses
 * read tools, unknown tools and invalid input, as callTool does.
 */
export function resolveExactChange(
  toolName: string,
  input: GatewayJsonObject = {},
  options: { pseudonymKey?: string | Uint8Array; redactor?: SecretRedactor } = {},
): ExactChangeResolution {
  const name = typeof toolName === 'string' ? toolName.trim() : '';
  const tool = name ? findTool(`${TOOL_PREFIX}${stripPrefix(name)}`) : undefined;
  if (!tool) return { ok: false, reason: 'Unsupported Exact gateway tool.' };
  if (!tool.change) return { ok: false, reason: `${stripPrefix(tool.name)} is not a write tool.` };
  const valid = validateCall(tool, input);
  if (!valid.ok) return { ok: false, reason: `Invalid input for ${stripPrefix(tool.name)}.` };
  const data = valid.data;
  const values: Record<string, string | number | boolean> = {};
  // The names of the fields a change sets, without the ids that name the record (they are logged on their own).
  const recordIds = new Set(tool.change.logFields.filter(field => field.type === 'guid').map(field => field.name));
  const changed = Object.fromEntries(Object.entries(data).filter(([key]) => !recordIds.has(key)));
  for (const field of tool.change.logFields) {
    const value = logFieldValue(field.type, field.type === 'fields' ? changed : data[field.name], options.pseudonymKey);
    if (value === undefined) continue;
    // A secret put in a field by mistake never reaches the host's log: with an instance's redactor, a value that
    // holds one of its secrets whole is left out. A value that only shares some characters with a secret is ordinary
    // data and is kept: the values come from the input and are shown in the host's log.
    if (options.redactor && leaksSecret(String(value), options.redactor)) continue;
    values[field.name] = value;
  }
  return {
    ok: true,
    change: Object.freeze({
      tool: stripPrefix(tool.name),
      action: tool.change.action,
      record: tool.change.record,
      movesMoney: false as const,
      requiresConfirmation: tool.requiresConfirmation === true,
      values: Object.freeze(values),
    }),
  };
}

function requiredDivision(options: ExactGatewayOptions): number {
  const value: unknown = (options as Partial<ExactGatewayOptions> | undefined)?.division;
  // The division goes into every API path: a whole number only.
  const division = parseDivision(value);
  if (division === undefined) {
    throw new ConfigError(
      'createExactGateway requires options.division (the administration number). Embedded instances do not read credentials from the environment.',
    );
  }
  return division;
}

function requiredRegion(options: ExactGatewayOptions): ExactRegion {
  const value: unknown = (options as Partial<ExactGatewayOptions> | undefined)?.region;
  if (!isRegion(value)) {
    throw new ConfigError(`createExactGateway requires options.region, one of ${REGIONS.join(', ')}.`);
  }
  return value;
}

function requiredClientId(options: ExactGatewayOptions): string {
  const value: unknown = (options as Partial<ExactGatewayOptions> | undefined)?.clientId;
  // The client id is not a secret (Exact gives a GUID): printable ASCII.
  if (typeof value !== 'string' || !/^[!-~]{1,200}$/.test(value.trim())) {
    throw new ConfigError('createExactGateway requires options.clientId. Embedded instances do not read credentials from the environment.');
  }
  return value.trim();
}

type SecretName = 'clientSecret' | 'refreshToken';

function admittedSecret(options: ExactGatewayOptions, name: SecretName): string {
  const value: unknown = (options as Partial<ExactGatewayOptions> | undefined)?.[name];
  if (typeof value !== 'string' || value.trim() === '') {
    throw new ConfigError(
      `createExactGateway requires options.${name}. Embedded instances do not read credentials from the environment.`,
    );
  }
  // Key admission (src/key-admission.ts): printable ASCII of 16 characters or more (12 for the client secret, which is
  // what Exact gives an app), sharing no piece with any text of ours. Checked before anything is built from the key;
  // the refusal is a fixed text that holds no piece of it.
  if (!admitsKey(value.trim(), name === 'clientSecret' ? MIN_CLIENT_SECRET_LENGTH : undefined)) {
    throw new ConfigError(keyRefusedText(value.trim()));
  }
  return value.trim();
}

/** The given form of each secret option, admitted or not, so every error can be masked against it. */
function givenSecrets(options: ExactGatewayOptions): string[] {
  const forms: string[] = [];
  for (const name of ['clientSecret', 'refreshToken'] as const) {
    const value: unknown = (options as Partial<ExactGatewayOptions> | undefined)?.[name];
    if (typeof value === 'string' && value !== '') forms.push(value, value.trim());
  }
  return forms;
}

/** The credentials of one instance, admitted. */
export interface ExactCredentials {
  division: number;
  region: ExactRegion;
  clientId: string;
  clientSecret: string;
  refreshToken: string;
}

/**
 * Create one gateway instance for one Exact Online division. `division`,
 * `region`, `clientId`, `clientSecret` and `refreshToken` are required and
 * are the only credentials the instance uses; a missing value fails here.
 */
export function createExactGateway(options: ExactGatewayOptions) {
  let firstSecret: string | undefined;
  // The host's pseudonym key, in every form it could be written, read before anything else can fail.
  const pseudonymForms = keyForms((options as Partial<ExactGatewayOptions> | undefined)?.policy?.pseudonymKey);
  const guard = new SecretRedactor();
  // What the host gave, admitted or not: every error is masked against it, the pseudonym key included.
  const secrets = [...givenSecrets(options), ...pseudonymForms];
  const refusal = () => keyRefusedText(firstSecret ?? '');
  try {
    // Every secret is known to the guard before any validation that can throw, and inside the try: whatever
    // happens while registering it leaves as the sealed error below.
    for (const form of secrets) guard.addSecret(form);
    // The pseudonym key is admitted like the secrets: as text, printable and sharing no piece with any text
    // of ours, so no fixed text (a fallback, an error, the tool list) can carry a piece of it; as bytes, every
    // form of it that is printable text (the bytes read as text, hex, base64) the same way.
    const pseudonymKey: unknown = (options as Partial<ExactGatewayOptions> | undefined)?.policy?.pseudonymKey;
    const refused =
      typeof pseudonymKey === 'string'
        ? !admitsKey(pseudonymKey)
        : pseudonymForms.some(form => /^[ -~]+$/.test(form) && !admitsKey(form));
    if (refused) throw new ConfigError(PSEUDONYM_KEY_REFUSED);
    // Admission of the secrets, before a redactor is built from them.
    const clientSecret = admittedSecret(options, 'clientSecret');
    firstSecret = clientSecret;
    guard.addSecret(clientSecret);
    const refreshToken = admittedSecret(options, 'refreshToken');
    guard.addSecret(refreshToken);
    if (refreshToken === clientSecret) throw new ConfigError(refusal());
    const credentials: ExactCredentials = {
      division: requiredDivision(options),
      region: requiredRegion(options),
      clientId: requiredClientId(options),
      clientSecret,
      refreshToken,
    };
    // Our own fixed texts, the tool list and a construction error are checked by piece (forRecords): none of them
    // holds text from a caller or from the system.
    // The fixed outputs of the sink check (src/fallbacks.ts) must hold no piece of a key.
    if (leaksSecret(fixedOutputs(), guard.forRecords)) {
      throw new ConfigError(refusal());
    }
    const gateway = buildGateway(options, credentials);
    // The tool list leaves the gateway as it is: a key that shares a piece with it is refused.
    if (leaksSecret(gateway.tools, guard.forRecords)) {
      throw new ConfigError(refusal());
    }
    return gateway;
  } catch (error) {
    const raw = error instanceof Error ? error.message : String(error);
    // Redacted, then checked whole as the very last step: a message that still holds a piece of a key becomes the
    // fixed refusal.
    let message = guard.forRecords.redact(raw);
    if (leaksSecret(message, guard.forRecords)) message = refusal();
    // A fresh error in final form (src/key-admission.ts, sealedError): no cause, a stack without frames, and name,
    // message and stack masked against every key. Then the sink check on the finished object.
    const final = sealedError(error instanceof ConfigError ? new ConfigError(message) : new Error(message), ...secrets);
    if (leaksSecret(final, guard.forRecords)) {
      throw sealedError(new ConfigError(refusal()), ...secrets);
    }
    throw final;
  }
}

const PSEUDONYM_KEY_REFUSED =
  'policy.pseudonymKey was refused: use at least 32 random printable characters (for example 32 random bytes as hex) or at least 32 random bytes.';

/** A key given as text or bytes, in every form it could be written: as given, or as the bytes read or encoded. */
function keyForms(key: unknown): string[] {
  if (typeof key === 'string') return key === '' ? [] : [...new Set([key, key.trim()])];
  if (key instanceof Uint8Array) {
    const bytes = Buffer.from(key);
    return [...new Set(['utf8', 'latin1', 'hex', 'base64', 'base64url'].map(form => bytes.toString(form as BufferEncoding)))];
  }
  return [];
}

/** Register a key given as text or bytes, in every form it could be written. */
function addKeyMaterial(redactor: SecretRedactor, key: string | Uint8Array): void {
  for (const form of keyForms(key)) redactor.addSecret(form);
}

function buildGateway(options: ExactGatewayOptions, credentials: ExactCredentials) {
  const { policy: hostPolicy, fileLinks: hostLinks, division: _d, region: _g, clientId: _c, clientSecret: _s, refreshToken: _r, ...clientOptions } = options;
  const policy =
    hostPolicy === undefined ? undefined : resolveInstancePolicy(hostPolicy, EXACT_TOOLS.map(tool => tool.name));
  if (policy === undefined) {
    // In a scope of its own: a gateway created from inside another instance's call (its audit sink or its fetch)
    // validates against the environment, never against that instance's policy.
    runInCallScope({}, () => validateStartupConfig());
  }
  const client = new ExactClient({
    ...clientOptions,
    ...credentials,
    credentialEnv: {},
    // Under a host's policy nothing is read from the environment, this switch included.
    ...(policy ? { allowCustomBaseUrl: clientOptions.allowCustomBaseUrl ?? false } : {}),
  });
  const redactor: SecretRedactor = client.redactor;
  // The host's pseudonym key is a secret like the refresh token: kept out of results, logs and errors.
  if (policy?.pseudonymKey !== undefined) addKeyMaterial(redactor, policy.pseudonymKey);
  // Every call in a scope of its own, with or without a host policy: a call made from inside another
  // instance's call (its audit sink or its fetch) never runs under that instance's policy, sink or redactor.
  const underPolicy = <T>(work: () => T, fileLinks?: CallFileLinks): T =>
    runInCallScope({ ...(policy ? { policy } : {}), redactor, ...(fileLinks ? { fileLinks } : {}) }, work);

  /**
   * The host's fileLinks for one call of `toolName`: the request gets the tool's gateway name, the ids are checked
   * (1 to 8 short, plain values) and the name made safe, and a request that holds a whole secret is never sent. The
   * host's answer is reduced to its url and expiry; an error from the host becomes our fixed text.
   */
  const fileLinksFor = (toolName: unknown): CallFileLinks | undefined => {
    const host = hostLinks;
    if (typeof host !== 'function') return undefined;
    const tool = typeof toolName === 'string' ? stripPrefix(toolName.trim()) : '';
    return async file => {
      const ids = fileLinkIdsInForm(file?.ids);
      if (!ids) throw new Error(FILE_LINK_IDS_REFUSED);
      const size = file.sizeBytes;
      const request: FileLinkRequest = {
        tool,
        ids,
        fileName: safeFileName(file.fileName),
        contentType: safeContentType(file.contentType),
        ...(typeof size === 'number' && Number.isSafeInteger(size) && size >= 0 ? { sizeBytes: size } : {}),
      };
      if (leaksSecret(request, redactor)) throw new Error(FILE_LINK_KEY_REFUSED);
      let link: FileLinkResult;
      try {
        link = await host({ ...request, ids: { ...ids } });
      } catch {
        throw new Error(FILE_LINK_REFUSED);
      }
      if (!link || typeof link.url !== 'string' || typeof link.expiresAt !== 'string') throw new Error(FILE_LINK_REFUSED);
      return { url: link.url, expiresAt: link.expiresAt };
    };
  };

  return {
    /**
     * resolveExactChange bound to this instance: a value that holds one of
     * this instance's secrets whole is left out of the values.
     */
    resolveChange(toolName: string, input: GatewayJsonObject = {}, resolveOptions: { pseudonymKey?: string | Uint8Array } = {}) {
      return resolveExactChange(toolName, input, { ...resolveOptions, redactor });
    },
    /** Tools enabled on this instance (the policy's or EXACT_DISABLED_TOOLS' disabled tools are left out). */
    tools: underPolicy(() => exactGatewayTools.filter(tool => !isToolDisabled(tool.name))),
    callTool(toolName: string, input: GatewayJsonObject = {}, context?: GatewayCallContext): Promise<GatewayToolResult> {
      // The whole result, text and data (keys included, numbers by their string form), with this instance's secrets
      // redacted: upstream data can echo the key, and so can an error. Redacted first, as data and depth-limited, and
      // only then copied as JSON, so no key is serialised and no deep value can exhaust the stack.
      // Only a whole secret (as it is, URL-encoded or JSON-escaped) is matched here, never a piece of one: the
      // system's data is passed on as it came, and a text that only shares some characters with a secret is ordinary
      // data. Pieces are redacted in audit records only (SecretRedactor.forRecords).
      return underPolicy(() =>
        runCall(toolName, input, context).then(
          // A second pass covers what the first one inserted (the depth placeholder). Then the sink check, as the very
          // last step: a result that still holds a whole secret anywhere, outer fields included, is withheld whole.
          result => {
            // Images are set aside before redaction and put back unchanged afterwards (src/attachments.ts): their
            // bytes are checked for a secret on their own. Everything else is redacted and checked as before.
            const { shown, ...textOnly } = result;
            // The data also goes into the text, built from this final, redacted copy, so the sink check covers it.
            const final = withDataInText(
              withFailureInForm(
                JSON.parse(JSON.stringify(redactDeep(redactDeep(textOnly, redactor), redactor))) as GatewayToolResult,
              ),
            );
            if (leaksSecret(final, redactor)) return withheldResult();
            const images = final.isError ? [] : imagesWithoutSecret(shown, redactor);
            return images.length > 0 ? { ...final, shown: images } : final;
          },
        ),
      fileLinksFor(toolName));
    },
    /**
     * Open a file for a link made through `fileLinks`: the tool and the ids the host got in its hook. Checked and
     * audited as a call of that tool with the ids as its input: the tool must be enabled on the instance and the ids
     * must pass its input schema. The attachment is read again, so it must still be in this administration and the
     * name is Exact's current one. An error result is redacted and in the same form as callTool's.
     */
    openFile(toolName: string, ids: Record<string, string>, context?: GatewayCallContext): Promise<GatewayOpenedFile> {
      return underPolicy(() => openFileCall(toolName, ids, context));
    },
  };

  /** An error result of openFile in final form: redacted, its metadata in form, and the sink check last. */
  function refusedFile(result: GatewayToolResult): { ok: false; result: GatewayToolResult } {
    const final = withFailureInForm(
      JSON.parse(JSON.stringify(redactDeep(redactDeep(result, redactor), redactor))) as GatewayToolResult,
    );
    return { ok: false, result: leaksSecret(final, redactor) ? withheldResult() : final };
  }

  async function openFileCall(
    toolName: string,
    ids: Record<string, string>,
    context: GatewayCallContext | undefined,
  ): Promise<GatewayOpenedFile> {
    try {
      const name = typeof toolName === 'string' ? toolName.trim() : '';
      const tool = name ? findTool(`${TOOL_PREFIX}${stripPrefix(name)}`) : undefined;
      const opener = tool?.openFile;
      if (!tool || !opener) {
        await auditRejectedCall(String(toolName), ids, 'unknown_tool', context);
        return refusedFile(errorResult('openFile: the tool does not show files.'));
      }
      const checked = fileLinkIdsInForm(ids);
      const parsed = checked ? tool.inputSchema.safeParse(checked) : undefined;
      if (!parsed?.success) {
        await auditRejectedCall(tool.name, ids, 'invalid_input', context);
        return refusedFile(errorResult('Invalid input for openFile: the ids the tool gave to fileLinks are required.'));
      }
      const opened = (await executeTool(tool, client, parsed.data as Record<string, unknown>, context ?? undefined, (c, input) =>
        opener(c, input as Record<string, string>),
      )) as Awaited<ReturnType<NonNullable<ToolDefinition['openFile']>>>;
      // The name and type go to the person's browser as headers: one that holds a whole secret is replaced by a fixed
      // value built from nothing. The bytes were checked for the connection's secrets when they were fetched.
      const fileName = safeFileName(opened.fileName);
      const contentType = safeContentType(opened.contentType);
      const size = opened.sizeBytes;
      return {
        ok: true,
        body: opened.body,
        fileName: leaksSecret(fileName, redactor) ? safeFileName('') : fileName,
        contentType: leaksSecret(contentType, redactor) ? 'application/octet-stream' : contentType,
        ...(typeof size === 'number' && Number.isSafeInteger(size) && size >= 0 ? { sizeBytes: size } : {}),
      };
    } catch (error) {
      return refusedFile(errorResult(formatUnknownError(error, redactor), failureMetadata(error)));
    }
  }

  async function runCall(
    toolName: string,
    input: GatewayJsonObject,
    context: GatewayCallContext | undefined,
  ): Promise<GatewayToolResult> {
    try {
      const name = typeof toolName === 'string' ? toolName.trim() : '';
      const tool = name ? findTool(`${TOOL_PREFIX}${stripPrefix(name)}`) : undefined;
      if (!tool) {
        // Redacted before it is cut short: a cut key would no longer match the redactor.
        await auditRejectedCall(String(toolName), input, 'unknown_tool', context);
        return errorResult('Unsupported Exact gateway tool.');
      }

      const parsed = tool.inputSchema.safeParse(input ?? {});
      if (!parsed.success) {
        const reason = `Invalid input for ${name}: ${z.prettifyError(parsed.error)}`;
        await auditRejectedCall(tool.name, input, 'invalid_input', context);
        return errorResult(redactor.redact(reason));
      }

      const data = await executeTool(tool, client, parsed.data as Record<string, unknown>, context ?? undefined);
      const text = tool.returnsUpstreamContent ? `${tool.summary} ${UNTRUSTED_CONTENT_NOTE}` : tool.summary;
      const images = imagesOf(data);
      return images ? { ...jsonResult(text, data), shown: [...images] } : jsonResult(text, data);
    } catch (error) {
      return errorResult(formatUnknownError(error, redactor), failureMetadata(error));
    }
  }
}

/** One administration the connected user can open, as listExactDivisions gives it. */
export interface ExactDivision {
  readonly division: number;
  readonly name: string | null;
  readonly country: string | null;
  readonly currency: string | null;
  /** True for the division the user works in by default in Exact Online (Me.CurrentDivision). */
  readonly current: boolean;
}

export interface ExactDivisionsOptions
  extends Omit<ExactClientOptions, 'division' | 'region' | 'clientId' | 'clientSecret' | 'refreshToken' | 'credentialEnv' | 'onRefreshToken'> {
  region: ExactRegion;
  clientId: string;
  clientSecret: string;
  refreshToken: string;
  /** Required: saves the refresh token Exact rotates to. Without it the connection would be lost. */
  onRefreshToken: (refreshToken: string) => void | Promise<void>;
}

const DIVISIONS_WITHHELD = 'The list of administrations held a value that is kept secret, so it was not passed on. Connect again.';
const DIVISIONS_SAVE_FAILED =
  'Exact Online gave a new refresh token, but the host could not save it, so the connection cannot be kept. Connect again.';

/**
 * For a host connecting an administration (issue #9): the administrations the
 * connected user can open, with number, name, country and currency, read with
 * the app's credentials and the refresh token of the consent. Exact rotates
 * the refresh token when the access is renewed: the new one goes to
 * `onRefreshToken` before this returns, and the host must save it. Reads only;
 * no tool can switch an instance to another division, so the host picks one
 * here and creates the instance with it. Errors are redacted with these
 * credentials; Exact's own texts are never passed on.
 */
export async function listExactDivisions(options: ExactDivisionsOptions): Promise<{ currentDivision: number; divisions: ExactDivision[] }> {
  const given = givenSecrets(options as unknown as ExactGatewayOptions);
  const guard = new SecretRedactor();
  for (const form of given) guard.addSecret(form);
  try {
    if (typeof (options as Partial<ExactDivisionsOptions> | undefined)?.onRefreshToken !== 'function') {
      throw new ConfigError('listExactDivisions requires options.onRefreshToken: Exact rotates the refresh token, and the new one must be saved.');
    }
    const clientSecret = admittedSecret(options as unknown as ExactGatewayOptions, 'clientSecret');
    const refreshToken = admittedSecret(options as unknown as ExactGatewayOptions, 'refreshToken');
    const { region: _r, clientId: _c, clientSecret: _s, refreshToken: _t, onRefreshToken: hostSave, ...clientOptions } = options;
    // The host's save of a rotated refresh token is awaited before this returns: the client is let go afterwards, so a
    // token the host failed to save would be lost with it. A failed save is our own fixed text, never the host's.
    let saving: Promise<void> = Promise.resolve();
    let saveFailed = false;
    const client = new ExactClient({
      ...clientOptions,
      onRefreshToken: token => {
        saving = saving.then(async () => {
          try {
            await hostSave(token);
          } catch {
            saveFailed = true;
          }
        });
      },
      region: requiredRegion(options as unknown as ExactGatewayOptions),
      clientId: requiredClientId(options as unknown as ExactGatewayOptions),
      clientSecret,
      refreshToken,
      credentialEnv: {},
      allowCustomBaseUrl: clientOptions.allowCustomBaseUrl ?? false,
    });
    for (const form of given) client.redactor.addSecret(form);
    try {
      let read: { currentDivision: number; answer: unknown };
      try {
        read = await client.divisionsOfUser<unknown>();
      } finally {
        await saving;
      }
      if (saveFailed) throw new Error(DIVISIONS_SAVE_FAILED);
      const { currentDivision, answer } = read;
      const { rows } = records(answer);
      const divisions = rows
        .filter(row => isDivision(row.Code))
        .map(row => ({
          division: row.Code as number,
          name: typeof row.Description === 'string' ? row.Description : null,
          country: typeof row.Country === 'string' && /^[A-Z]{2}$/.test(row.Country) ? row.Country : null,
          currency: typeof row.Currency === 'string' && /^[A-Z]{3}$/.test(row.Currency) ? row.Currency : null,
          current: row.Code === currentDivision,
        }));
      // The names are Exact's data: redacted like every result, and withheld whole if a secret is still in them.
      const result = redactDeep(redactDeep({ currentDivision, divisions }, client.redactor), client.redactor) as {
        currentDivision: number;
        divisions: ExactDivision[];
      };
      if (leaksSecret(result, client.redactor)) throw new Error(DIVISIONS_WITHHELD);
      return result;
    } catch (error) {
      throw sealedError(new Error(formatUnknownError(error, client.redactor)), ...given);
    }
  } catch (error) {
    const message = guard.redact(error instanceof Error ? error.message : String(error));
    throw error instanceof ConfigError ? new ConfigError(message) : new Error(message);
  }
}

/**
 * The images of an answer that may leave: JPEG or PNG blocks in form, copied, and none whose bytes (or base64) hold a
 * whole secret of the instance. A secret is printable ASCII, so it is looked for in the bytes as Latin-1 text.
 */
function imagesWithoutSecret(shown: GatewayToolResult['shown'], redactor: SecretRedactor): GatewayImageContent[] {
  if (!Array.isArray(shown)) return [];
  const images: GatewayImageContent[] = [];
  for (const block of shown) {
    if (!block || block.type !== 'image' || typeof block.data !== 'string') continue;
    if (block.mimeType !== 'image/jpeg' && block.mimeType !== 'image/png') continue;
    if (leaksSecret(block.data, redactor) || leaksSecret(Buffer.from(block.data, 'base64').toString('latin1'), redactor)) continue;
    images.push({ type: 'image', data: block.data, mimeType: block.mimeType });
  }
  return images;
}

/** One gateway instance, as returned by createExactGateway. */
export type ExactGateway = ReturnType<typeof createExactGateway>;

/** The data as it came; callTool redacts it and only then copies it as JSON. */
function jsonResult(text: string, structuredContent: unknown): GatewayToolResult {
  return {
    content: [{ type: 'text', text }],
    structuredContent: (structuredContent ?? null) as GatewayJsonValue,
  };
}

/**
 * The redacted data, also as compact JSON in the text block after the summary, as the MCP spec asks of a tool
 * that returns structured content: many clients read only the text. Built from the final, redacted copy, so the
 * text holds exactly `structuredContent` and nothing more. Error results have no data and are left as they are.
 */
function withDataInText(result: GatewayToolResult): GatewayToolResult {
  if (result.isError || result.structuredContent === undefined) return result;
  const [first, ...rest] = result.content;
  const summary = first?.text ?? '';
  return {
    ...result,
    content: [{ type: 'text', text: `${summary}\n\n${JSON.stringify(result.structuredContent)}` }, ...rest],
  };
}

function errorResult(text: string, failure?: GatewayFailure): GatewayToolResult {
  return {
    isError: true,
    content: [{ type: 'text', text }],
    ...(failure ? { failure } : {}),
  };
}

/**
 * The failure metadata as it must be after redaction: on an error result only, a status of 100-599 and a request id
 * still in the form of one (redaction can have changed it). Anything else is dropped, never passed on.
 */
function withFailureInForm(result: GatewayToolResult): GatewayToolResult {
  const { failure, ...rest } = result;
  if (!result.isError || failure === undefined || failure === null || typeof failure !== 'object') return rest;
  const status = failure.httpStatus;
  if (typeof status !== 'number' || !Number.isInteger(status) || status < 100 || status > 599) return rest;
  const requestId = vendorRequestId(failure.requestId);
  return { ...rest, failure: requestId === undefined ? { httpStatus: status } : { httpStatus: status, requestId } };
}
