# Changelog

## 0.4.0

- Files in, the same way as in the other servers (`src/attachments.ts`, shared from the template at v0.10.1):
  `exact_attach_file` checks the file with `decodeFileInput` (strict base64, the size from its length before anything
  is decoded, the type read from the first bytes), and its catalog entry has a `file` mark (`contentBase64`,
  `fileName`, `contentType`, at most 7 MB, `pdf`, `jpeg`, `png`, `gif`, `tiff`, `xml`) so a host can fill the file in
  itself. Text, CSV and Office files (`txt`, `csv`, `xlsx`, `docx`), which the shared code cannot recognise, are taken
  by their name or the given `contentType` once the base64 and size have passed, with a check of their first bytes.
  The name may be any name now; the type's extension is added when it is missing, and a name that says another type is
  refused. The fields are as before, plus an optional `contentType`.
- `exact_create_document` takes the file too (the same fields and mark), so a scanned purchase invoice is filed with
  its file in one call. The file is checked before anything is sent; when Exact refuses it after the document was
  made, the document is kept and the answer says so (`fileNotAttached`).
- Files out as a link: `exact_get_attachment_file` gives, through `./gateway` with the host's `fileLinks`, the file's
  name, type and size and the host's short-lived link instead of the bytes, and shows a small JPEG or PNG (at most
  100 KB) as an image (`shown`). The gateway's new `openFile(tool, ids)` opens the file for the link: the attachment is
  read again in this administration and the file is fetched from Exact's own download address (at most 25 MB), checked
  for the connection's secrets and passed on as a stream. Without `fileLinks` (and on the MCP server) the content
  still comes as base64, at most 5 MB.
- From an entry to its files: purchase and sales entries and transaction lines give `Document` and `DocumentSubject`,
  `exact_list_documents` filters by the entry (`entryId`), and `exact_get_document` lists the files that
  `exact_get_attachment_file` opens. A booked purchase invoice is two lookups from its scanned file.
- Shared files from the template v0.10.1: `src/attachments.ts`, `src/functions.ts`, `src/vendor-message.ts`, their
  tests, `src/batch.ts` and the conformance test, which checks the `file` mark. The CI and release workflows keep this
  server's form, as `server.json` names no npm package yet.

## 0.3.0

