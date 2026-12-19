import assert from 'node:assert/strict';
const appRoot = process.env.MCP_APP_ROOT || '/app';
const { buildArchive, inspectArchive } = await import(`${appRoot}/mcp/dist/archive.js`);
const { load } = await import(`${appRoot}/tools/load.mjs`);
const { parseDoc } = await load('core/model');

const { doc, warnings: inputWarnings } = parseDoc({
  format: 'timeline',
  version: 1,
  lang: 'en',
  meta: { id: 'mcp-container-smoke', kind: 'history' },
  title: 'MCP container archive smoke',
  images: {},
  items: [{ id: 'year-zero', kind: 'event', start: { y: 0 }, title: 'Year zero' }],
});
assert.deepEqual(inputWarnings, []);
const archive = await buildArchive(doc);
const result = await inspectArchive(archive);
assert.equal(result.doc.title, 'MCP container archive smoke');
assert.equal(result.doc.items[0].start.y, 0);
assert.deepEqual(result.warnings, []);
process.stdout.write('MCP archive runtime smoke passed.\n');
