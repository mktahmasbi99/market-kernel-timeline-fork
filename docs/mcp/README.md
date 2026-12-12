# MarketKernel Timelines MCP

This package adds a provider independent MCP server over Streamable HTTP. It reuses the timeline archive validator and writer, preserves image files and unknown document fields, checks revisions before writes, and stores a verified copy of the previous archive before each edit or restore.

## Current status

The provider-independent server is implemented on `dev`; the container workflow builds, smoke-tests and publishes it as the `mcp-dev` tag in the existing GHCR package. The dedicated Cloudflare Access app and tunnel route are live on Zero Trust Free. ChatGPT has completed Managed OAuth/DCR and owner MFA; authenticated tool discovery and ephemeral write/read-back passed. The route currently targets the isolated test container, which has no timeline credentials or data. Production remains disconnected pending authorization to use the current timeline API bearer and testing against one disposable timeline. See the Git-ignored `private/marketkernel-mcp-handover.md` for current state and rollback details.

`docs/mcp/compose.test.example.yml` defines the isolated OAuth test service. It has only a read-only connectivity check and an ephemeral write/read-back store restricted to `codex-test-` keys. It has no timeline API settings, timeline token, timeline network, data mounts, backup volume, or audit volume. This service has passed Cloudflare OAuth and ChatGPT connectivity, tool discovery and disposable write/read-back; the public route remains on it until production checks finish.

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

The service requires an explicit scope. Start with `TIMELINE_SCOPE=limited` and `TIMELINE_ALLOWED_IDS` set to the one disposable timeline ID. Listing, reading, search and edits are filtered through that allowlist; creating timelines and seeing all archives remain disabled until a separately reviewed `TIMELINE_SCOPE=all` change after the rollout tests pass. The service has no published host port. It joins the existing Cloudflare connector network and the timeline app network so `cloudflared` can reach the MCP path and the server can reach `http://timeline`. Because that internal Docker service name uses plain HTTP, set `TIMELINE_API_HTTP_HOSTS=timeline` explicitly; the shared API client rejects other non-loopback HTTP hosts and ports. Use HTTPS for any other API host. The health check listens on container loopback only. It does not mount `/data/timelines`, the Docker socket, host configuration, or the tunnel token. It runs as the image's unprivileged `node` user with a read-only root filesystem, dropped capabilities, and separate persistent backup and audit volumes.

Before deploying, obtain authorization before sharing the current timeline API bearer with this service. The API has one server-wide token and no per-timeline token scopes. Keep the token file outside the repository in a root-only directory with mode `0600`, owned by the numeric UID of the unprivileged container process. Mount it read-only at `TIMELINE_TOKEN_FILE`; never place its value in Compose YAML, environment variables, command arguments, logs or this repository. The MCP container does not need a Cloudflare management token. Set `ACCESS_ISSUER`, `ACCESS_AUDIENCE`, `ACCESS_ALLOWED_EMAIL` and `MCP_ALLOWED_HOST` from the dedicated Access application and owner policy. Start with `TIMELINE_SCOPE=limited` and one disposable timeline ID.

The service also needs durable, protected Docker volumes for `/data/backups` and `/var/log/marketkernel-mcp`. The existing daily Haven job does not include Docker volumes or timeline archives. `mcp/deploy/marketkernel-mcp-backup.sh` and its systemd unit/timer provide a separate daily archive of the existing timeline volume and both MCP volumes to an already-mounted second disk. The job fails closed if that disk or any volume is unavailable, pauses only the MCP container while taking the consistent copy, verifies the compressed archive, extracts it to temporary storage and compares its contents, then resumes the service. It never prunes old backups. Install and run it before production; verify the recovery path. The current snapshot is on the same host, so it does not protect against loss of the host or both disks. `MCP_ALLOWED_ORIGINS` is a comma-separated origin allowlist; add only client origins actually observed in live requests if the client sends an `Origin` header.

## Cloudflare and OAuth setup

Use the existing token-authenticated Cloudflare Tunnel and its connector. Do not edit or recreate other tunnel routes. The dedicated `timeline-mcp.mosvault.online` hostname, owner-only Access policy, app-specific MFA and Managed OAuth are already configured on Zero Trust Free. Live OAuth, signed assertion validation and isolated ChatGPT tool calls passed. No paid plan or upgrade prompt appeared.

The existing dedicated MCP Access application is protected by the owner-email policy and app-specific MFA. Its issuer is `https://mosvault.cloudflareaccess.com`; its AUD is recorded in the private handover. The route and DNS record are independently removable without changing existing ingress. At the time of writing, the public route targets the isolated test container; keep it there until production backup/recovery and limited-scope timeline tests pass. Do not expose the timeline API, files, backups, audit interface, health check, or admin UI.

The live test confirmed the OAuth authorization-server and protected-resource metadata, Cloudflare issuer/resource, unauthenticated 401 challenge, ChatGPT DCR/PKCE and owner MFA flow, and acceptance of Cloudflare's signed assertion by the MCP service. The test tools work over Streamable HTTP. No OIDC userinfo endpoint was advertised; it is not required by this service because the Access JWT contains the allowed owner identity.

## Recovery and rollback

To roll back the service, remove only the dedicated `timeline-mcp.mosvault.online` route and its DNS record, then stop/remove the MCP container. Keep the Cloudflare connector and all existing routes running. Preserve backup and audit volumes until recovery is complete. To restore an archive, use `restore_timeline_backup` with the current revision and a backup ID for the same timeline; the operation creates a verified backup of the current file first. If the MCP service is unavailable, use the existing timeline CLI restore procedure with the same revision check and backup archive.

Revoke the dedicated Access application/policy and its OAuth grants to withdraw client access. There is no Cloudflare management token in the service. Remove any temporary scoped Cloudflare management token after the specific dashboard/API task and verify revocation in the dashboard.
