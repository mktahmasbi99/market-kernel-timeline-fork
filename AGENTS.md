# Market Kernel Timeline contributor instructions

## Development

- Use Node.js 22 or newer and install dependencies with `npm ci`.
- Run `npm run check` before pushing code changes. It runs type checking, unit tests, the build, and browser tests. Install Chrome or set `CHROME` to its executable path to run the browser tests.
- For the web app build with the sample catalog, run `npm run build -- --library library`. The deployable PWA is generated in `build/pages/`.
- Follow the existing TypeScript and browser test conventions. Keep generated output, credentials, and personal timelines out of commits.

## Branches and releases

- Use `dev` for development and pull-request validation. Send proposed stable promotions from `dev` to `master`. The maintainers decide when to merge.
- The container workflow publishes public `:dev` images from `dev` and `:latest` images from `master` after validation. Keep the long-lived `dev` branch after a promotion.
- For commits made with OpenAI Codex, preserve the configured Git author and add the trailer below. Add it only if Codex contributed to that commit.

  `Co-authored-by: OpenAI Codex <267193182+codex@users.noreply.github.com>`

## Timeline files and catalog

- The editor is a static PWA. User timelines are portable `.timeline` ZIP archives with `timeline.json` and optional media.
- Preserve the ability to open and save existing timelines. Use `node tools/check.mjs FILE.timeline` to validate generated or modified files.
- The optional sample shelf is defined by `library/index.json`. Preserve the packaged shelf when changing the container build unless the change explicitly calls for a different catalog.
