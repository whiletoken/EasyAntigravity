const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { resolveWindowsPowerShell, buildWindowsArchiveScript } = require('../scripts/package.cjs');

test('resolveWindowsPowerShell prefers pwsh and falls back to powershell', () => {
  assert.equal(resolveWindowsPowerShell(() => {}), 'pwsh');
  assert.equal(resolveWindowsPowerShell(() => { throw new Error('ENOENT'); }), 'powershell');
});

test('buildWindowsArchiveScript stops on error and isolates PS 5.1 archive module', () => {
  const compress = buildWindowsArchiveScript('compress');
  assert.match(compress, /\$ErrorActionPreference = 'Stop'/);
  assert.match(compress, /\$PSVersionTable\.PSVersion\.Major -lt 6/);
  assert.match(compress, /Import-Module -Name \$archiveModule -Force/);
  assert.match(compress, /Compress-Archive -LiteralPath \$env:EASYAG_ARCHIVE_SRC -DestinationPath \$env:EASYAG_ARCHIVE_DST -Force/);

  const extract = buildWindowsArchiveScript('extract');
  assert.match(extract, /\$ErrorActionPreference = 'Stop'/);
  assert.match(extract, /Expand-Archive -LiteralPath \$env:EASYAG_ARCHIVE_SRC -DestinationPath \$env:EASYAG_ARCHIVE_DST -Force/);
});

test('package.cjs CLI help exits cleanly', () => {
  const output = execFileSync(process.execPath, [path.resolve(__dirname, '../scripts/package.cjs'), '--help'], {
    encoding: 'utf8'
  });
  assert.match(output, /EasyAntigravity Build & Package Tool/);
});
