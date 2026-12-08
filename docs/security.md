# Security

What the server keeps, how it protects the secrets, and where the responsibility of the client or host begins.

## Data

- **Nothing is stored.** The server keeps no answers, not even briefly in memory between calls. Only the access token lives in memory for its lifetime.
- **Passed on only at the user's request.** Answers go only to the client of the person who called the tool.
- **The audit log** (when enabled) holds ids, dates, codes and flags, never names, amounts or free text.

## Security model

- **One shared identity.** Every caller acts with the rights of the Exact Online user who gave consent. Writes are limited to those in the tool table, and the client refuses any other write path (`ALLOWED_WRITES`) and any write body with bank details or a division (`writeBodyRefusal`) before it is sent.
- **Per-user authorization belongs in front of the server.** The server checks a single bearer token and does not know the end user. For multi-user use, run it behind an identity-aware gateway that decides which users may call which tools, or embed the tools through `./gateway` and pass the caller identity into the audit log.
- **Tool access is not data access.** A gateway controls who may call which tool; every permitted caller still sees everything the connection can see in the division.
- **Writes are off by default.** Write tools are annotated as writes (not read-only); the delete tools are also annotated as destructive and check the record right before the delete. Read-only tools get a client that refuses non-GET requests. When `EXACT_AUDIT_LOG` is set, a write tool does not run unless its start record is written.
- **Upstream content is untrusted input.** Data returned by the API may be written by anyone with access to the administration, and by customers and suppliers. Tool results label it as data.
- **Tokens stay on Exact's site.** Redirects are never followed, the addresses must use `https` on the region's `start.exactonline.*` host, and error messages and audit records are redacted and size-capped.
- **The HTTP transport fails closed.** It refuses to start on a non-loopback address or with any origin allowed unless a token is set, compares tokens in constant time, throttles failed authentication per client address, checks `Origin` and `Host` (DNS rebinding), and caps request bodies.

Report vulnerabilities as described in [SECURITY.md](../SECURITY.md).

## Threat model

What this server guarantees about the secrets (client secret, refresh token, access token), and what it does not. It is the yardstick for every change that touches errors, results or audit.

**Scope.** Guarantees (a), (b) and (c) apply to the embeddable gateway (`./gateway`), the surface a multi-tenant host uses. The standalone MCP server, configured from the environment for one division, keeps best-effort redaction: its errors and audit records are redacted with its secrets, but it is not held to these guarantees.

**Guaranteed:**

- **(a) The secrets never reach anything persisted or shared:** audit sinks and the audit log file, logs, error texts, export hooks or files. Errors are our own texts; audit records and everything a gateway instance returns are redacted with the instance's own secrets before they leave it.
- **(b) No vendor-controlled free text in errors.** An error carries our own fixed text, the HTTP status, numbers we parse (Retry-After), and codes from a fixed list we wrote down (the rate limit that was reached, a record status); never a response body, a vendor message or code, a redirect's `Location`, or the message of an error thrown while reading a response. The outcome texts of processing an invoice or deciding a quotation are reduced to flags. Errors never quote a configuration value.
- **(c) Results go only to the tenant whose credentials they are.** One gateway instance per division; the division is fixed when it is created and is put in every request path by the client; every call runs in a scope of its own; nothing about a tenant is kept in process-wide state.

**Not guaranteed (residual risk):** a vendor that deliberately echoes a secret back in data. Results are redacted on a best-effort basis: the exact secret and its URL- and JSON-encoded forms, in strings, object keys and the string form of numbers and booleans, are replaced by `"‹redacted›"` before anything is serialised. Only the whole secret is matched in a result, an error text or a value `resolveChange` gives: the system's data is passed on as it came, and a text that only shares some characters with a secret is ordinary data. A secret that comes back otherwise transformed (cut short, split into pieces, reversed, re-encoded, hashed) is not recognised. **What leaves a gateway does not hold a secret**: every output is checked in its final form and replaced by a fixed fallback (`src/fallbacks.ts`) when it fails the check. A tool result as a whole (outer fields such as `isError` included) must not hold a whole secret in any of its forms; the tool list, audit records, stderr lines and construction errors must not hold a piece of 6 characters of one. Pieces are looked for only there, never in what goes back to the caller (`SecretRedactor.forRecords`), and a value derived from a secret and something public (base64 of `id:secret`, say) is added with `addDerived`, so it is only ever matched whole.

**Key admission.** A gateway accepts only secrets of printable ASCII (0x21-0x7E) of at least 16 characters that share no piece of 6 characters with a string literal in `src/` (`src/fixed-corpus.generated.ts`, kept up to date by a test). The refusal is a fixed text that never repeats the secret.
