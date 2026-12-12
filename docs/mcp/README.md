# MarketKernel Timelines MCP

This package adds a provider independent MCP server over Streamable HTTP. It reuses the timeline archive validator and writer, preserves image files and unknown document fields, checks revisions before writes, and stores a verified copy of the previous archive before each edit or restore.

## Current status

The server and example container configuration are implementation artifacts. Cloudflare routing, Access policy and Managed OAuth are not configured. Do not publish the endpoint until the dedicated route is protected and discovery, JWT validation, and unauthorized access have passed the live checks in `private/marketkernel-mcp-handover.md`.

`docs/mcp/compose.test.example.yml` runs the isolated OAuth test service first. It has only a read-only connectivity check and an ephemeral write/read-back store restricted to `codex-test-` keys. It has no timeline API settings, timeline token, timeline network, data mounts, backup volume, or audit volume. Use this service to verify Cloudflare OAuth and ChatGPT before switching the existing dedicated route to the production service.

Cloudflare Access Managed OAuth is an authentication provider at the HTTP edge. Its clients receive an opaque OAuth token; Access forwards a signed `Cf-Access-Jwt-Assertion` to the origin. This service verifies the JWT signature against the team's rotating public keys and requires the configured issuer, application audience, expiry, subject, and exact owner email. The MCP protocol implementation does not depend on ChatGPT or any model provider.

## Tools

- `list_timelines` lists IDs, titles and revisions.
- `search_timelines` searches titles and event/period text.
- `read_timeline` returns the validated document and warnings.
- `create_timeline` creates a new archive and accepts JPEG, PNG or WebP attachments as base64; each image is normalized to WebP.
- `apply_timeline_changes` changes timeline settings, adds/edits events or periods, removes at most one item per call with an explicit confirmation flag, and adds images. It requires the exact current revision.
- `restore_timeline_backup` restores a named verified backup after checking the current revision; it also saves the current archive before restoring.

There is no tool to delete a whole timeline or to delete backups. Every write is limited to 100 item changes and requires a revision read. Archive replacements use the API's `If-Match` check. The backup must be written, fsynced, read back, hash-checked and parsed before a replacement starts. Backup or audit-write failures stop the operation. Audit records contain operation, caller email, opaque timeline ID, revision, backup ID and result; they do not contain document text, access assertions or the timeline API token.

## Local development

Use Node.js 22 or newer:

```sh
npm ci
npm ci --prefix mcp
npm --prefix mcp run build
npm --prefix mcp test
```

The MCP tests cover Access JWT validation (issuer, audience and owner), archive round trips, year zero, image preservation/attachments, private verified backups, and the isolated test store. The repository's `npm run check` remains the required full check before code is pushed.

## Container configuration

`mcp/Dockerfile` builds a separate image. `.dockerignore` excludes `private/`, secrets, personal `.timeline` archives, dependencies and generated output. `docs/mcp/compose.example.yml` is an example only; do not apply it until the host's live networks and OMV source of truth have been rechecked.

The service requires an explicit scope. Start with `TIMELINE_SCOPE=limited` and `TIMELINE_ALLOWED_IDS` set to the one disposable timeline ID. Listing, reading, search and edits are filtered through that allowlist; creating timelines and seeing all archives remain disabled until a separately reviewed `TIMELINE_SCOPE=all` change after the rollout tests pass. The service has no published host port. It joins the existing Cloudflare connector network and the timeline app network so `cloudflared` can reach the MCP path and the server can reach `http://timeline`. The health check listens on container loopback only. It does not mount `/data/timelines`, the Docker socket, host configuration, or the tunnel token. It runs as the image's unprivileged `node` user with a read-only root filesystem, dropped capabilities, and separate persistent backup and audit volumes.

Before deploying, create the timeline API token file on Mosvault outside the repository and restrict it to the service account (`0600`). The MCP container reads it through `TIMELINE_TOKEN_FILE`; it does not need a Cloudflare management token. Set `ACCESS_ISSUER`, `ACCESS_AUDIENCE`, `ACCESS_ALLOWED_EMAIL` and `MCP_ALLOWED_HOST` from the exact Access application and owner policy. Never place secrets in Compose YAML, command arguments or this repository.

The service also needs durable, protected Docker volumes for `/data/backups` and `/var/log/marketkernel-mcp`. Include them in the host backup routine and verify a recovery before production. Existing `.timeline` data remains on the existing timeline service mount. `MCP_ALLOWED_ORIGINS` is a comma-separated origin allowlist; add only client origins actually observed in live requests if the client sends an `Origin` header.

## Cloudflare and OAuth setup

Use the existing token-authenticated Cloudflare Tunnel and its connector. Do not edit or recreate other tunnel routes. First verify the tunnel, the target zone, availability of `timeline-mcp.mosvault.online`, and Zero Trust feature entitlements in the signed-in dashboard. If a capability is paid or requires a plan upgrade, stop without enabling it. Initial checks found the existing tunnel healthy, no DNS conflict, and the account on Zero Trust Free; live OAuth behavior still needs proof.

Configure a dedicated MCP server application for this single hostname, protected by an Access policy that permits only the owner. Enable Managed OAuth only for this server and keep a short access-token lifetime. Record its team issuer and Application Audience (AUD) tag in private service configuration. Add a dedicated public hostname route to the existing tunnel with origin service `http://timeline-mcp:8080`; preserve the incoming `/mcp` path. Do not expose the timeline API, files, backups, audit interface, health check, or admin UI. The route and DNS record must be removable independently without changing existing ingress.

Cloudflare documents Managed OAuth as requiring RFC 8707 support and instructs the MCP origin to validate `Cf-Access-Jwt-Assertion`. The live client test must still verify the actual metadata endpoints, issuer, audience, owner email, access-token lifetime, ChatGPT OAuth flow and behavior of unauthenticated callers.

## Recovery and rollback

To roll back the service, remove only the dedicated `timeline-mcp.mosvault.online` route and its DNS record, then stop/remove the MCP container. Keep the Cloudflare connector and all existing routes running. Preserve backup and audit volumes until recovery is complete. To restore an archive, use `restore_timeline_backup` with the current revision and a backup ID for the same timeline; the operation creates a verified backup of the current file first. If the MCP service is unavailable, use the existing timeline CLI restore procedure with the same revision check and backup archive.

Revoke the dedicated Access application/policy and its OAuth grants to withdraw client access. There is no Cloudflare management token in the service. Remove any temporary scoped Cloudflare management token after the specific dashboard/API task and verify revocation in the dashboard.
