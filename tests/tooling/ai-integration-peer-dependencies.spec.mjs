import assert from 'node:assert/strict';
import test from 'node:test';
import { applyLockedPeerDependencies } from '../../scripts/ai-integration-peer-dependencies.mjs';

test('clean-host framework dependencies use the workspace lock resolution', () => {
  const manifest = { dependencies: {}, devDependencies: {} };
  const lockPackages = {
    'node_modules/fastify': { version: '5.12.8' },
    'node_modules/react': { version: '19.3.0' },
    'node_modules/react-dom': { version: '19.3.0' },
    'node_modules/@types/react': { version: '19.3.0' },
    'node_modules/@types/react-dom': { version: '19.3.0' },
  };

  applyLockedPeerDependencies(manifest, lockPackages);

  assert.deepEqual(manifest, {
    dependencies: { fastify: '5.12.8', react: '19.3.0', 'react-dom': '19.3.0' },
    devDependencies: { '@types/react': '19.3.0', '@types/react-dom': '19.3.0' },
  });
});

test('clean-host fails closed when a pinned peer is missing from the lockfile', () => {
  assert.throws(() => applyLockedPeerDependencies({ dependencies: {}, devDependencies: {} }, {}), {
    message: 'AI_INTEGRATION_LOCKED_DEPENDENCY_MISSING',
  });
});

test('clean-host reports malformed peer groups before mutating the package manifest', () => {
  const lockPackages = {
    'node_modules/fastify': { version: '5.12.8' },
    'node_modules/react': { version: '19.3.0' },
    'node_modules/react-dom': { version: '19.3.0' },
    'node_modules/@types/react': { version: '19.3.0' },
    'node_modules/@types/react-dom': { version: '19.3.0' },
  };
  const malformed = { devDependencies: {} };
  assert.throws(() => applyLockedPeerDependencies(malformed, lockPackages), {
    message: 'AI_INTEGRATION_MANIFEST_GROUP_INVALID',
  });
  assert.deepEqual(malformed, { devDependencies: {} });
});
