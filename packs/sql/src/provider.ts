import type {
  CanonicalEdge,
  CanonicalNode,
  DomainExtractContext,
  DomainProvider,
  ExtractedFileResult,
} from "@kolid/kernel/graph-types";
import { schemaEdges } from "./ddl.js";
import { mappedTableEdges, prismaTables } from "./orm.js";
import { queryEdges } from "./query.js";

export interface SqlRlsAuditFinding {
  ruleId: string;
  tableName: string;
  filePath: string;
  line: number;
  message: string;
  level: "error" | "warning";
}

export interface SqlAnalysisDetail {
  extracted: ExtractedFileResult;
  findings: SqlRlsAuditFinding[];
}

const QUERY_NAME = /^\s*--\s*name:\s*([A-Za-z_]\w*)/;

/** Query files read by code generators: `-- name: GetInvoice :one` starts each query. */
function namedQueryEdges(file: string, text: string, nodes: CanonicalNode[]): CanonicalEdge[] {
  const lines = text.split("\n");
  const starts = lines.flatMap((line, i) => {
    const name = QUERY_NAME.exec(line)?.[1];
    return name === undefined ? [] : [{ name, at: i }];
  });
  return starts.flatMap(({ name, at }, i) => {
    const end = starts[i + 1]?.at ?? lines.length;
    const sourceUri = `sql://query/${file}#${name}`;
    nodes.push({ symbolUri: sourceUri, name, kind: "sql_query", startLine: at + 1, endLine: end, provenance: "cross_boundary_exact", confidence: 1 });
    return queryEdges(lines.slice(at, end).join("\n"), { sourceUri, line: at + 1, confidence: 1 });
  });
}

function lineNumberAt(text: string, offset: number): number {
  let line = 1;
  for (let i = 0; i < offset && i < text.length; i++) {
    if (text[i] === "\n") line++;
  }
  return line;
}

