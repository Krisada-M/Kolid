export type Provenance =
  | "scip_exact"
  | "ast_syntax"
  | "cross_boundary_exact"
  | "cross_boundary_inferred"
  | "git_cochange";

export type ParseStatus = "ok" | "failed";

export interface CanonicalNode {
  symbolUri: string;
  name: string;
  kind: string;
  startLine: number;
  endLine: number;
  provenance: Provenance;
  confidence: number;
  metadata?: Record<string, unknown> | undefined;
}

export interface CanonicalEdge {
  sourceUri: string;
  targetUri: string;
  kind: string;
  line?: number | undefined;
  col?: number | undefined;
  provenance: Provenance;
  confidence: number;
}

export interface UnresolvedRefInput {
  sourceUri: string;
  targetName: string;
  nameTail: string;
  line?: number | undefined;
  col?: number | undefined;
}

export interface ObjectMemberInput {
  keyPath: string;
  valuePreview?: string | undefined;
}

export interface ExtractedFileResult {
  relativePath: string;
  domainId: string;
  parseStatus: ParseStatus;
  parseError?: string | undefined;
  nodes: CanonicalNode[];
  edges: CanonicalEdge[];
  unresolvedRefs: UnresolvedRefInput[];
  objectMembers: ObjectMemberInput[];
}

export interface DomainExtractContext {
  repoRoot: string;
  relativePath: string;
  sourceText: string;
  sizeBytes: number;
}

export interface ModuleRefContext {
  repoRoot: string;
  /** Repo-relative path of the file holding the reference. */
  relativePath: string;
  specifier: string;
}

export interface DomainProvider {
  readonly id: string;
  readonly extensions: readonly string[];
  readonly fileNames?: readonly string[] | undefined;
  /** Exact file names the provider deliberately skips even though their extension matches. */
  readonly excludedFileNames?: readonly string[] | undefined;
  readonly maxFileBytes?: number | undefined;
  canHandle(relativePath: string): boolean;
  extract(ctx: DomainExtractContext): Promise<ExtractedFileResult> | ExtractedFileResult;
  /** Repo-relative file a module specifier points to; `undefined` for external or unknown modules. */
  resolveModule?(ctx: ModuleRefContext): string | undefined;
}

export interface ImpactHop {
  depth: number;
  sourceUri: string;
  targetUri: string;
  kind: string;
  filePath: string;
  provenance: Provenance;
  confidence: number;
}

export type RiskLevel = "LOW" | "MEDIUM" | "HIGH" | "UNKNOWN";

export interface ImpactResult {
  targetUri: string;
  risk: RiskLevel;
  riskNote?: string | undefined;
  hops: ImpactHop[];
  truncated: boolean;
  partial: boolean;
}
