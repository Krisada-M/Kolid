import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import type { Parser, TreeCursor } from "web-tree-sitter";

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

export type Grammar = "typescript" | "tsx" | "python" | "go" | "rust";

const PACKAGES: Record<Grammar, string> = {
  typescript: "tree-sitter-typescript",
  tsx: "tree-sitter-typescript",
  python: "tree-sitter-python",
  go: "tree-sitter-go",
  rust: "tree-sitter-rust",
};

const require = createRequire(import.meta.url);
const loading = new Map<Grammar, Promise<void>>();
const parsers = new Map<Grammar, Parser>();
let library: Promise<typeof import("web-tree-sitter")> | undefined;

/** The npm bundle ships grammars in `dist/npm/wasm`; a source checkout reads devDependencies. */
function wasmPath(name: string, module: string): string {
  for (const rel of ["../wasm/", "./wasm/"]) {
    const bundled = fileURLToPath(new URL(rel + name, import.meta.url));
    if (existsSync(bundled)) return bundled;
  }
  return require.resolve(`${module}/${name}`);
}

async function loadLibrary(): Promise<typeof import("web-tree-sitter")> {
  const lib = await import("web-tree-sitter");
  await lib.Parser.init({ locateFile: (name: string) => wasmPath(name, "web-tree-sitter") });
  return lib;
}

/** Loads only what is asked for, once. */
export async function loadGrammars(...grammars: Grammar[]): Promise<void> {
  library ??= loadLibrary();
  const lib = await library;
  await Promise.all(
    grammars.map((grammar) => {
      let started = loading.get(grammar);
      if (started === undefined) {
        started = lib.Language.load(wasmPath(`tree-sitter-${grammar}.wasm`, PACKAGES[grammar])).then((language) => {
          parsers.set(grammar, new lib.Parser().setLanguage(language));
        });
        loading.set(grammar, started);
      }
      return started;
    }),
  );
}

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
      if (cursor.nodeIsNamed && !cursor.nodeType.endsWith("comment")) node.kids.push(copyNode(cursor));
    } while (cursor.gotoNextSibling());
    cursor.gotoParent();
  }
  return node;
}

/** Call `loadGrammars` first. */
export function parseSource(grammar: Grammar, relativePath: string, text: string): Syn {
  const parser = parsers.get(grammar);
  if (parser === undefined) throw new Error(`The ${grammar} grammar is not loaded`);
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
