const groups = {
  dependencies: ['fastify', 'react', 'react-dom'],
  devDependencies: ['@types/react', '@types/react-dom'],
};

/** 将 clean-host 的框架版本绑定到仓库 lockfile 的实际解析结果。 */
export function applyLockedPeerDependencies(manifest, lockPackages) {
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
    throw new Error('AI_INTEGRATION_MANIFEST_GROUP_INVALID');
  }
  for (const group of Object.keys(groups)) {
    const value = manifest[group];
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      throw new Error('AI_INTEGRATION_MANIFEST_GROUP_INVALID');
    }
  }
  for (const [group, names] of Object.entries(groups)) {
    for (const name of names) {
      const version = lockPackages[`node_modules/${name}`]?.version;
      if (typeof version !== 'string' || !version) throw new Error('AI_INTEGRATION_LOCKED_DEPENDENCY_MISSING');
      manifest[group][name] = version;
    }
  }
  return manifest;
}
