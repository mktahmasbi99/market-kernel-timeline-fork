# Changelog

## [0.6.0] — MCP Server and Self-Hosted Timeline Management (2026-12-13)

### 🚀 Major feature — MCP Server v0.1.0

- Introduced a provider-independent Model Context Protocol (MCP) server.
- Enabled compatible AI assistants to interact directly with timelines.
- Added seven MCP tools covering listing, searching, reading, creating, editing, deleting and restoring timelines.
- Added support for managing events, periods, timeline settings and image attachments.
- Implemented Cloudflare Access authentication and configurable access scopes.
- Added revision checking to prevent conflicting modifications.
- Introduced verified backups before destructive operations.
- Added timeline recovery, audit logging and client-side confirmation support.
- Added a dedicated MCP Docker image and deployment documentation.

### ✨ Self-hosted application improvements

- Automatic timeline saving to NAS storage.
- Persistent, searchable timeline library.
- Timeline cover images.
- Shared recent timeline history across browsers.
- Individual timeline deletion.
- UUID-based timeline filenames.
- Application update notifications.
- Removal of the remote sample catalog from the NAS container.

### 🛠️ Command-line interface

- Introduced the timeline management CLI.
- Added timeline listing, searching, creation, editing, downloading and restoration.
- Added revision-aware updates and automatic local backups.
- Added media attachment support and preservation of existing images.

### 🔒 Infrastructure and reliability

- Automated MCP Docker image builds and publication.
- Scheduled backup and recovery tooling.
- Improved container startup reliability.
- Expanded automated tests and container smoke tests.
- Improved browser test reliability.
- Added deployment, recovery and contributor documentation.
