import { isFunctionValue, textOf } from "./module-model.js";
import { kid, loadGrammars, parseSource, type Syn } from "@kolid/syntax";

export interface FunctionShape {
  name: string;
  line: number;
  lines: number;
  nesting: number;
  params: number;
}

const DECLARED = /^(function_declaration|generator_function_declaration|method_definition)$/;
const NESTS = /^(if_statement|for_statement|for_in_statement|while_statement|do_statement|switch_statement|try_statement)$/;

/** Shape of each named function. A callback belongs to the function it is written in. */
export async function measureFunctions(file: string, source: string): Promise<FunctionShape[]> {
  await loadGrammars("typescript", "tsx");
  const src = source.replaceAll("\r\n", "\n");
  const found: FunctionShape[] = [];

  const depth = (n: Syn, level: number): number => {
    let deepest = level;
    for (const k of n.kids) {
      // `else if` reads as the same level as the `if` before it.
      const chained = k.type === "if_statement" && n.type === "else_clause";
      deepest = Math.max(deepest, depth(k, NESTS.test(k.type) && !chained ? level + 1 : level));
    }
    return deepest;
  };
  const record = (name: string, fn: Syn, at: Syn): void => {
    found.push({
      name,
      line: at.line,
      lines: at.endLine - at.line + 1,
      nesting: depth(kid(fn, "body") ?? fn, 0),
      params: kid(fn, "parameters")?.kids.length ?? (kid(fn, "parameter") === undefined ? 0 : 1),
    });
  };
  const visit = (n: Syn, owner: string): void => {
    const nameNode = kid(n, "name");
    const name = nameNode === undefined ? undefined : textOf(src, nameNode);
    const label = name === undefined ? owner : owner === "" ? name : `${owner}.${name}`;
    const value = kid(n, "value");
    if (DECLARED.test(n.type) && name !== undefined) record(label, n, n);
    else if (/^(variable_declarator|public_field_definition)$/.test(n.type) && value !== undefined && isFunctionValue(value)) record(label, value, n);
    const scope = /^(class|class_declaration|abstract_class_declaration)$/.test(n.type) ? label : owner;
    for (const k of n.kids) visit(k, scope);
  };
  visit(parseSource(/\.[mc]?ts$/.test(file) ? "typescript" : "tsx", file, src), "");
  return found;
}
