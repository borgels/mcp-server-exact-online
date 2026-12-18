# Tools

Every tool, what it refuses, and how the server deals with Exact Online's limits.

## All tools

| Tool | Purpose |
|---|---|
| `exact_check_connection` | Whether Exact accepts the access and the connected user can open the administration; on failure a reason code and what to do. |
| `exact_get_division` | The administration: number, name, country, currency, status, VAT and Chamber of Commerce number. |
| `exact_list_accounts` / `exact_get_account` | Relations (customers, suppliers, prospects), by name or code. |
| `exact_create_account` / `exact_update_account` *(write)* | Create or change a relation (no bank details), with its country as an ISO 3166-1 alpha-2 code; the change answers with the old values. |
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
| `exact_list_transaction_lines` | The general ledger: booked lines of all journals, with VAT code, VAT base and VAT amount; filter by account, relation or project. |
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
| `exact_list_documents` / `exact_get_document` / `exact_list_document_types` | Documents (also those of one entry, `entryId`) and the ids, names and sizes of their files. Purchase and sales entries and transaction lines name their `Document`. |
| `exact_create_document` / `exact_attach_file` *(write)* | File a document, with its file in the same call or attached afterwards (at most 7 MB): PDF, JPEG, PNG, GIF, TIFF and XML, read from the file itself, and TXT, CSV, XLSX and DOCX by name or given type. The base64 is strict, and the file is checked before anything is sent. |
| `exact_get_balance_sheet` / `exact_get_profit_and_loss` | A financial year's balance sheet or profit and loss in a fixed form: per account debit, credit and amount over the periods asked for, totals (with profit), the currency, and the year, periods and their dates (a financial year need not be a calendar year). |
| `exact_get_trial_balance` | The trial balance (saldobalance) for a financial year in a fixed form: every account with opening balance, debit, credit, movement and closing balance over the periods asked for, totals, the currency, and the year, periods and their dates. |
| `exact_list_employees` / `exact_list_employments` | Employees and employments, read only; private details and identification numbers are not listed. |
| `exact_change_sales_invoice_lines` / `exact_change_sales_order_lines` / `exact_change_quotation_lines` *(write)* | Add, change and remove lines of an invoice that is not processed, an order that is open or partly delivered (never a line delivered or invoiced), or a quotation that is a draft or open. Each change is sent once; on a failure the error says what was done before it. |
| `exact_list_purchase_invoices` / `exact_get_purchase_invoice` | Purchase invoices in the purchase module, with lines. |
| `exact_create_purchase_order` / `exact_update_purchase_order` *(write)* | Create a purchase order with lines; change the header of one that is open or partly received. The supplier is not changed. |
| `exact_change_purchase_order_lines` *(write)* | Change or remove lines of an open purchase order that were not received or invoiced. Exact takes no new line on an existing order. |
| `exact_get_bank_entry` / `exact_list_cash_entries` / `exact_get_cash_entry` | Bank and cash entries with their lines. |
| `exact_create_bank_entry` *(write)* | Book a bank or cash statement on general ledger accounts and relations; the journal decides which. Opening balance plus lines must make the closing balance. No bank account number is taken or sent, and no money moves. |
| `exact_get_attachment_file` | One attached file. Through `./gateway` with the host's `fileLinks`: its name, type and size and a short-lived link, and a small JPEG or PNG as an image; the gateway's `openFile` opens it (at most 25 MB). Otherwise its content as base64 (at most 5 MB). Always fetched from Exact's own download address for that attachment in this administration. Nothing is kept. |
| `exact_list_sales_item_prices` / `exact_create_sales_item_price` / `exact_update_sales_item_price` *(write)* | Sales prices of items and price agreements with a customer or project. |
| `exact_list_subscriptions` / `exact_get_subscription` | Subscriptions (recurring invoicing) with their lines. Read only. |
| `exact_list_variable_mutations` / `exact_create_variable_mutation` / `exact_update_variable_mutation` *(write)* | Payroll days and hours of a period: worked, ill, on leave. A payroll component (an amount paid to a person) is never entered or changed. |
| `exact_get_customer_overview` | One customer in a fixed form: what they owe per currency and how much is overdue, the latest invoices, open quotations and orders. |
| `exact_get_project_overview` | One project in a fixed form: budget, hours by status and per employee, hours left, value of the hours. |
| `exact_get_financial_overview` | The result for a financial year and range of periods (a running year up to the period of today) against the same calendar dates last year, found by dates since two financial years need not have the same periods, and today's aged receivables and payables per currency, in a fixed form. |
| `exact_get_debtor_follow_up` | Who to chase: every customer with something past due, open and overdue per currency, the number of overdue invoices, the oldest and its days overdue, the largest first. Credit notes lower the amounts. |
| `exact_get_cash_position` | The booked balance of every bank, cash, credit card and payment service account at the end of a period, with the total. |

Nine tools answer in a fixed form (an MCP output schema): the four reports and the five overviews. Amounts there are decimal strings with two decimals (`"12400.50"`) next to a currency code, added up in cents; dates are ISO dates; a value Exact did not give is `null`. An answer that does not fit the form is passed on as text, never refused.

Every change to an existing record reads it first and checks its status: a processed, booked, sent or decided record is refused with our own text, and nothing is sent. A delete answers with `deleted` and the record's number and status under `before`. Answers keep Exact's field names, with Exact's dates (`/Date(...)/`) as ISO dates and OData's `__metadata` and links to related records left out. Lists give at most 60 records a page and a `nextPageToken` for the next.

Not covered yet (see the repository's issues): creating purchase invoices in the purchase module (purchase invoices are booked with `exact_create_purchase_entry`); changing subscriptions; payroll components. An embedding host lists the administrations a connection can open with `listExactDivisions` from `./gateway`.

## Rate limits and retries

Exact Online allows 60 calls a minute and 5,000 calls a day per division, no parallel calls, at most 60 records per page, and blocks a key for a while after too many errors in an hour. The client sends one request at a time, at most 55 in any minute, and reads Exact's own counters (`X-RateLimit-Minutely-Remaining`, `X-RateLimit-Remaining` and their resets): while the minute is used up it waits when that fits in its retry budget, and while the day is used up it sends nothing and says so. Reads are retried on 429, 502, 503 and 504 and on transient network errors, honouring `Retry-After`, within a budget of 10 seconds, and never for the day limit. **A change is sent exactly once**: Exact has no idempotency key, so a change that got a 429, a 5xx, a timeout or a network error is never sent again, and the error says whether Exact may have made it.

## Sources

Everything here is built from Exact Online's public documentation; no Exact account was used to build it, and the tests run against a fake Exact Online with answers shaped as documented.

- The REST API reference: <https://start.exactonline.nl/docs/HlpRestAPIResources.aspx> and the page of each resource (`HlpRestAPIResourcesDetails.aspx?name=...`).
- OAuth 2.0, limits and the App Center: Exact's developer knowledge base, <https://support.exactonline.com/community/s/knowledge-base>.
- Developer terms: Exact Online Connectivity Terms and Conditions.
