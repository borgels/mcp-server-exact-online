# mcp-server-exact-online

A [Model Context Protocol](https://modelcontextprotocol.io) server for [Exact Online](https://www.exact.com), the online accounting and business software used widely in the Netherlands and Belgium. It lets an MCP client (Claude or any other MCP-capable assistant) read the relations, sales invoices, sales and purchase entries, sales and purchase orders, quotations, receivables and payables, general ledger, items, projects, time, documents, reports and payroll of one Exact Online administration (division) and, when enabled, do the everyday work in it: keep relations, contacts, items and projects, draft and process sales invoices, book purchase invoices, sales entries and journal entries, make sales orders and quotations, write time, and file documents.

> This is an independent, unofficial project. It is not developed, endorsed or supported by Exact. It uses only Exact Online's public REST API.

- Read-only by default; writes are opt-in per instance. Which writes a person may make is the embedding host's decision; the server covers the API a bookkeeper, a salesperson, a project manager and the people who write time use every day.
- Deletion is only of drafts, checked on the record right before the delete: a sales invoice that is not processed, a draft quotation, a time entry that is a draft. Nothing booked, processed, sent or with history is deleted. The chart of accounts, VAT codes, journals, bank accounts, users, roles and settings are read only or not touched. No tool pays anyone (registering a payment records one that has happened, in the books only), no tool takes a receiver of money or mail, and bank details are neither shown nor sent, whatever the configuration.
- One division per instance: every request is made in it (`/api/v1/{division}/...`), and no tool input can name another.
- The customer's country site (`nl`, `be`, `de`, `uk`, `fr`, `es`) sets the API and token addresses.
- Two transports: stdio for local clients, stateless streamable HTTP for containers and gateways.
- Embeddable: the `./gateway` export exposes the same tools, validation, policy and audit to a host application.

## Tools

| Tool | Purpose |
|---|---|
| `exact_check_connection` | Whether Exact accepts the access and the connected user can open the administration; on failure a reason code and what to do. |
| `exact_get_division` | The administration: number, name, country, currency, status, VAT and Chamber of Commerce number. |
| `exact_list_accounts` / `exact_get_account` | Relations (customers, suppliers, prospects), by name or code. |
| `exact_create_account` / `exact_update_account` *(write)* | Create or change a relation (no bank details); the change answers with the old values. |
| `exact_list_contacts` / `exact_get_contact` | Contact persons at relations. |
| `exact_create_contact` / `exact_update_contact` *(write)* | Add or change a contact person. |
| `exact_list_sales_invoices` / `exact_get_sales_invoice` | Sales invoices and credit notes in the invoicing module, with lines. |
| `exact_create_sales_invoice` *(write)* | Create a sales invoice or credit note with item lines; it stays open until processed. |
| `exact_update_sales_invoice` *(write)* | Change header fields of an invoice that is not processed. |
| `exact_process_sales_invoice` *(write)* | Process an invoice: Exact books it and makes the document, and with `sendEmail` e-mails it to the customer's own address (no receiver can be given). |
| `exact_delete_sales_invoice_draft` *(delete)* | Delete an invoice that is not processed (status 10 or 20). |
| `exact_list_sales_entries` / `exact_get_sales_entry` | Booked sales entries, with lines. |
| `exact_create_sales_entry` *(write)* | Book a sales invoice or credit note directly in a sales journal. |
| `exact_list_purchase_entries` / `exact_get_purchase_entry` | Booked purchase invoices and credit notes, with lines. |
| `exact_create_purchase_entry` *(write)* | Book a purchase invoice or credit note from a supplier; pays no one. |
| `exact_list_sales_orders` / `exact_get_sales_order` | Sales orders, with lines. |
| `exact_create_sales_order` / `exact_update_sales_order` *(write)* | Create a sales order; change one that is open or partly delivered. |
| `exact_list_purchase_orders` / `exact_get_purchase_order` | Purchase orders. |
| `exact_list_quotations` / `exact_get_quotation` | Quotations, with lines. |
| `exact_create_quotation` / `exact_update_quotation` *(write)* | Create a quotation; change one that is a draft or open. |
| `exact_accept_quotation` / `exact_reject_quotation` *(write)* | Record the customer's decision; accepting can make a sales order or invoice. No e-mail is sent. |
| `exact_delete_quotation_draft` *(delete)* | Delete a draft quotation. |
| `exact_list_receivables` / `exact_list_payments` | What customers owe and what is owed to suppliers, invoice by invoice. Read only. |
| `exact_register_payment` *(write)* | Record in the books that an open invoice was paid: one bank or cash journal line on the open item's own relation and account, with the invoice number. Moves no money; no bank account, relation or receiver can be given. |
| `exact_get_aged_receivables` / `exact_get_aged_payables` | Outstanding amounts per relation by age group, in a fixed form: the age group names, per relation the total and four amounts, totals per currency. |
| `exact_list_transaction_lines` | The general ledger: booked lines of all journals. |
| `exact_list_general_journal_entries` / `exact_get_general_journal_entry` | General (memorial) journal entries, with lines. |
| `exact_create_general_journal_entry` *(write)* | Book a general journal entry; the lines must balance. |
| `exact_list_bank_entries` | Bank statements booked in bank journals. Read only. |
| `exact_list_gl_accounts` / `exact_list_vat_codes` / `exact_list_journals` / `exact_list_payment_conditions` | The chart of accounts, VAT codes, journals and payment conditions, read only (bank account numbers left out). |
| `exact_list_items` / `exact_get_item` | Items. |
| `exact_create_item` / `exact_update_item` *(write)* | Create or change an item. |
| `exact_list_projects` / `exact_get_project` | Projects. |
| `exact_create_project` / `exact_update_project` *(write)* | Create or change a project. |
| `exact_list_time_transactions` | Time entries. |
| `exact_create_time_transaction` / `exact_update_time_transaction` *(write)* | Write time on a project or customer as a draft or submitted; change a draft or rejected entry. |
| `exact_delete_time_transaction_draft` *(delete)* | Delete a time entry that is a draft. |
| `exact_list_documents` / `exact_get_document` / `exact_list_document_types` | Documents and the names and sizes of their files. |
| `exact_create_document` / `exact_attach_file` *(write)* | File a document and attach a file to it (at most 7 MB). |
| `exact_get_balance_sheet` / `exact_get_profit_and_loss` | A financial year's balance sheet or profit and loss in a fixed form: per account debit, credit and amount over the periods asked for, totals (with profit), the currency, and the year, periods and their dates (a financial year need not be a calendar year). |
| `exact_list_employees` / `exact_list_employments` | Employees and employments, read only; private details and identification numbers are not listed. |

Every change to an existing record reads it first and checks its status: a processed, booked, sent or decided record is refused with our own text, and nothing is sent. A delete answers with `deleted` and the record's number and status under `before`. Answers keep Exact's field names, with Exact's dates (`/Date(...)/`) as ISO dates and OData's `__metadata` and links to related records left out. Lists give at most 60 records a page and a `nextPageToken` for the next.

Not covered yet (see the repository's issues): changing the lines of a sales invoice, order or quotation after it is made; purchase invoices and purchase orders in the purchase module (create and change); bank and cash entries (create); downloading a file; sales item prices; subscriptions; payroll mutations; a helper that lists the divisions a connection can open.

## Access to Exact Online

The server uses Exact Online's OAuth 2.0 authorization code flow for an app registered in the Exact App Center:

1. The integrator registers an app (a developer subscription with Exact is needed to connect other companies' administrations) with a redirect URI. The client id and secret are kept in the host's secret store or the server environment, never in a repository.
2. A person with access to the administration signs in to Exact Online on their country site and gives the app consent.
3. The host keeps the refresh token from that, the country site and the division (the administration's number, from `Me.CurrentDivision` or the Divisions list).

The server exchanges the refresh token, with the client id and secret in the form body, at `https://start.exactonline.<country>/api/oauth2/token` for an access token of ten minutes, and renews it 30 seconds before it expires (Exact refuses a renewal sooner than 570 seconds after the last). **Exact hands out a new refresh token at every renewal, and the old one stops working**; a refresh token not used for 30 days expires. The server uses the new token at once and gives it to the host (`onRefreshToken` on the gateway), or writes it back to `EXACT_REFRESH_TOKEN_FILE`. A refresh token belongs to the user's consent and covers every division the user can open: a host should keep one renewal at a time per refresh token, so two instances (also for two divisions of the same consent) never renew the same one.

## Data

- **Nothing is stored.** The server keeps no answers, not even briefly in memory between calls. Only the access token lives in memory for its lifetime.
- **Passed on only at the user's request.** Answers go only to the client of the person who called the tool.
- **The audit log** (when enabled) holds ids, dates, codes and flags, never names, amounts or free text.

## Quick start

Requires Node.js 22 or later, an Exact Online app and a connected administration (see [Access to Exact Online](#access-to-exact-online)). The package is not on npm; install it from the tarball attached to a [GitHub release](https://github.com/borgels/mcp-server-exact-online/releases) (replace `0.1.1` with the version you want):

```bash
npm install -g https://github.com/borgels/mcp-server-exact-online/releases/download/v0.1.1/mcp-server-exact-online-0.1.1.tgz
```

This puts the `mcp-server-exact-online` command (the stdio server) on your PATH. Or build from source:

```bash
git clone https://github.com/borgels/mcp-server-exact-online.git
cd mcp-server-exact-online
npm ci
npm run build
# the stdio server is then: node dist/transports/stdio.js
```

Claude Code:

```bash
claude mcp add exact-online \
  --env EXACT_REGION=nl --env EXACT_DIVISION=<division> --env EXACT_CLIENT_ID=<client id> \
  --env EXACT_CLIENT_SECRET=<client secret> --env EXACT_REFRESH_TOKEN_FILE=<path to a file with the refresh token> \
  -- mcp-server-exact-online
```

Claude Desktop (`claude_desktop_config.json`), or any client that launches stdio servers:

```json
{
  "mcpServers": {
    "exact-online": {
      "command": "mcp-server-exact-online",
      "env": {
        "EXACT_REGION": "nl",
        "EXACT_DIVISION": "<division>",
        "EXACT_CLIENT_ID": "<client id>",
        "EXACT_CLIENT_SECRET": "<client secret>",
        "EXACT_REFRESH_TOKEN_FILE": "<path to a file with the refresh token>"
      }
    }
  }
}
```

From a source checkout, use `"command": "node"` with `"args": ["/path/to/mcp-server-exact-online/dist/transports/stdio.js"]` instead.

### Docker and HTTP

Images are published to `ghcr.io/borgels/mcp-server-exact-online`: `latest` and the commit SHA from `main`, and `vX.Y.Z` for release tags. The container serves streamable HTTP at `/mcp` on port 3000, plus an unauthenticated `GET /healthz`.

```bash
TOKEN=$(openssl rand -hex 32); echo "$TOKEN"
docker run -d --name exact-mcp -p 127.0.0.1:3000:3000 \
  -v exact-data:/data -e EXACT_REFRESH_TOKEN_FILE=/data/refresh-token \
  -e EXACT_REGION=nl -e EXACT_DIVISION=<division> -e EXACT_CLIENT_ID=<client id> -e EXACT_CLIENT_SECRET=<client secret> \
  -e MCP_HTTP_TOKEN="$TOKEN" \
  ghcr.io/borgels/mcp-server-exact-online:latest

claude mcp add --transport http exact-online http://127.0.0.1:3000/mcp \
  --header "Authorization: Bearer $TOKEN"
```

To keep an audit log in the container, mount a writable directory and point `EXACT_AUDIT_LOG` into it (e.g. `-v exact-audit:/audit -e EXACT_AUDIT_LOG=/audit/audit.jsonl`); the image runs as the `node` user and `/app` is not writable.

Clients send `Authorization: Bearer <MCP_HTTP_TOKEN>`. The server will not start on a non-loopback address without a token of at least 32 characters. It does not terminate TLS; run it behind a reverse proxy or gateway that does.

## Configuration

Configuration is read from the environment (see `.env.example`). Invalid numbers, booleans, URLs and unknown tool names stop the server at startup. Booleans accept `true`/`false`, `1`/`0`, `yes`/`no` and `on`/`off`.

### Upstream API

| Variable | Default | Description |
|---|---|---|
| `EXACT_DIVISION` | – | **Required.** The division (administration) number. |
| `EXACT_REGION` | `nl` | The customer's country site: `nl`, `be`, `de`, `uk`, `fr` or `es`. |
| `EXACT_CLIENT_ID` | – | **Required.** Client id of the Exact Online app. |
| `EXACT_CLIENT_SECRET` | – | **Required.** Client secret of the Exact Online app. |
| `EXACT_REFRESH_TOKEN` | – | The refresh token. Set this or `EXACT_REFRESH_TOKEN_FILE`. |
| `EXACT_REFRESH_TOKEN_FILE` | – | A file that holds the refresh token; each new one is written back to it (owner-only). |
| `EXACT_BASE_URL` | the region's site, e.g. `https://start.exactonline.nl` | Base URL of the API. Must be `https` on the region's site (loopback `http` is allowed for local mocks). |
| `EXACT_TOKEN_URL` | `<base URL>/api/oauth2/token` | Token address. |
| `EXACT_ALLOW_CUSTOM_BASE_URL` | `false` | Allow addresses other than the region's site. |
| `EXACT_TIMEOUT_MS` | `30000` | Timeout per request attempt. |
| `EXACT_MAX_CALLS_PER_MINUTE` | `55` | Most requests in any 60 seconds (Exact allows 60 per division). |
| `EXACT_MAX_RESPONSE_BYTES` | `10485760` | Largest response body read (at most 100 MB). |

### Access control

| Variable | Default | Description |
|---|---|---|
| `EXACT_ENABLE_WRITES` | `false` | Enable the write tools. |
| `EXACT_DISABLED_TOOLS` | – | Comma-separated tool names to disable, with or without the `exact_` prefix. |
| `EXACT_AUDIT_LOG` | – | Path of a JSONL audit log: one record per tool call start, finish and error, with GUIDs, dates, codes and flags in clear text, no free text or search, the number of lines of a document, duration, status and the caller passed by an embedding host. Write tools refuse to run if the log cannot be written. |

### HTTP transport

| Variable | Default | Description |
|---|---|---|
| `MCP_HTTP_TOKEN` | – | Bearer token, at least 32 printable ASCII characters (also on loopback). Required unless bound to loopback. |
| `MCP_HTTP_HOST` or `HOST` | `127.0.0.1` (`0.0.0.0` in the image) | Bind address; `MCP_HTTP_HOST` takes precedence. |
| `PORT` | `3000` | Listen port. |
| `MCP_ALLOWED_ORIGINS` | localhost origins | Comma-separated browser origins allowed to call the server. |
| `MCP_ALLOW_ANY_ORIGIN` | `false` | Allow any origin; requires a token. |
| `MCP_ALLOWED_HOSTS` | loopback names on a loopback bind | Comma-separated accepted `Host` header names. |
| `MCP_MAX_BODY_BYTES` | `10485760` | Maximum request body. |
| `MCP_AUTH_FAILURE_LIMIT`, `MCP_AUTH_FAILURE_WINDOW_MS` | `20`, `60000` | Failed-authentication limit per client address; `0` disables it. |
| `MCP_HTTP_ALLOW_UNAUTHENTICATED` | `false` | Permit a non-loopback bind without a token. Only for isolated networks. |

## Rate limits and retries

Exact Online allows 60 calls a minute and 5,000 calls a day per division, no parallel calls, at most 60 records per page, and blocks a key for a while after too many errors in an hour. The client sends one request at a time, at most 55 in any minute, and reads Exact's own counters (`X-RateLimit-Minutely-Remaining`, `X-RateLimit-Remaining` and their resets): while the minute is used up it waits when that fits in its retry budget, and while the day is used up it sends nothing and says so. Reads are retried on 429, 502, 503 and 504 and on transient network errors, honouring `Retry-After`, within a budget of 10 seconds, and never for the day limit. **A change is sent exactly once**: Exact has no idempotency key, so a change that got a 429, a 5xx, a timeout or a network error is never sent again, and the error says whether Exact may have made it.

## Embedding (`./gateway`)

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
- **Tool catalog.** `exactToolCatalog` is a frozen list of every tool: `name` (without the `exact_` prefix), `title`, `description`, `riskLevel` (`read`, `write` or `destructive`), `enabledByDefault`, `inputSchema` (JSON Schema), `broad` (false for every tool here), `requiresConfirmation`, `change` and `upstream`, the API requests the tool may make (`access`, `method` and path template, `{division}` being the instance's own). It is generated from the same tool table as the MCP server.

## Threat model

What this server guarantees about the secrets (client secret, refresh token, access token), and what it does not. It is the yardstick for every change that touches errors, results or audit.

**Scope.** Guarantees (a), (b) and (c) apply to the embeddable gateway (`./gateway`), the surface a multi-tenant host uses. The standalone MCP server, configured from the environment for one division, keeps best-effort redaction: its errors and audit records are redacted with its secrets, but it is not held to these guarantees.

**Guaranteed:**

- **(a) The secrets never reach anything persisted or shared:** audit sinks and the audit log file, logs, error texts, export hooks or files. Errors are our own texts; audit records and everything a gateway instance returns are redacted with the instance's own secrets before they leave it.
- **(b) No vendor-controlled free text in errors.** An error carries our own fixed text, the HTTP status, numbers we parse (Retry-After), and codes from a fixed list we wrote down (the rate limit that was reached, a record status); never a response body, a vendor message or code, a redirect's `Location`, or the message of an error thrown while reading a response. The outcome texts of processing an invoice or deciding a quotation are reduced to flags. Errors never quote a configuration value.
- **(c) Results go only to the tenant whose credentials they are.** One gateway instance per division; the division is fixed when it is created and is put in every request path by the client; every call runs in a scope of its own; nothing about a tenant is kept in process-wide state.

**Not guaranteed (residual risk):** a vendor that deliberately echoes a secret back in data. Results are redacted on a best-effort basis: the exact secret and its URL- and JSON-encoded forms, in strings, object keys and the string form of numbers and booleans, are replaced by `"‹redacted›"` before anything is serialised. Only the whole secret is matched in a result, an error text or a value `resolveChange` gives: the system's data is passed on as it came, and a text that only shares some characters with a secret is ordinary data. A secret that comes back otherwise transformed (cut short, split into pieces, reversed, re-encoded, hashed) is not recognised. **What leaves a gateway does not hold a secret**: every output is checked in its final form and replaced by a fixed fallback (`src/fallbacks.ts`) when it fails the check. A tool result as a whole (outer fields such as `isError` included) must not hold a whole secret in any of its forms; the tool list, audit records, stderr lines and construction errors must not hold a piece of 6 characters of one. Pieces are looked for only there, never in what goes back to the caller (`SecretRedactor.forRecords`), and a value derived from a secret and something public (base64 of `id:secret`, say) is added with `addDerived`, so it is only ever matched whole.

**Key admission.** A gateway accepts only secrets of printable ASCII (0x21-0x7E) of at least 16 characters that share no piece of 6 characters with a string literal in `src/` (`src/fixed-corpus.generated.ts`, kept up to date by a test). The refusal is a fixed text that never repeats the secret.

## Security model

- **One shared identity.** Every caller acts with the rights of the Exact Online user who gave consent. Writes are limited to those in the tool table, and the client refuses any other write path (`ALLOWED_WRITES`) and any write body with bank details or a division (`writeBodyRefusal`) before it is sent.
- **Per-user authorization belongs in front of the server.** The server checks a single bearer token and does not know the end user. For multi-user use, run it behind an identity-aware gateway that decides which users may call which tools, or embed the tools through `./gateway` and pass the caller identity into the audit log.
- **Tool access is not data access.** A gateway controls who may call which tool; every permitted caller still sees everything the connection can see in the division.
- **Writes are off by default.** Write tools are annotated as writes (not read-only); the delete tools are also annotated as destructive and check the record right before the delete. Read-only tools get a client that refuses non-GET requests. When `EXACT_AUDIT_LOG` is set, a write tool does not run unless its start record is written.
- **Upstream content is untrusted input.** Data returned by the API may be written by anyone with access to the administration, and by customers and suppliers. Tool results label it as data.
- **Tokens stay on Exact's site.** Redirects are never followed, the addresses must use `https` on the region's `start.exactonline.*` host, and error messages and audit records are redacted and size-capped.
- **The HTTP transport fails closed.** It refuses to start on a non-loopback address or with any origin allowed unless a token is set, compares tokens in constant time, throttles failed authentication per client address, checks `Origin` and `Host` (DNS rebinding), and caps request bodies.

Report vulnerabilities as described in [SECURITY.md](SECURITY.md).

## Sources

Everything here is built from Exact Online's public documentation; no Exact account was used to build it, and the tests run against a fake Exact Online with answers shaped as documented.

- The REST API reference: <https://start.exactonline.nl/docs/HlpRestAPIResources.aspx> and the page of each resource (`HlpRestAPIResourcesDetails.aspx?name=...`).
- OAuth 2.0, limits and the App Center: Exact's developer knowledge base, <https://support.exactonline.com/community/s/knowledge-base>.
- Developer terms: Exact Online Connectivity Terms and Conditions.

## Development

```bash
npm run dev          # stdio transport
npm run dev:http     # HTTP transport on 127.0.0.1:3000
npm run typecheck
npm test
npm run build
```

Project layout:

| Path | Contents |
|---|---|
| `src/tools/exact.ts` | Shared tool table (MCP and gateway), policy and audit wrapper. |
| `src/exact/resources.ts` | The collections, the reads, the OData filters and how every answer is cleaned. |
| `src/exact/changes.ts` | The changes, with the status checks before each. |
| `src/exact/client.ts` | Upstream client: OAuth, regions, the division in every path, allowed writes, rate limits, retries. |
| `src/exact/` | Policy, audit, tool annotations, value rules. |
| `src/transports/` | stdio and HTTP entry points; HTTP auth, origin and host checks. |
| `src/gateway.ts` | Embeddable entry point (`./gateway` export). |
| `src/config-env.ts` | Validated environment readers. |

## Releasing

1. Bump the version in `package.json`, `server.json` (`version`) and `src/version.ts`; tests and CI check that they agree. Update `CHANGELOG.md`. Merge.
2. Tag the merged commit and push the tag: `git tag vX.Y.Z && git push origin vX.Y.Z`.
3. `release.yml` tests and packs the tarball and attaches it to a GitHub release for the tag; `publish.yml` pushes the `vX.Y.Z` image. Publishing to npm and the MCP Registry is off until the package is on npm; the header of `.github/workflows/release.yml` says how to turn it on.

## License

The code is source-available under the [Functional Source License, Version 1.1, ALv2 Future License](LICENSE) (FSL-1.1-ALv2).

In plain words:

- **Allowed:** reading the code, running it, changing it, using it inside your own organisation (also commercially), using it for non-commercial education and research, and contributing changes back.
- **Not allowed:** making it, or something built from it, available to others as a commercial product or service that competes with it, for example a hosted service with the same functionality.
- **Becomes Apache-2.0:** each version is also licensed under the Apache License 2.0 from two years after it is released.

The terms in [LICENSE](LICENSE) are what apply; this summary does not replace them.
