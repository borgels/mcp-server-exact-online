# Configuration

Access to Exact Online, every setting, and the Docker image.

## Access to Exact Online

The server uses Exact Online's OAuth 2.0 authorization code flow for an app registered in the Exact App Center:

1. The integrator registers an app (a developer subscription with Exact is needed to connect other companies' administrations) with a redirect URI. The client id and secret are kept in the host's secret store or the server environment, never in a repository.
2. A person with access to the administration signs in to Exact Online on their country site and gives the app consent.
3. The host keeps the refresh token from that, the country site and the division (the administration's number, from `Me.CurrentDivision` or the Divisions list).

The server exchanges the refresh token, with the client id and secret in the form body, at `https://start.exactonline.<country>/api/oauth2/token` for an access token of ten minutes, and renews it 30 seconds before it expires (Exact refuses a renewal sooner than 570 seconds after the last). **Exact hands out a new refresh token at every renewal, and the old one stops working**; a refresh token not used for 30 days expires. The server uses the new token at once and gives it to the host (`onRefreshToken` on the gateway), or writes it back to `EXACT_REFRESH_TOKEN_FILE`. A refresh token belongs to the user's consent and covers every division the user can open: a host should keep one renewal at a time per refresh token, so two instances (also for two divisions of the same consent) never renew the same one.

## Settings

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

## Docker and HTTP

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
