# Development and releasing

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

See also [CONTRIBUTING.md](../CONTRIBUTING.md).

## Releasing

1. Bump the version in `package.json`, `server.json` (`version`) and `src/version.ts`; tests and CI check that they agree. Update `CHANGELOG.md`. Merge.
2. Tag the merged commit and push the tag: `git tag vX.Y.Z && git push origin vX.Y.Z`.
3. `release.yml` tests and packs the tarball and attaches it to a GitHub release for the tag; `publish.yml` pushes the `vX.Y.Z` image. Publishing to npm and the MCP Registry is off until the package is on npm; the header of `.github/workflows/release.yml` says how to turn it on.
