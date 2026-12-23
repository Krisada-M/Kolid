import type { UnifiedReadView } from "@kolid/store";

const FILE_SCHEME = "file://";
/** From a file to the group it is loaded with, such as a package; importers link to the group. */
export const MEMBER_OF = "member_of";
const IMPORT_KINDS = ["imports", "imports_type", "reexports"] as const;

export interface FileImport {
  from: string;
  to: string;
  line: number | null;
  typeOnly: boolean;
}

/** File-to-file imports, one per importing line. */
export function fileImports(view: UnifiedReadView): FileImport[] {
  return IMPORT_KINDS.flatMap((kind) =>
    view
      .getAllEdgesByKind(kind)
      .filter((e) => e.sourceUri.startsWith(FILE_SCHEME) && e.targetUri.startsWith(FILE_SCHEME))
      .map((e) => ({
        from: e.sourceUri.slice(FILE_SCHEME.length),
        to: e.targetUri.slice(FILE_SCHEME.length),
        line: e.line,
        typeOnly: kind === "imports_type",
      })),
  );
}

/**
 * Files that could behave differently after `changed` files change: everything that reaches one
 * of them, or one of their symbols, through any edge. Includes `changed` itself.
 */
export function affectedFiles(view: UnifiedReadView, changed: readonly string[]): Set<string> {
  const seen = new Set(changed);
  const queue = [...changed];
  while (queue.length > 0) {
    const file = queue.pop() as string;
    const groups = view.getOutgoingEdges(FILE_SCHEME + file).filter((e) => e.kind === MEMBER_OF).map((e) => e.targetUri);
    const uris = new Set([FILE_SCHEME + file, ...groups, ...view.getNodesInFile(file).map((n) => n.symbolUri)]);
    for (const uri of uris) {
      for (const edge of view.getIncomingEdges(uri)) {
        if (seen.has(edge.filePath)) continue;
        seen.add(edge.filePath);
        queue.push(edge.filePath);
      }
    }
  }
  return seen;
}

export interface ImportDirection {
  /** Directory whose files are imported and that never imports back. */
  from: string;
  /** Directory that imports it. */
  to: string;
  imports: number;
  files: number;
}

/** The sibling directories where two paths part ways, or undefined if a file sits there. */
function siblings(a: string, b: string): [string, string] | undefined {
  const x = a.split("/");
  const y = b.split("/");
  let i = 0;
  while (i < x.length - 1 && i < y.length - 1 && x[i] === y[i]) i++;
  if (i >= x.length - 1 || i >= y.length - 1) return undefined;
  return [x.slice(0, i + 1).join("/"), y.slice(0, i + 1).join("/")];
}

/**
 * Pairs of sibling directories where imports have only ever gone one way. The result names the
 * direction that never happens: `from` must not import `to`.
 */
export function oneWayDirections(
  imports: readonly FileImport[],
  options: { minImports: number; minFiles: number; ignore: (file: string) => boolean },
): ImportDirection[] {
  const pairs = new Map<string, { a: string; b: string; imports: number; files: Set<string> }>();
  for (const { from, to } of imports) {
    if (options.ignore(from) || options.ignore(to)) continue;
    const dirs = siblings(from, to);
    if (dirs === undefined) continue;
    const key = dirs.join("\0");
    const pair = pairs.get(key) ?? { a: dirs[0], b: dirs[1], imports: 0, files: new Set<string>() };
    pair.imports++;
    pair.files.add(from);
    pairs.set(key, pair);
  }
  return [...pairs.values()]
    .filter((p) => p.imports >= options.minImports && p.files.size >= options.minFiles && !pairs.has(`${p.b}\0${p.a}`))
    .map((p) => ({ from: p.b, to: p.a, imports: p.imports, files: p.files.size }))
    .sort((x, y) => y.imports - x.imports || x.from.localeCompare(y.from) || x.to.localeCompare(y.to));
}
