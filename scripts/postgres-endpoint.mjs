import { isIPv4, isIPv6 } from 'node:net';

/** Select one unambiguous Compose endpoint reachable from the current Linux/WSL process. */
export function resolvePostgresEndpoint(operatingSystem, networkAddresses, publishedEndpoint, defaultNetwork) {
  if (/docker desktop/i.test(operatingSystem)) {
    const endpoints = publishedEndpoint.trim().split(/\r?\n/).filter(Boolean);
    const bindings = endpoints.map(endpoint => {
      const match = /^(.+):(\d+)$/.exec(endpoint.trim());
      if (!match) return { host: '', port: NaN };
      const rawHost = match[1];
      const host = rawHost.startsWith('[') && rawHost.endsWith(']') ? rawHost.slice(1, -1) : rawHost;
      if (!(isIPv4(host) || isIPv6(host))) return { host: '', port: NaN };
      return { host, port: Number(match[2]) };
    });
    const port = bindings[0]?.port;
    if (bindings.length === 0 || bindings.some(binding => binding.port !== port || !binding.host)) throw new Error('PG_TEST_PUBLISHED_PORT_INVALID');
    if (!Number.isSafeInteger(port) || port < 1 || port > 65_535) throw new Error('PG_TEST_PUBLISHED_PORT_INVALID');
    const host = bindings.find(binding => !['0.0.0.0', '::'].includes(binding.host))?.host;
    return { host: host ?? '127.0.0.1', port };
  }
  const bridgeAddress = networkAddresses?.[defaultNetwork]?.IPAddress;
  if (!isIPv4(bridgeAddress)) throw new Error('PG_TEST_BRIDGE_ADDRESS_INVALID');
  return { host: bridgeAddress, port: 5432 };
}
