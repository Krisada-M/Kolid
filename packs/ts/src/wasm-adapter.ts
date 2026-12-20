import { withWasmTree, type DisposableWasmTree } from "@kolid/ingest";

export interface MinimalTreeSitterNode {
  type: string;
  text: string;
  startPosition: { row: number; column: number };
  endPosition: { row: number; column: number };
  namedChildren: MinimalTreeSitterNode[];
}

export interface MinimalTreeSitterTree extends DisposableWasmTree {
  rootNode: MinimalTreeSitterNode;
}

export interface MinimalTreeSitterParser {
  parse(input: string): MinimalTreeSitterTree;
}

export interface WasmExtractedDecl {
  name: string;
  kind: string;
  startLine: number;
  endLine: number;
}

/**
 * Walk a `web-tree-sitter` TypeScript/TSX syntax tree safely inside `withWasmTree`
 * so `tree.delete()` is guaranteed in `finally` (Kolid Invariant #7).
 */
export function extractDeclsWithTreeSitter(
  parser: MinimalTreeSitterParser,
  sourceText: string,
): WasmExtractedDecl[] {
  const tree = parser.parse(sourceText);
  return withWasmTree(tree, (t) => {
    const out: WasmExtractedDecl[] = [];
    const stack: MinimalTreeSitterNode[] = [t.rootNode];

    while (stack.length > 0) {
      const node = stack.pop()!;
      if (
        node.type === "function_declaration" ||
        node.type === "class_declaration" ||
        node.type === "interface_declaration" ||
        node.type === "method_definition"
      ) {
        const ident = node.namedChildren.find(
          (c) => c.type === "identifier" || c.type === "type_identifier" || c.type === "property_identifier",
        );
        if (ident !== undefined) {
          out.push({
            name: ident.text,
            kind: node.type.replace(/_(declaration|definition)$/, ""),
            startLine: node.startPosition.row + 1,
            endLine: node.endPosition.row + 1,
          });
        }
      }
      for (let i = node.namedChildren.length - 1; i >= 0; i--) {
        const child = node.namedChildren[i];
        if (child !== undefined) stack.push(child);
      }
    }
    return out;
  });
}
