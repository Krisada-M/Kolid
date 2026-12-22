import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import type { Language, Parser, TreeCursor } from "web-tree-sitter";

/** Plain copy of a named syntax node, so no WASM memory outlives `parseSource`. */
export interface Syn {
  type: string;
  /** Field name in the parent, such as `name` or `body`. */
  field: string | null;
  start: number;
  end: number;
  line: number;
  col: number;
  endLine: number;
  kids: Syn[];
}

type Dialect = "typescript" | "tsx";

const require = createRequire(import.meta.url);
let engine: Promise<Record<Dialect, Parser>> | undefined;

/** The npm bundle ships grammars in `dist/npm/wasm`; a source checkout reads devDependencies. */
function wasmPath(name: string, module: string): string {
  for (const rel of ["../wasm/", "./wasm/"]) {
    const bundled = fileURLToPath(new URL(rel + name, import.meta.url));
    if (existsSync(bundled)) return bundled;
  }
  return require.resolve(`${module}/${name}`);
}

async function startEngine(): Promise<Record<Dialect, Parser>> {
  const lib = await import("web-tree-sitter");
  await lib.Parser.init({ locateFile: (name: string) => wasmPath(name, "web-tree-sitter") });
  const make = async (dialect: Dialect): Promise<Parser> => {
    const language: Language = await lib.Language.load(wasmPath(`tree-sitter-${dialect}.wasm`, "tree-sitter-typescript"));
    return new lib.Parser().setLanguage(language);
  };
  return { typescript: await make("typescript"), tsx: await make("tsx") };
}

export async function loadSyntaxEngine(): Promise<void> {
  engine ??= startEngine();
  parsers = await engine;
}

let parsers: Record<Dialect, Parser> | undefined;

function copyNode(cursor: TreeCursor): Syn {
  const pos = cursor.startPosition;
  const node: Syn = {
    type: cursor.nodeType,
    field: cursor.currentFieldName,
    start: cursor.startIndex,
    end: cursor.endIndex,
    line: pos.row + 1,
    col: pos.column + 1,
    endLine: cursor.endPosition.row + 1,
    kids: [],
  };
  if (cursor.gotoFirstChild()) {
    do {
      if (cursor.nodeIsNamed && cursor.nodeType !== "comment") node.kids.push(copyNode(cursor));
    } while (cursor.gotoNextSibling());
    cursor.gotoParent();
  }
  return node;
}

/** Call `loadSyntaxEngine` first. */
export function parseSource(relativePath: string, text: string): Syn {
  if (parsers === undefined) throw new Error("TypeScript grammar is not loaded");
  const parser = /\.[mc]?ts$/.test(relativePath) ? parsers.typescript : parsers.tsx;
  const tree = parser.parse(text);
  if (tree === null) throw new Error(`Could not parse ${relativePath}`);
  try {
    const cursor = tree.walk();
    try {
      return copyNode(cursor);
    } finally {
      cursor.delete();
    }
  } finally {
    tree.delete();
  }
}

export function kid(node: Syn, field: string): Syn | undefined {
  return node.kids.find((k) => k.field === field);
}

export function kidOf(node: Syn, ...types: string[]): Syn | undefined {
  return node.kids.find((k) => types.includes(k.type));
}
