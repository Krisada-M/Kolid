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

/** The files extraction may consult: the worktree, or the tree of the commit being indexed. */
export interface RepoFiles {
  /** Paths are repo-relative and `/`-separated; `""` is the repo root. */
  isFile(path: string): boolean;
  isDirectory(path: string): boolean;
  /** Names of the directories directly under `path`. */
  subdirectories(path: string): string[];
  /** Names of the files directly under `path`. */
  filesIn?(path: string): string[];
  read(path: string): string | undefined;
}

export interface DomainExtractContext {
  repoRoot: string;
  relativePath: string;
  sourceText: string;
  sizeBytes: number;
  /** Set when indexing a commit: read other files here, never from disk. */
  files?: RepoFiles | undefined;
}

export interface ModuleRefContext {
  repoRoot: string;
  /** Repo-relative path of the file holding the reference. */
  relativePath: string;
  specifier: string;
  /** Same contract as `DomainExtractContext.files`. */
  files?: RepoFiles | undefined;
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
  /**
   * Repo-relative file a module specifier points to; `undefined` for external or unknown modules.
   * Required if `extract` returns `unresolvedRefs` (`targetName` = `<module>#<name>`): without
   * it those refs never link.
   */
  resolveModule?(ctx: ModuleRefContext): string | undefined;
}

export interface ImpactHop {
  depth: number;
  sourceUri: string;
  targetUri: string;
  kind: string;
  filePath: string;
  /** `name_match`: the source uses the name, but nothing proves that it means this symbol. */
  provenance: Provenance | "name_match";
  confidence: number;
}

export type RiskLevel = "LOW" | "MEDIUM" | "HIGH" | "UNKNOWN";

export interface ImpactResult {
  targetUri: string;
  risk: RiskLevel;
  riskNote?: string | undefined;
  /** Set when the target names several definitions; `hops` covers all of them. */
  candidates?: Array<{ symbolUri: string; filePath: string; startLine: number }> | undefined;
  hops: ImpactHop[];
  truncated: boolean;
  partial: boolean;
}
