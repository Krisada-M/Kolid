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

/** Operands a chain such as `a + b + c` may nest before it is kept as one flat node. */
const MAX_CHAIN = 64;
const chains = new WeakMap<Syn, number>();

/**
 * Generated code joins thousands of strings with `+`, one nested in the next, which would overflow
 * the stack of whoever walks them. Such a chain becomes one node with every operand as a child.
 */
function flatten(node: Syn): void {
  const left = node.kids[0];
  if (!/^binary_(?:expression|operator)$/.test(node.type) || left?.type !== node.type) return;
  const length = (chains.get(left) ?? 1) + 1;
  chains.set(node, length);
  if (length < MAX_CHAIN) return;
  if (length === MAX_CHAIN) {
    const operands: Syn[] = [];
    let n: Syn | undefined = node;
    while (n?.type === node.type) {
      operands.push(...n.kids.slice(1).reverse());
      n = n.kids[0];
    }
    if (n !== undefined) operands.push(n);
    node.kids = operands.reverse();
  } else {
    left.kids.push(...node.kids.slice(1));
    node.kids = left.kids;
  }
}

function readNode(cursor: TreeCursor): Syn {
  const pos = cursor.startPosition;
  return {
    type: cursor.nodeType,
    field: cursor.currentFieldName,
    start: cursor.startIndex,
    end: cursor.endIndex,
    line: pos.row + 1,
    col: pos.column + 1,
    endLine: cursor.endPosition.row + 1,
    kids: [],
  };
}

/** Copies the named nodes without recursion, since a tree can be deeper than the stack. */
function copyTree(cursor: TreeCursor): Syn {
  const root = readNode(cursor);
  const parents: Syn[] = [];
  let kept: Syn | undefined = root;
  for (;;) {
    if (kept !== undefined && cursor.gotoFirstChild()) parents.push(kept);
    else {
      for (;;) {
        if (kept !== undefined) flatten(kept);
        if (parents.length === 0) return root;
        if (cursor.gotoNextSibling()) break;
        cursor.gotoParent();
        kept = parents.pop();
      }
    }
    kept = cursor.nodeIsNamed && !cursor.nodeType.endsWith("comment") ? readNode(cursor) : undefined;
    if (kept !== undefined) parents.at(-1)?.kids.push(kept);
  }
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
      return copyTree(cursor);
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
