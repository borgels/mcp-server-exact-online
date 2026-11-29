import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { readFileSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { ConfigError, readEnvString } from './config-env.js';
import { ExactClient, type ExactClientOptions } from './exact/client.js';
import { registerTools } from './tools/exact.js';
import { PACKAGE_VERSION } from './version.js';

export interface CreateServerOptions {
  client?: ExactClient;
  clientOptions?: ExactClientOptions;
}

let defaultClient: ExactClient | undefined;

/**
 * Process-wide client built from the environment. Sharing it means the
 * outbound concurrency limit applies across all sessions, also when a server
 * instance is created per HTTP request.
 */
export function getDefaultClient(): ExactClient {
  defaultClient ??= new ExactClient(refreshTokenFileOptions());
  return defaultClient;
}

/**
 * EXACT_REFRESH_TOKEN_FILE: a file that holds the refresh token. Exact hands out
 * a new refresh token at every renewal and the old one stops working, so the
 * standalone server reads the token from the file at start and writes each new
 * one back (owner-only), and a restart goes on with the newest. Without it the
 * new token lives in memory only, and EXACT_REFRESH_TOKEN must be renewed by
 * hand after a restart.
 */
function refreshTokenFileOptions(): ExactClientOptions {
  const file = readEnvString('EXACT_REFRESH_TOKEN_FILE');
  if (!file) return {};
  let refreshToken: string | undefined;
  try {
    refreshToken = readFileSync(file, 'utf8').trim() || undefined;
  } catch {
    throw new ConfigError('EXACT_REFRESH_TOKEN_FILE could not be read.');
  }
  return {
    ...(refreshToken ? { refreshToken } : {}),
    onRefreshToken: token => writeFile(file, `${token}\n`, { encoding: 'utf8', mode: 0o600 }),
  };
}

export function createServer(options: CreateServerOptions = {}): McpServer {
  const server = new McpServer({
    name: 'exact',
    version: PACKAGE_VERSION,
  });

  const client =
    options.client ?? (options.clientOptions ? new ExactClient(options.clientOptions) : getDefaultClient());
  registerTools(server, client);

  return server;
}
