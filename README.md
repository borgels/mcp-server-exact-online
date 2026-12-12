# mcp-server-exact-online

A [Model Context Protocol](https://modelcontextprotocol.io) server for [Exact Online](https://www.exact.com), the online accounting and business software used widely in the Netherlands and Belgium. It lets Claude, or any other MCP-capable assistant, answer questions about one administration (relations, invoices, receivables and payables, the ledger, projects and time) and, when changes are turned on, do the everyday work of a bookkeeper, a salesperson and a project manager in it.

> This is an independent, unofficial project. It is not developed, endorsed or supported by Exact. It uses only Exact Online's public REST API.

- **Reads by default.** Changes run only when you turn them on.
- **Never the risky parts.** Only drafts are deleted, checked right before. The chart of accounts, VAT codes, journals, bank accounts, users and settings are read only or not touched, no tool pays anyone, and bank details are neither shown nor sent.
- **One administration per instance**, in the customer's own country site (`nl`, `be`, `de`, `uk`, `fr`, `es`).
- **Built to be run for others.** Nothing is stored, the secrets are kept out of errors, logs and results, and a host can embed the tools.

## What you can ask

The answers below are shortened. The company, relations and numbers are made up.

**"Which customers are more than 60 days late with payment?"**
> 4 customers owe 38,420.00 EUR older than 60 days: Bakkerij de Molen 14,200.00, Van Dijk Installatie 11,950.00, Studio Noord 7,300.00 and Groenhuis 4,970.00.

Uses `exact_get_aged_receivables`.

**"Book this purchase invoice from Kantoor Direct: 412.50 EUR excl. VAT for office supplies."**
> Purchase invoice 24300187 from Kantoor Direct booked in the purchase journal: 412.50 EUR on account 4100 Office supplies, 86.63 EUR VAT. Nothing is paid.

Uses `exact_create_purchase_entry`.

**"Make an invoice for Studio Noord for 12 hours of consultancy and send it."**
> Invoice 20250412 for Studio Noord, 12 × 95.00 EUR, processed and e-mailed to the customer's own address.

Uses `exact_create_sales_invoice` and `exact_process_sales_invoice`.

**"Write 3.5 hours on project Harbour Lofts for today."**
> 3.5 hours written on Harbour Lofts for today, as a draft.

Uses `exact_create_time_transaction`.

**"What was our result in the first three periods of this financial year?"**
> A profit of 64,800.00 EUR: revenue 412,300.00 and costs 347,500.00.

Uses `exact_get_profit_and_loss`.

## What it covers

| Area | What the assistant can do |
|---|---|
| Relations | Customers, suppliers and contacts: read, create and change (no bank details) |
| Sales | Invoices and credit notes: draft, change (also the lines), process and e-mail; sales entries, orders and quotations with their lines; sales prices; subscriptions (read) |
| Purchases | Book purchase invoices and credit notes; read purchase invoices; create and change purchase orders |
| Bookkeeping | Ledger, journal entries, bank and cash entries, receivables and payables, aged balances, balance sheet and profit and loss; record a payment in the books |
| Items, projects and time | Read, create and change; write time as a draft or submitted |
| Documents | File a document, attach a file, read an attached file |
| Payroll | Employees and employments (read); days and hours worked, ill and on leave |
| Overviews | One customer, one project, or how the business is doing, each in one answer in a fixed form |

Every tool, with what it refuses, is in [docs/tools.md](docs/tools.md).

## Quick start

Requires Node.js 22 or later, an Exact Online app and a connected administration (see [docs/configuration.md](docs/configuration.md#access-to-exact-online)). The package is not on npm; install it from the tarball attached to a [GitHub release](https://github.com/borgels/mcp-server-exact-online/releases) (replace `0.2.0` with the version you want):

```bash
npm install -g https://github.com/borgels/mcp-server-exact-online/releases/download/v0.2.0/mcp-server-exact-online-0.2.0.tgz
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

Add `EXACT_ENABLE_WRITES=true` to allow changes. All settings and the Docker image are in [docs/configuration.md](docs/configuration.md).

## Security in short

- Every caller acts with the rights of the Exact Online user who gave consent. Put per-user access control in a gateway in front of the server, or embed the tools and decide per call.
- Nothing is stored: answers go only to the person who asked, and the audit log holds ids, dates and codes, never names, amounts or free text.
- The secrets stay on Exact's own site and are redacted from errors, logs and results.
- Text from Exact Online, also from customers and suppliers, is untrusted input; results that carry it label it as data, not instructions. Personal data in it reaches the language model your client uses.

What is kept, the security model and the threat model are in [docs/security.md](docs/security.md). Report vulnerabilities as described in [SECURITY.md](SECURITY.md).

## Tools

Every tool, with what it reads or changes and what it refuses, is in [docs/tools.md](docs/tools.md), together with Exact's rate limits, the retries and the sources. The most used lookups answer in a fixed form (an MCP output schema).

## Configuration

Access to Exact Online (the app, the consent and the refresh token), every setting, Docker and the HTTP transport are in [docs/configuration.md](docs/configuration.md).

## Embedding (`./gateway`)

Running the tools inside your own application, with the host's policy, log and its own refresh of Exact's access, is in [docs/embedding.md](docs/embedding.md).

## Threat model

Text from Exact Online is written by customers, suppliers and colleagues, and is treated as data, never as instructions. The threats and how each is met are in [docs/security.md](docs/security.md#threat-model).

## Security model

What is kept (nothing of Exact's answers), what the audit log holds, and how secrets are kept out of errors, logs and results are in [docs/security.md](docs/security.md#security-model).

## Development

Project layout, tests and the shared conformance test are in [docs/development.md](docs/development.md). See also [CONTRIBUTING.md](CONTRIBUTING.md).

## Releasing

Push a tag `vX.Y.Z` that matches `package.json` and `server.json`; the release workflow attaches the tarball to a GitHub release for the tag. Details in [docs/development.md](docs/development.md) and [CHANGELOG.md](CHANGELOG.md).

## License

The code is source-available under the [Functional Source License, Version 1.1, ALv2 Future License](LICENSE) (FSL-1.1-ALv2).

In plain words:

- **Allowed:** reading the code, running it, changing it, using it inside your own organisation (also commercially), using it for non-commercial education and research, and contributing changes back.
- **Not allowed:** making it, or something built from it, available to others as a commercial product or service that competes with it, for example a hosted service with the same functionality.
- **Becomes Apache-2.0:** each version is also licensed under the Apache License 2.0 from two years after it is released.

The terms in [LICENSE](LICENSE) are what apply; this summary does not replace them.
