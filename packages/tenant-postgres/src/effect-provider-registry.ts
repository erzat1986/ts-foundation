const providersByService = new WeakMap<object, ReadonlySet<string>>();

export function registerEffectProviders(service: object, providerIds: Iterable<string>): void {
  providersByService.set(service, new Set(providerIds));
}

export function isRegisteredEffectProvider(service: object, providerId: string): boolean {
  return providersByService.get(service)?.has(providerId) ?? false;
}
