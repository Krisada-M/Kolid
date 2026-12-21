import type {
  DomainExtractContext,
  DomainProvider,
  ExtractedFileResult,
  ModuleRefContext,
} from "@kolid/kernel/graph-types";

export interface LazyProviderRegistration {
  readonly id: string;
  /** Matcher metadata recorded in the Base Store so read paths can classify files without loading providers. */
  readonly extensions?: readonly string[] | undefined;
  readonly fileNames?: readonly string[] | undefined;
  readonly excludedFileNames?: readonly string[] | undefined;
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
    if (this.registrations.some((existing) => existing.id === reg.id)) {
      throw new Error(`Domain provider "${reg.id}" is already registered`);
    }
    this.registrations.push(reg);
  }

  registerEager(provider: DomainProvider): void {
    this.register({
      id: provider.id,
      extensions: provider.extensions,
      fileNames: provider.fileNames,
      excludedFileNames: provider.excludedFileNames,
      canHandle: (p) => provider.canHandle(p),
      load: async () => provider,
    });
    this.loaded.set(provider.id, provider);
  }

  getLoadedProviderIds(): string[] {
    return [...this.loaded.keys()];
  }

  /** Union of registered extensions, exact file names, and excluded file names, sorted and de-duplicated. */
  getMatcherMetadata(): { extensions: string[]; fileNames: string[]; excludedFileNames: string[] } {
    const extensions = new Set<string>();
    const fileNames = new Set<string>();
    const excludedFileNames = new Set<string>();
    for (const reg of this.registrations) {
      for (const ext of reg.extensions ?? []) extensions.add(ext);
      for (const name of reg.fileNames ?? []) fileNames.add(name);
      for (const name of reg.excludedFileNames ?? []) excludedFileNames.add(name);
    }
    return {
      extensions: [...extensions].sort(),
      fileNames: [...fileNames].sort(),
      excludedFileNames: [...excludedFileNames].sort(),
    };
  }

  private match(relativePath: string): LazyProviderRegistration | undefined {
    const fileName = relativePath.slice(relativePath.lastIndexOf("/") + 1);
    return this.registrations.find(
      (r) => r.canHandle(relativePath) && !(r.excludedFileNames?.includes(fileName) ?? false),
    );
  }

  /**
   * Resolves with the referencing file's provider. Only already-loaded providers answer: a
   * link target is parsed in the same run, which loads the provider for its callers too.
   */
  resolveModule(ctx: ModuleRefContext): string | undefined {
    const match = this.match(ctx.relativePath);
    return match === undefined ? undefined : this.loaded.get(match.id)?.resolveModule?.(ctx);
  }

  async extractFile(ctx: DomainExtractContext): Promise<ExtractedFileResult | undefined> {
    const match = this.match(ctx.relativePath);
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
