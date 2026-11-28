import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { test } from 'node:test';
import postcss from 'postcss';

const root = resolve(import.meta.dirname, '../..');

function findUnscopedSelectors(styles) {
  const unscoped = [];
  postcss.parse(styles).walkRules(rule => {
    for (const selector of rule.selectors) {
      if (!/^\.tenant-ui(?:$|[\s.#:[>+~])/.test(selector.trim())) unscoped.push(selector.trim());
    }
  });
  return unscoped;
}

test('selector isolation check catches multiline and grouped element selectors', () => {
  assert.deepEqual(findUnscopedSelectors(`
    .tenant-ui table,
    table,
    .tenant-ui th { color: red; }
    @media (max-width: 600px) {
      .tenant-ui td,
      tbody tr { display: block; }
    }
  `), ['table', 'tbody tr']);
});

test('tenant React styles scope global element rules under the package root', () => {
  const styles = readFileSync(resolve(root, 'packages/tenant-react/src/styles.css'), 'utf8');
  assert.deepEqual(findUnscopedSelectors(styles), []);
  assert.match(styles, /\.tenant-ui\.tenant-layout\s*\{/);
  assert.match(styles, /\.tenant-ui\.tenant-screen\s*\{/);
  const app = readFileSync(resolve(root, 'packages/tenant-react/src/admin-app.tsx'), 'utf8');
  assert.match(app, /className="tenant-ui tenant-layout"/);
  assert.match(app, /className="tenant-ui tenant-screen/);
});
