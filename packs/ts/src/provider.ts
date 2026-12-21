import type {
  CanonicalEdge,
  CanonicalNode,
  DomainExtractContext,
  DomainProvider,
  ExtractedFileResult,
  ModuleRefContext,
  RepoFiles,
  UnresolvedRefInput,
} from "@kolid/kernel/graph-types";
import { diskFiles } from "./repo-files.js";
import { clearTsAliasCache, loadTsPathAliases, resolveTsImportPath, type TsPathAliases } from "./tsconfig-paths.js";
import { clearWorkspaceCache } from "./workspace-resolver.js";

const TS_EXTS = [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx"] as const;

interface ParsedImport {
  localName: string;
  importedName: string;
  specifier: string;
  resolvedFile?: string | undefined;
  line: number;
}

function makeFileUri(relPath: string): string {
  return `file://${relPath}`;
}

function makeSymbolUri(relPath: string, name: string): string {
  return `ts://${relPath}#${name}`;
}

function lineNumberAt(text: string, offset: number): number {
  let line = 1;
  for (let i = 0; i < offset && i < text.length; i++) {
    if (text[i] === "\n") line++;
  }
  return line;
}

function effectiveMatchStart(text: string, matchIndex: number): number {
  return text[matchIndex] === "\n" ? matchIndex + 1 : matchIndex;
}

function markLineSpan(maskedLines: Set<number>, text: string, startOffset: number, endOffset: number): void {
  const startLine = lineNumberAt(text, startOffset);
  const endLine = lineNumberAt(text, endOffset);
  for (let ln = startLine; ln <= endLine; ln++) {
    maskedLines.add(ln);
  }
}

function extractSqlTableRefsFromLiteral(sqlText: string): string[] {
  const tables = new Set<string>();
  const re = /\b(?:FROM|JOIN|INTO|UPDATE|TABLE)\s+(?:[a-zA-Z_][a-zA-Z0-9_]*\.)?["`]?([a-zA-Z_][a-zA-Z0-9_]*)["`]?/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(sqlText)) !== null) {
    const tbl = m[1];
    if (tbl !== undefined) tables.add(tbl.toLowerCase());
  }
  return [...tables];
}

function parseNamedSpecifiers(raw: string): Array<{ importedName: string; localName: string }> {
  const out: Array<{ importedName: string; localName: string }> = [];
  const withoutComments = raw.replace(/\/\/.*$/gm, "").replace(/\/\*[\s\S]*?\*\//g, "");
  for (const part of withoutComments.split(",")) {
    const cleaned = part.trim().replace(/^type\s+/, "");
    if (cleaned.length === 0) continue;
    const [importedRaw, aliasRaw] = cleaned.split(/\s+as\s+/);
    const importedName = (importedRaw ?? "").trim();
    const localName = (aliasRaw ?? importedName).trim();
    if (importedName.length === 0 || localName.length === 0) continue;
    out.push({ importedName, localName });
  }
  return out;
}

/**
 * Collect exported runtime symbol names from a target TS/JS module (following nested
 * `export { ... } from` and `export * from` recursively with cycle protection)
 * so `export * from "./mod.js"` barrels synthesize symbol-level `reexports` edges.
 */
function collectExportedSymbolsFromFile(
  repoRoot: string,
  targetRelPath: string,
  aliases: TsPathAliases | undefined,
  files: RepoFiles,
  visited = new Set<string>(),
): string[] {
  if (visited.has(targetRelPath)) return [];
  visited.add(targetRelPath);

  const text = files.read(targetRelPath)?.replaceAll("\r\n", "\n");
  if (text === undefined) return [];

  const symbols = new Set<string>();

  // Direct exported functions, classes, consts, enums
  const directDeclRe =
    /(?:^|\n)\s*export\s+(?:default\s+)?(?:async\s+)?(?:function|class|const|let|var|enum)\s+([A-Za-z_$][\w$]*)/g;
  let m: RegExpExecArray | null;
  while ((m = directDeclRe.exec(text)) !== null) {
    if (m[1] !== undefined) symbols.add(m[1]);
  }

  // Named re-exports: `export { a, b as c } from "./sub.js"`
  const namedReexportRe =
    /(?:^|\n)\s*export\s+(?:type\s+)?\{([^;{}]*)\}\s*from\s*["']([^"']+)["']/g;
  while ((m = namedReexportRe.exec(text)) !== null) {
    const specs = parseNamedSpecifiers(m[1] ?? "");
    for (const s of specs) {
      symbols.add(s.localName);
    }
  }

  // Local export list: `export { a, b as c };`
  const localExportListRe = /(?:^|\n)\s*export\s+(?:type\s+)?\{([^;{}]*)\}\s*;?/g;
  while ((m = localExportListRe.exec(text)) !== null) {
    const tailAfter = text.slice(m.index + m[0].length, m.index + m[0].length + 20);
    if (/^\s*from\b/.test(tailAfter)) continue;
    for (const s of parseNamedSpecifiers(m[1] ?? "")) {
      symbols.add(s.localName);
    }
  }

  // Nested `export * from "./sub.js"`
  const starReexportRe =
    /(?:^|\n)\s*export\s+\*\s+from\s+["']([^"']+)["']/g;
  while ((m = starReexportRe.exec(text)) !== null) {
    const subSpec = m[1] ?? "";
    const subFile = resolveTsImportPath(repoRoot, targetRelPath, subSpec, aliases, files);
    if (subFile !== undefined) {
      for (const sym of collectExportedSymbolsFromFile(repoRoot, subFile, aliases, files, visited)) {
        symbols.add(sym);
      }
    }
  }

  return [...symbols];
}

export class TsDomainProvider implements DomainProvider {
  readonly id = "ts";
  readonly extensions = TS_EXTS;

  constructor() {
    // One provider lives for one index/reconcile run: a long-lived server must re-read
    // tsconfig paths and workspace manifests on the next one.
    clearTsAliasCache();
    clearWorkspaceCache();
  }

  canHandle(relativePath: string): boolean {
    return TS_EXTS.some((ext) => relativePath.endsWith(ext));
  }

  resolveModule(ctx: ModuleRefContext): string | undefined {
    const files = ctx.files ?? diskFiles(ctx.repoRoot);
    const aliases = loadTsPathAliases(ctx.repoRoot, files);
    return resolveTsImportPath(ctx.repoRoot, ctx.relativePath, ctx.specifier, aliases, files);
  }

  extract(ctx: DomainExtractContext): ExtractedFileResult {
    const files = ctx.files ?? diskFiles(ctx.repoRoot);
    const aliases = loadTsPathAliases(ctx.repoRoot, files);
    const normalizedText = ctx.sourceText.replaceAll("\r\n", "\n");
    const lines = normalizedText.split("\n");

    const nodes: CanonicalNode[] = [];
    const edges: CanonicalEdge[] = [];
    const unresolvedRefs: UnresolvedRefInput[] = [];
    const fileUri = makeFileUri(ctx.relativePath);
    const nonCallLines = new Set<number>();

    // 1. Parse explicit single-line & multiline imports (named, default, namespace)
    const importsByLocal = new Map<string, ParsedImport>();
    const namedImportRe =
      /(?:^|\n)\s*import\s+(?:type\s+)?(?:[A-Za-z_$][\w$]*\s*,\s*)?\{([^;{}]*)\}\s*from\s*["']([^"']+)["']/g;
    const defaultImportRe =
      /(?:^|\n)\s*import\s+(?:type\s+)?([A-Za-z_$][\w$]*)\s+from\s+["']([^"']+)["']/g;
    const namespaceImportRe =
      /(?:^|\n)\s*import\s+\*\s+as\s+([A-Za-z_$][\w$]*)\s+from\s+["']([^"']+)["']/g;

    let match: RegExpExecArray | null;

    while ((match = namedImportRe.exec(normalizedText)) !== null) {
      const specifiersRaw = match[1] ?? "";
      const moduleSpec = match[2] ?? "";
      const startOff = effectiveMatchStart(normalizedText, match.index);
      const lineNo = lineNumberAt(normalizedText, startOff);
      markLineSpan(nonCallLines, normalizedText, startOff, match.index + match[0].length);

      const resolvedFile = resolveTsImportPath(ctx.repoRoot, ctx.relativePath, moduleSpec, aliases, files);
      if (resolvedFile !== undefined) {
        edges.push({
          sourceUri: fileUri,
          targetUri: makeFileUri(resolvedFile),
          kind: "imports",
          line: lineNo,
          provenance: "ast_syntax",
          confidence: 0.95,
        });
      }

      for (const spec of parseNamedSpecifiers(specifiersRaw)) {
        importsByLocal.set(spec.localName, {
          localName: spec.localName,
          importedName: spec.importedName,
          specifier: moduleSpec,
          resolvedFile,
          line: lineNo,
        });
      }
    }

    while ((match = defaultImportRe.exec(normalizedText)) !== null) {
      const localName = match[1] ?? "";
      const moduleSpec = match[2] ?? "";
      const startOff = effectiveMatchStart(normalizedText, match.index);
      const lineNo = lineNumberAt(normalizedText, startOff);
      markLineSpan(nonCallLines, normalizedText, startOff, match.index + match[0].length);

      const resolvedFile = resolveTsImportPath(ctx.repoRoot, ctx.relativePath, moduleSpec, aliases, files);
      if (resolvedFile !== undefined) {
        edges.push({
          sourceUri: fileUri,
          targetUri: makeFileUri(resolvedFile),
          kind: "imports",
          line: lineNo,
          provenance: "ast_syntax",
          confidence: 0.95,
        });
      }
      if (localName.length > 0 && !importsByLocal.has(localName)) {
        importsByLocal.set(localName, {
          localName,
          importedName: localName,
          specifier: moduleSpec,
          resolvedFile,
          line: lineNo,
        });
      }
    }

    while ((match = namespaceImportRe.exec(normalizedText)) !== null) {
      const moduleSpec = match[2] ?? "";
      const startOff = effectiveMatchStart(normalizedText, match.index);
      const lineNo = lineNumberAt(normalizedText, startOff);
      markLineSpan(nonCallLines, normalizedText, startOff, match.index + match[0].length);

      const resolvedFile = resolveTsImportPath(ctx.repoRoot, ctx.relativePath, moduleSpec, aliases, files);
      if (resolvedFile !== undefined) {
        edges.push({
          sourceUri: fileUri,
          targetUri: makeFileUri(resolvedFile),
          kind: "imports",
          line: lineNo,
          provenance: "ast_syntax",
          confidence: 0.95,
        });
      }
    }

    // 1b. Parse barrel re-exports: `export { a, b as c } from "./mod.js"` & `export * from "./mod.js"`
    const namedReexportRe =
      /(?:^|\n)\s*export\s+(?:type\s+)?\{([^;{}]*)\}\s*from\s*["']([^"']+)["']/g;
    const starReexportRe =
      /(?:^|\n)\s*export\s+\*(?:\s+as\s+([A-Za-z_$][\w$]*))?\s+from\s+["']([^"']+)["']/g;

    while ((match = namedReexportRe.exec(normalizedText)) !== null) {
      const specifiersRaw = match[1] ?? "";
      const moduleSpec = match[2] ?? "";
      const startOff = effectiveMatchStart(normalizedText, match.index);
      const lineNo = lineNumberAt(normalizedText, startOff);
      markLineSpan(nonCallLines, normalizedText, startOff, match.index + match[0].length);

      const resolvedFile = resolveTsImportPath(ctx.repoRoot, ctx.relativePath, moduleSpec, aliases, files);
      if (resolvedFile === undefined) continue;

      edges.push({
        sourceUri: fileUri,
        targetUri: makeFileUri(resolvedFile),
        kind: "imports",
        line: lineNo,
        provenance: "ast_syntax",
        confidence: 0.95,
      });

      for (const spec of parseNamedSpecifiers(specifiersRaw)) {
        edges.push({
          sourceUri: makeSymbolUri(ctx.relativePath, spec.localName),
          targetUri: makeSymbolUri(resolvedFile, spec.importedName),
          kind: "reexports",
          line: lineNo,
          provenance: "ast_syntax",
          confidence: 0.95,
        });
      }
    }

    while ((match = starReexportRe.exec(normalizedText)) !== null) {
      const namespaceAlias = match[1];
      const moduleSpec = match[2] ?? "";
      const startOff = effectiveMatchStart(normalizedText, match.index);
      const lineNo = lineNumberAt(normalizedText, startOff);
      markLineSpan(nonCallLines, normalizedText, startOff, match.index + match[0].length);

      const resolvedFile = resolveTsImportPath(ctx.repoRoot, ctx.relativePath, moduleSpec, aliases, files);
      if (resolvedFile !== undefined) {
        edges.push({
          sourceUri: fileUri,
          targetUri: makeFileUri(resolvedFile),
          kind: "reexports",
          line: lineNo,
          provenance: "ast_syntax",
          confidence: 0.9,
        });

        // Also emit symbol-level reexports for `export * from "./mod.js"` so Reverse BFS
        // traverses callers importing re-exported symbols through wildcard barrels.
        if (namespaceAlias === undefined) {
          const exportedSyms = collectExportedSymbolsFromFile(ctx.repoRoot, resolvedFile, aliases, files);
          for (const sym of exportedSyms) {
            edges.push({
              sourceUri: makeSymbolUri(ctx.relativePath, sym),
              targetUri: makeSymbolUri(resolvedFile, sym),
              kind: "reexports",
              line: lineNo,
              provenance: "ast_syntax",
              confidence: 0.9,
            });
          }
        }
      }
    }

    // 2. Extract declarations (functions, classes, exported const arrow fns incl. generics)
    const localDecls = new Set<string>();
    const declScopes: Array<{ name: string; uri: string; startLine: number }> = [];
    const fnDeclRegex = /^\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s+([A-Za-z_$][\w$]*)/;
    const classDeclRegex = /^\s*(?:export\s+)?(?:default\s+)?class\s+([A-Za-z_$][\w$]*)/;
    const constFnRegex =
      /^\s*(?:export\s+)?const\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?(?:<[^>()]*>\s*)?\(/;

    for (let i = 0; i < lines.length; i++) {
      const lineText = lines[i] ?? "";
      const lineNo = i + 1;

      const fnMatch = fnDeclRegex.exec(lineText);
      if (fnMatch?.[1] !== undefined) {
        const name = fnMatch[1];
        const uri = makeSymbolUri(ctx.relativePath, name);
        localDecls.add(name);
        declScopes.push({ name, uri, startLine: lineNo });
        nodes.push({
          symbolUri: uri,
          name,
          kind: "function",
          startLine: lineNo,
          endLine: lineNo,
          provenance: "ast_syntax",
          confidence: 0.95,
        });
        continue;
      }

      const clsMatch = classDeclRegex.exec(lineText);
      if (clsMatch?.[1] !== undefined) {
        const name = clsMatch[1];
        const uri = makeSymbolUri(ctx.relativePath, name);
        localDecls.add(name);
        declScopes.push({ name, uri, startLine: lineNo });
        nodes.push({
          symbolUri: uri,
          name,
          kind: "class",
          startLine: lineNo,
          endLine: lineNo,
          provenance: "ast_syntax",
          confidence: 0.95,
        });
        continue;
      }

      const constMatch = constFnRegex.exec(lineText);
      if (constMatch?.[1] !== undefined) {
        const name = constMatch[1];
        const uri = makeSymbolUri(ctx.relativePath, name);
        localDecls.add(name);
        declScopes.push({ name, uri, startLine: lineNo });
        nodes.push({
          symbolUri: uri,
          name,
          kind: "function",
          startLine: lineNo,
          endLine: lineNo,
          provenance: "ast_syntax",
          confidence: 0.9,
        });
      }
    }

    // 3. Extract calls scoped strictly to explicit imports or local declarations
    const KEYWORDS = new Set([
      "if", "for", "while", "switch", "catch", "return", "new", "typeof", "function", "import", "await",
    ]);
    const callRegex = /\b([A-Za-z_$][\w$]*)\s*(?:<[^>()]*>\s*)?\(/g;

    for (let i = 0; i < lines.length; i++) {
      const lineText = lines[i] ?? "";
      const lineNo = i + 1;
      if (nonCallLines.has(lineNo)) continue;
      if (/^\s*import\b/.test(lineText)) continue;
      const scanLineText = lineText.replace(
        /^\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?(?:function|class)\s+[A-Za-z_$][\w$]*\s*(?:<[^>]*>\s*)?(?:\([^)]*\))?(?:\s*:\s*[^{]+)?/,
        "",
      );

      let enclosingUri = fileUri;
      for (const scope of declScopes) {
        if (scope.startLine <= lineNo) {
          enclosingUri = scope.uri;
        }
      }

      let m: RegExpExecArray | null;
      callRegex.lastIndex = 0;
      while ((m = callRegex.exec(scanLineText)) !== null) {
        const callee = m[1];
        if (callee === undefined || KEYWORDS.has(callee)) continue;

        const imp = importsByLocal.get(callee);
        if (imp !== undefined) {
          if (imp.resolvedFile !== undefined) {
            edges.push({
              sourceUri: enclosingUri,
              targetUri: makeSymbolUri(imp.resolvedFile, imp.importedName),
              kind: "calls",
              line: lineNo,
              col: m.index + 1,
              provenance: "ast_syntax",
              confidence: 0.9,
            });
          } else if (!imp.specifier.startsWith("node:")) {
            unresolvedRefs.push({
              sourceUri: enclosingUri,
              targetName: `${imp.specifier}#${imp.importedName}`,
              nameTail: imp.importedName,
              line: lineNo,
              col: m.index + 1,
            });
          }
        } else if (localDecls.has(callee) && makeSymbolUri(ctx.relativePath, callee) !== enclosingUri) {
          edges.push({
            sourceUri: enclosingUri,
            targetUri: makeSymbolUri(ctx.relativePath, callee),
            kind: "calls",
            line: lineNo,
            col: m.index + 1,
            provenance: "ast_syntax",
            confidence: 0.9,
          });
        }
      }

      // 4b. Declarative Drizzle ORM pgTable("table_name", ...) -> cross_boundary_exact
      const drizzleMatch = /\bpgTable\s*\(\s*["']([a-zA-Z_][\w]*)["']/.exec(lineText);
      if (drizzleMatch?.[1] !== undefined) {
        edges.push({
          sourceUri: enclosingUri,
          targetUri: `sql://table/${drizzleMatch[1].toLowerCase()}`,
          kind: "maps_to_table",
          line: lineNo,
          provenance: "cross_boundary_exact",
          confidence: 0.95,
        });
      }

      // 4. Cross-Boundary TS -> SQL (deterministic raw SQL template / query literal)
      const sqlTagMatch = /(?:sql\s*`|\.query\s*\(\s*["'`])([^"'`]+)/i.exec(lineText);
      if (sqlTagMatch?.[1] !== undefined) {
        for (const table of extractSqlTableRefsFromLiteral(sqlTagMatch[1])) {
          edges.push({
            sourceUri: enclosingUri,
            targetUri: `sql://table/${table}`,
            kind: "reads_table",
            line: lineNo,
            provenance: "cross_boundary_exact",
            confidence: 0.92,
          });
        }
      }
    }

    return {
      relativePath: ctx.relativePath,
      domainId: this.id,
      parseStatus: "ok",
      nodes,
      edges,
      unresolvedRefs,
      objectMembers: [],
    };
  }
}
