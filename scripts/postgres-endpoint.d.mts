export declare function resolvePostgresEndpoint(
  operatingSystem: string,
  networkAddresses: Readonly<Record<string, { readonly IPAddress?: string }>>,
  publishedEndpoint: string,
  defaultNetwork: string,
): { readonly host: string; readonly port: number };