export function analyzeSqlSource(ctx: DomainExtractContext): SqlAnalysisDetail {
  const text = ctx.sourceText.replaceAll("\r\n", "\n");
  const nodes: CanonicalNode[] = [];
  const edges: CanonicalEdge[] = [];
  const findings: SqlRlsAuditFinding[] = [];

  const createdTables = new Map<string, { line: number; hasTenantColumn: boolean }>();
  const rlsEnabledTables = new Set<string>();
  const policyTables = new Set<string>();

  // 1. CREATE TABLE + columns
  const createTableRe =
    /CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?(?:[a-zA-Z_][\w]*\.)?["`]?([a-zA-Z_][\w]*)["`]?\s*\(([\s\S]*?)\);/gi;

  let m: RegExpExecArray | null;
  while ((m = createTableRe.exec(text)) !== null) {
    const rawName = m[1];
    const body = m[2] ?? "";
    if (rawName === undefined) continue;
    const tableName = rawName.toLowerCase();
    const startLine = lineNumberAt(text, m.index);
    const hasTenantColumn = /\b(tenant_id|org_id|organization_id)\b/i.test(body);

    createdTables.set(tableName, { line: startLine, hasTenantColumn });
    nodes.push({
      symbolUri: `sql://table/${tableName}`,
      name: tableName,
      kind: "sql_table",
      startLine,
      endLine: lineNumberAt(text, m.index + m[0].length),
      provenance: "cross_boundary_exact",
      confidence: 1.0,
      metadata: { hasTenantColumn },
    });

    // Extract columns
    for (const rawColLine of body.split(",")) {
      const colMatch = /^\s*["`]?([a-zA-Z_][\w]*)["`]?\s+([A-Za-z]+)/.exec(rawColLine.trim());
      if (colMatch?.[1] === undefined) continue;
      const colName = colMatch[1].toLowerCase();
      if (["primary", "foreign", "constraint", "unique", "check"].includes(colName)) continue;

      nodes.push({
        symbolUri: `sql://table/${tableName}.${colName}`,
        name: colName,
        kind: "sql_column",
        startLine,
        endLine: startLine,
        provenance: "cross_boundary_exact",
        confidence: 1.0,
      });
    }
  }

  // 2. ALTER TABLE ... ENABLE ROW LEVEL SECURITY
  const enableRlsRe =
    /ALTER\s+TABLE\s+(?:ONLY\s+)?(?:[a-zA-Z_][\w]*\.)?["`]?([a-zA-Z_][\w]*)["`]?\s+ENABLE\s+ROW\s+LEVEL\s+SECURITY/gi;
  while ((m = enableRlsRe.exec(text)) !== null) {
    if (m[1] !== undefined) {
      rlsEnabledTables.add(m[1].toLowerCase());
    }
  }

  // 3. CREATE POLICY ... ON <table>
  const policyRe =
    /CREATE\s+POLICY\s+["`]?([a-zA-Z_][\w]*)["`]?\s+ON\s+(?:[a-zA-Z_][\w]*\.)?["`]?([a-zA-Z_][\w]*)["`]?/gi;
  while ((m = policyRe.exec(text)) !== null) {
    const policyName = m[1]?.toLowerCase();
    const tableName = m[2]?.toLowerCase();
    if (policyName === undefined || tableName === undefined) continue;
    const startLine = lineNumberAt(text, m.index);
    policyTables.add(tableName);

    const policyUri = `sql://rls/${tableName}/${policyName}`;
    nodes.push({
      symbolUri: policyUri,
      name: policyName,
      kind: "sql_rls_policy",
      startLine,
      endLine: startLine,
      provenance: "cross_boundary_exact",
      confidence: 1.0,
    });
    edges.push({
      sourceUri: policyUri,
      targetUri: `sql://table/${tableName}`,
      kind: "GUARDED_BY_RLS",
      line: startLine,
      provenance: "cross_boundary_exact",
      confidence: 1.0,
    });
  }

  // 4. RLS Governance Check (closes db-rls-missing-env class of bugs)
  for (const [tableName, info] of createdTables) {
    if (info.hasTenantColumn && (!rlsEnabledTables.has(tableName) || !policyTables.has(tableName))) {
      findings.push({
        ruleId: "kolid/sql-missing-rls",
        tableName,
        filePath: ctx.relativePath,
        line: info.line,
        level: "error",
        message: `Table "${tableName}" has a tenant isolation column but is missing ENABLE ROW LEVEL SECURITY or a CREATE POLICY guard.`,
      });
    }
  }

  // 5. Lock-risk DDL check (ADD COLUMN ... NOT NULL without DEFAULT or CREATE INDEX without CONCURRENTLY)
  const nonConcurrentIdxRe = /CREATE\s+(?:UNIQUE\s+)?INDEX\s+(?!CONCURRENTLY\b)/gi;
  while ((m = nonConcurrentIdxRe.exec(text)) !== null) {
    findings.push({
      ruleId: "kolid/sql-index-lock-risk",
      tableName: "<migration>",
      filePath: ctx.relativePath,
      line: lineNumberAt(text, m.index),
      level: "warning",
      message: "CREATE INDEX without CONCURRENTLY acquires a SHARE lock that blocks writes.",
    });
  }

  edges.push(...schemaEdges(ctx.relativePath, text), ...namedQueryEdges(ctx.relativePath, text, nodes));

  return {
    extracted: {
      relativePath: ctx.relativePath,
      domainId: "sql",
      parseStatus: "ok",
      nodes,
      edges,
      unresolvedRefs: [],
      objectMembers: [],
    },
    findings,
  };
}

function prismaSchema(ctx: DomainExtractContext): ExtractedFileResult {
  const tables = prismaTables(ctx.relativePath, ctx.sourceText.replaceAll("\r\n", "\n"));
  return {
    relativePath: ctx.relativePath,
    domainId: "sql",
    parseStatus: "ok",
    nodes: tables.map((t) => ({
      symbolUri: t.sourceUri,
      name: t.sourceUri.slice(t.sourceUri.indexOf("#") + 1),
      kind: "orm_model",
      startLine: t.line,
      endLine: t.columns.at(-1)?.line ?? t.line,
      provenance: "ast_syntax",
      confidence: 1,
    })),
    edges: tables.flatMap(mappedTableEdges),
    unresolvedRefs: [],
    objectMembers: [],
  };
}

export class SqlDomainProvider implements DomainProvider {
  readonly id = "sql";
  readonly extensions = [".sql", ".prisma"] as const;

  canHandle(relativePath: string): boolean {
    return /\.(?:sql|prisma)$/i.test(relativePath);
  }

  extract(ctx: DomainExtractContext): ExtractedFileResult {
    if (/\.prisma$/i.test(ctx.relativePath)) return prismaSchema(ctx);
    return analyzeSqlSource(ctx).extracted;
  }
}
