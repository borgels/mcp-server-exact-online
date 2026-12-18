# Embedding (`./gateway`)

## Gateway

A host application can run the tools in-process instead of over MCP:

```ts
import { createExactGateway, exactToolCatalog } from 'mcp-server-exact-online/gateway';

const gateway = createExactGateway({
  division: connection.division,
  region: connection.region, // 'nl', 'be', 'de', 'uk', 'fr' or 'es'
  clientId: app.clientId,
  clientSecret: app.clientSecret,
  refreshToken: connection.refreshToken,
  onRefreshToken: token => saveForConnection(token),
  policy: { enableWrites: true, disabledTools: [] },
});
const result = await gateway.callTool('list_sales_invoices', { status: 20 }, { caller: 'user-1' });
```

- **Explicit credentials.** `division`, `region`, `clientId`, `clientSecret` and `refreshToken` are required; a missing value throws when the gateway is created. The secrets pass key admission. A gateway never reads `EXACT_*` credentials or addresses from the environment, so one tenant cannot silently fall back to the process's credentials. The stdio and HTTP transports still read them from the environment.
- **Save every new refresh token.** Exact rotates the refresh token at every renewal; `onRefreshToken` is called with the new one as soon as Exact hands it out (the call does not wait for a promise it returns, and a callback that fails does not fail the call). A host that does not save it loses the connection.
- **One instance per connection.** Keep one gateway instance per refresh token in the process and reuse it for every call, and save the token from `onRefreshToken` before you create a new instance for that connection (for example after a restart). Exact refuses a renewal sooner than 570 seconds after the last one, so a second instance with the same refresh token cannot renew it, and one that renews with an old token loses the connection.
- **Several tenants in one process.** Create one gateway per division; divisions that share a consent share its refresh token, so renew it for one of them at a time. The limits of calls are per instance. Each instance redacts error text, tool results and audit records with its own secrets only; no secret is kept in a process-wide registry, and a dropped instance releases them.
- **Instance policy from the host.** Pass `policy` to `createExactGateway`: `enableWrites` (default false), `disabledTools` (must name known tools) and `audit`, a function that receives each audit record instead of `EXACT_AUDIT_LOG` (without it the instance writes no audit; a write tool does not run if the sink throws on its start record). An instance with `policy` reads none of `EXACT_ENABLE_WRITES`, `EXACT_DISABLED_TOOLS`, `EXACT_AUDIT_LOG` or `EXACT_ALLOW_CUSTOM_BASE_URL`. Each call runs in a scope of its own, and every audit record is redacted as a whole with the instance's own secrets before the sink sees it. The limits (`EXACT_TIMEOUT_MS`, ...) are still read from the environment. Per-user and per-tenant authorization is the host's job.
- **Result format.** A successful `callTool` result has `structuredContent` and one text block: a short summary, a blank line, and the same data as compact JSON. An error result has only its text, and, when Exact answered with an HTTP error (or a redirect, which is refused), `failure: { httpStatus, requestId? }`. Never the response body, Exact's error code or message.
- **Changes for a host log.** `resolveExactChange(tool, input)` (and `gateway.resolveChange`) says what a write will change before it is sent: the action (`create`, `update`, `delete`, `process`, `book`, `register`, `accept`, `reject`, `attach`), the record and only GUIDs, dates, numbers, codes, counts, flags and the names of changed fields, never names, amounts or texts. No tool moves money, so `movesMoney` and `requiresConfirmation` are false for all.
- **Files.** A tool that puts a file into Exact (`attach_file`, `create_document`) has a `file` mark in the catalog: `{ field: 'contentBase64', nameField: 'fileName', typeField: 'contentType', maxBytes, types }`, so a host can fill the file in itself (for example one it copies from another system); the server checks it again. Pass `fileLinks` to `createExactGateway` to have `get_attachment_file` answer with a link instead of the bytes: it is called with `{ tool, ids: { attachmentId }, fileName, contentType, sizeBytes? }` and returns `{ url, expiresAt }` (an https link). When the link is opened, call `gateway.openFile(tool, ids, context)`: it checks and audits the call as one of that tool, reads the attachment again and gives `{ ok: true, body, fileName, contentType, sizeBytes? }` with `body` a stream, or `{ ok: false, result }`. A small JPEG or PNG comes as an image in the result's `shown`. Nothing is kept.
- **Tool catalog.** `exactToolCatalog` is a frozen list of every tool: `name` (without the `exact_` prefix), `title`, `description`, `riskLevel` (`read`, `write` or `destructive`), `enabledByDefault`, `inputSchema` (JSON Schema), `broad` (false for every tool here), `requiresConfirmation`, `change` and `upstream`, the API requests the tool may make (`access`, `method` and path template, `{division}` being the instance's own). It is generated from the same tool table as the MCP server.

## Choosing the administration (`listExactDivisions`)

When a person connects, the host has a refresh token but no division yet. `listExactDivisions({ region, clientId, clientSecret, refreshToken, onRefreshToken })` reads `Me.CurrentDivision` and the `system/Divisions` list in it, and gives every administration the connected user can open: `division` (the number), `name`, `country`, `currency` and `current` (the one the user works in by default). Exact rotates the refresh token when the access is renewed: the new one goes to `onRefreshToken` before the call returns, and the host saves it before it creates a gateway instance with the chosen division. Reads only; no tool can switch an instance to another division. Errors hold our own text only, never Exact's or a secret.