- Every field of every change tool has a short title in Danish (JSON Schema `title`), also the fields of lines, so a
  host that shows a change to a person before it is sent can show "Navn", "Bemærkning" or "Kan faktureres" instead of
  the field names. Fields with fixed values list each value in their description. A test fails when a field of a change
  tool has no title (#35).
- `exact_create_account` and `exact_update_account` take the country as an ISO 3166-1 alpha-2 code (`DK`, `NL`, `DE`),
  written in capitals whichever way it is given; a code that is not in ISO 3166-1 is refused before anything is sent
  (#35).
- `exact_get_trial_balance`: the trial balance (saldobalance) for a financial year in a fixed form, read only. Every
  general ledger account, balance sheet and profit and loss alike, with its opening balance (before the first period
  asked for; period 0 holds the opening balances), debit, credit and movement in the periods asked for, and the closing
  balance, with totals, the currency and the dates of the periods. The balance sheet and the profit and loss point to it
  (#35).
- The client secret is admitted from 12 characters: Exact Online's App Center gives an app a client secret of 12
  printable characters, and a gateway could not be created with it (16 were needed). Every other secret still needs
  16. Released on the 0.1 line as 0.1.2.

## 0.2.0

- Lines after the document is made (#6): `exact_change_sales_invoice_lines`, `exact_change_sales_order_lines` and
  `exact_change_quotation_lines` add, change and remove lines of an invoice that is not processed, an order that is open
  or partly delivered, or a quotation that is a draft or open. The document is read and its status checked first, every
  line named must be on it, a sales order line that was delivered or invoiced is refused, and the last line is never
  removed. Each change is sent once; when one fails, the error says what was done before it and nothing after it is sent.
- `exact_list_transaction_lines` gives the VAT code, VAT base and VAT amount and filters by project.
- A line is removed only after the document and the line are read again right before the delete.
- `listExactDivisions` waits for the host to save a rotated refresh token and fails with our own text when it cannot.
- The purchase module (#7): `exact_list_purchase_invoices` and `exact_get_purchase_invoice` (with lines);
  `exact_create_purchase_order`, `exact_update_purchase_order` (open or partly received; the supplier is not changed) and
  `exact_change_purchase_order_lines` (change or remove lines of an open order that were not received or invoiced).
- Bank and cash entries (#8): `exact_create_bank_entry` books a bank or cash statement on general ledger accounts and
  relations; the journal (read right before) decides which. With an opening and a closing balance they must add up to the
  cent. No bank account number is taken or sent, and no money moves. Also `exact_get_bank_entry`,
  `exact_list_cash_entries` and `exact_get_cash_entry`.
- Files, prices, subscriptions and payroll days and hours (#11): `exact_get_attachment_file` fetches one attached file
  (at most 5 MB, base64) from Exact's own download address for that attachment in the instance's division, built by the
  client, never taken from an answer; `exact_list_sales_item_prices`, `exact_create_sales_item_price` and
  `exact_update_sales_item_price`; `exact_list_subscriptions` and `exact_get_subscription` (read only);
  `exact_list_variable_mutations`, `exact_create_variable_mutation` and `exact_update_variable_mutation` for days and
  hours worked, ill and on leave. A payroll component (an amount paid to a person) is never entered or changed.
- For a host (#9): `listExactDivisions` in `./gateway` lists the administrations the connected user can open (number, name,
  country, currency, the current one), and hands the rotated refresh token to `onRefreshToken`. No tool can switch
  division.
- Answers in a fixed form (#13): `exact_get_customer_overview`, `exact_get_project_overview`,
  `exact_get_financial_overview`, `exact_get_debtor_follow_up` (who to chase) and `exact_get_cash_position` (booked
  balances of bank, cash, card and payment accounts) answer an everyday question in one call. Open items keep Exact's
  sign (a credit note lowers what is open) and count items selected for collection; the financial overview compares
  with the same calendar dates a year earlier, found by dates, since two financial years need not have the same
  periods; rejected hours do not count against a project's budget. They and the four reports declare an MCP
  output schema, listed on the MCP server (with `structuredContent`) and in the gateway catalog (`outputSchema`).
  **Changed:** amounts in the reports are now decimal strings with two decimals (`"12400.50"`), not numbers.
- The shared baseline of the server template (#13): the conformance test, the batch module, the pull request checklist
  and CI on Node 22, 24 and 26. The release workflow keeps attaching the tarball to a GitHub release (deliberate
  difference: the package is not on npm). The README has the shared sections again, each pointing to `docs/`.

- The package is not on npm: README and server.json no longer offer `npx`; install from the tarball on the GitHub
  release. `release.yml` attaches the tarball to a release for the tag and skips npm and the MCP Registry until the
  repository variable `NPM_PUBLISH` is `true`.
- New write tool `exact_register_payment`: records in the books that an open receivable or payable was paid, as one
  line in a bank or cash journal (BankEntries or CashEntries) on the open item's own relation and receivables or
  payables account, with the invoice number. The open item is read right before and must be open; the amount is at most
  what is open. It moves no money and takes no bank account, relation or receiver. Change action `register`, record
  `payment`, logged with the kind, the open item, the journal and the date.
- Reports in a fixed form. `exact_get_balance_sheet` and `exact_get_profit_and_loss` read every page of ReportingBalance
  for the year and periods asked for (at most 30 pages) and give per general ledger account the id, code, description,
  debit, credit and amount with the periods added up, totals (the profit and loss with `profit`), the administration's
  currency, and the year, the periods and their first and last date from FinancialPeriods (a financial year need not be
  a calendar year). `exact_get_aged_receivables` and `exact_get_aged_payables` give the names of the four age groups,
  per relation the total and the four amounts, and totals per currency. Amounts are added up in cents. `complete` is
  false when a report has more rows than one answer reads. Exact's own rows are no longer passed on, and these four
  tools no longer take `pageSize` or `pageToken`; `exact_get_balance_sheet` takes `fromPeriod` 0 for the opening
  balances.

## 0.1.1

- Redaction of answers: only whole secrets and their encoded forms (as they are, URL-encoded, JSON-escaped) are removed
  from what goes back to the caller: results, their data, error texts, and the values `resolveChange` gives the host's
  log. This holds for every secret of an instance: the client secret, the refresh token, the access token Exact Online
  gives, a refresh token it rotates and the host's pseudonym key. The system's data is otherwise passed on as it came;
  a result is withheld or a value left out only when it still holds a whole secret. Pieces of a secret are redacted
  only in audit records, log lines and construction errors (`SecretRedactor.forRecords`).
- `SecretRedactor.addDerived`: a value derived from a secret and something that is not secret (base64 of `id:secret`,
  say) is matched whole only. When a replaced access token is let go (`removeSecret`), the rest is rebuilt as it was
  added.
- When one secret contains another, the longer one is replaced first.
- New `test/gateway-whole-secret.test.ts`.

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
