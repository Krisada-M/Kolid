export type Provenance =
  | "scip_exact"
  | "ast_syntax"
  | "cross_boundary_exact"
  | "cross_boundary_inferred"
  | "git_cochange";

export type RiskLevel = "LOW" | "MEDIUM" | "HIGH" | "UNKNOWN";

export interface EdgeEvidence {
  readonly provenance: Provenance;
  readonly confidence: number;
}

export type HookEvent = "pre-tool" | "post-tool" | "stop" | "worktree-remove";

export interface HookDecision {
  readonly allow: boolean;
  readonly exitCode: 0 | 2;
  readonly reason?: string;
  readonly matchedPath?: string;
  readonly matchedRule?: string;
}

export interface DomainProvider {
  readonly id: string;
  readonly extensions: readonly string[];
  canHandle(relativePath: string): boolean;
}
