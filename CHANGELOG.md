# Changelog

## 0.1.0

First version, built from Exact Online's public REST API reference.

- Reads: the administration, relations and contact persons, sales invoices (with lines), sales and purchase entries
  (with lines), sales orders and purchase orders, quotations, receivables and payables, aged receivables and
  payables, transaction lines, general journal entries, bank entries, the chart of accounts, VAT codes, journals and
  payment conditions (read only), items, projects, time entries, documents and document types, the balance sheet and
  profit and loss (ReportingBalance), employees and employments (read only).
- Changes in everyday work (off unless writes are enabled): create and change relations (never bank details) and
  contact persons; create, change and process sales invoices (processing books the invoice and can e-mail it to the
  customer's own address); book sales entries, purchase invoices and balanced general journal entries; create and
  change sales orders, quotations, items and projects; accept or reject quotations; write and change time; create
  documents and attach files.
- Deletion only of drafts (sales invoices that are not processed, draft quotations, time entries that are a draft),
  checked right before the delete. Nothing booked, processed or sent is deleted; the chart of accounts,
  VAT codes, journals, bank accounts, users, roles and settings are never changed; no payment run; no tool names a
  receiver of money or mail; bank details and identification numbers are neither shown nor sent.
- One division per instance: the client puts it in every request path, and no tool can name another. The customer's
  country site (nl, be, de, uk, fr, es) sets the addresses.
- Exact Online's limits: one request at a time, at most 55 a minute, Exact's own minute and day counters respected;
  reads retried on 429 and 5xx within a budget; a change is sent exactly once.
- OAuth 2.0 with a refresh token that Exact rotates at every renewal: the new token is handed to the host
  (`onRefreshToken`) or written back to `EXACT_REFRESH_TOKEN_FILE`. The token request is never sent twice when it
  may have reached Exact, and a 401 renews the access token only when Exact allows a renewal (570 s after the last).
- `check_connection` gives `connected: false` with a fixed reason code and a sentence when the connection fails.
- Embeddable gateway (`./gateway`) with the tool catalog, the upstream requests each tool makes, and what each
  change is for a host log (`resolveExactChange`).
