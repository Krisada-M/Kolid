import type { CanonicalEdge } from "@kolid/kernel/graph-types";

/** A table as an ORM's schema file describes it. */
export interface MappedTable {
  sourceUri: string;
  table: string;
  line: number;
  columns: Array<{
    name: string;
    line: number;
    /** False when the database name depends on settings kept elsewhere. */
    certain?: boolean | undefined;
  }>;
}

/** `maps_to_*` edges: the schema file claims these exist, so a migration that drops one breaks it. */
export function mappedTableEdges({ sourceUri, table, line, columns }: MappedTable): CanonicalEdge[] {
  const name = table.toLowerCase();
  if (!/^[a-z_][\w$]*$/.test(name)) return [];
  const edge = (target: string, kind: string, at: number, certain: boolean): CanonicalEdge => ({
    sourceUri,
    targetUri: `sql://table/${target}`,
    kind,
    line: at,
    provenance: certain ? "cross_boundary_exact" : "cross_boundary_inferred",
    confidence: certain ? 0.95 : 0.5,
  });
  return [
    edge(name, "maps_to_table", line, true),
    ...columns.filter((c) => /^[a-z_][\w$]*$/i.test(c.name)).map((c) => edge(`${name}.${c.name.toLowerCase()}`, "maps_to_column", c.line, c.certain !== false)),
  ];
}

const PRISMA_SCALAR = /^(?:String|Boolean|Int|BigInt|Float|Decimal|DateTime|Json|Bytes|Unsupported\b.*)$/;

/** Models of a `schema.prisma`, with `@map` and `@@map` applied. Relation fields are no columns. */
export function prismaTables(file: string, source: string): MappedTable[] {
  const lines = source.split("\n").map((l) => l.replace(/^((?:[^"/]|"(?:\\.|[^"\\])*"|\/(?!\/))*)\/\/.*$/, "$1"));
  const enums = new Set(lines.flatMap((l) => /^\s*enum\s+(\w+)/.exec(l)?.[1] ?? []));
  const tables: MappedTable[] = [];
  let current: MappedTable | undefined;
  let comment = false;
  lines.forEach((text, i) => {
    if (comment || /^\s*\/\*/.test(text)) {
      comment = !text.includes("*/");
      return;
    }
    const model = /^\s*(?:model|view)\s+(\w+)\s*\{/.exec(text)?.[1];
    if (model !== undefined) {
      current = { sourceUri: `prisma://${file}#${model}`, table: model, line: i + 1, columns: [] };
      tables.push(current);
      return;
    }
    if (current === undefined) return;
    if (/^\s*\}/.test(text)) {
      current = undefined;
      return;
    }
    const table = /^\s*@@map\(\s*(?:name:\s*)?"([^"]+)"/.exec(text)?.[1];
    if (table !== undefined) current.table = table;
    const field = /^\s*(\w+)\s+(\w+(?:\("[^"]*"\))?)(?:\[\])?\??(.*)$/.exec(text);
    if (field?.[1] === undefined || !(PRISMA_SCALAR.test(field[2] ?? "") || enums.has(field[2] ?? "")) || /@ignore\b/.test(field[3] ?? "")) return;
    current.columns.push({ name: /@map\(\s*(?:name:\s*)?"([^"]+)"/.exec(field[3] ?? "")?.[1] ?? field[1], line: i + 1 });
  });
  return tables;
}

/** Tables of Diesel's generated `schema.rs`. */
export function dieselTables(source: string, sourceUri: (table: string, line: number) => string): MappedTable[] {
  const tables: MappedTable[] = [];
  const lineAt = (offset: number): number => source.slice(0, offset).split("\n").length;
  for (const m of source.matchAll(/\btable!\s*\{((?:\s*(?:use[^;]*;|#\[[^\]]*\]|\/\/[^\n]*))*)\s*(?:\w+\.)?(\w+)\s*(?:\([^)]*\))?\s*\{/g)) {
    const start = m.index + m[0].length;
    const line = lineAt(start);
    // Types may nest parentheses and angle brackets but no braces.
    const body = source.slice(start, source.indexOf("}", start));
    const columns: MappedTable["columns"] = [];
    let renamed: string | undefined;
    body.split("\n").forEach((text, i) => {
      renamed = /#\[sql_name\s*=\s*"([^"]+)"/.exec(text)?.[1] ?? renamed;
      for (const c of text.replace(/\/\/.*$/, "").matchAll(/\b(\w+)\s*->/g)) {
        columns.push({ name: renamed ?? (c[1] as string), line: line + i });
        renamed = undefined;
      }
    });
    const table = /#\[sql_name\s*=\s*"([^"]+)"/.exec(m[1] ?? "")?.[1] ?? (m[2] as string);
    tables.push({ sourceUri: sourceUri(table, line), table, line, columns });
  }
  return tables;
}
