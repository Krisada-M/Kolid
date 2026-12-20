import type {
  DomainExtractContext,
  DomainProvider,
  ExtractedFileResult,
} from "@kolid/kernel/graph-types";

export interface LazyProviderRegistration {
  readonly id: string;
  canHandle(relativePath: string): boolean;
  load(): Promise<DomainProvider>;
}

/**
 * Lazy Domain Registry: providers (and their WASM grammars) are ONLY loaded
 * when a matching file is actually encountered in the repository.
 */
export class LazyDomainRegistry {
  private readonly registrations: LazyProviderRegistration[] = [];
  private readonly loaded = new Map<string, DomainProvider>();

  register(reg: LazyProviderRegistration): void {
    this.registrations.push(reg);
  }

  registerEager(provider: DomainProvider): void {
    this.loaded.set(provider.id, provider);
    this.registrations.push({
      id: provider.id,
      canHandle: (p) => provider.canHandle(p),
      load: async () => provider,
    });
  }

  getLoadedProviderIds(): string[] {
    return [...this.loaded.keys()];
  }

  async extractFile(ctx: DomainExtractContext): Promise<ExtractedFileResult | undefined> {
    const match = this.registrations.find((r) => r.canHandle(ctx.relativePath));
    if (match === undefined) {
      return undefined;
    }

    let provider = this.loaded.get(match.id);
    if (provider === undefined) {
      provider = await match.load();
      this.loaded.set(match.id, provider);
    }

    if (provider.maxFileBytes !== undefined && ctx.sizeBytes > provider.maxFileBytes) {
      return undefined;
    }

    return provider.extract(ctx);
  }
}
