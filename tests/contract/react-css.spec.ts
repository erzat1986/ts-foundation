import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

test('tenant-react table styles stay inside the tenant UI root', () => {
  const styles = readFileSync(new URL('../../packages/tenant-react/src/styles.css', import.meta.url), 'utf8');
  assert.match(styles, /\.tenant-ui\s+table\s*\{/);
  assert.doesNotMatch(styles, /(?:^|,)\s*(?:table|th|td|tbody\s+tr)\b/m);
});
