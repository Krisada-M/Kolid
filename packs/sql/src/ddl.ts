import { posix } from "node:path";
import type { CanonicalEdge } from "@kolid/kernel/graph-types";
import { isName, readName, tokenizeSql, type SqlToken } from "./tokens.js";

const NOT_A_COLUMN = /^(primary|foreign|constraint|unique|check|exclude|index|key|fulltext|spatial|like|period|partition|default|not|identity|expression|statistics)$/;

/** Migrations that undo another file are never part of the forward history. */
const UNDO_FILE = /(?:^|[._-])(?:down|undo|rollback|revert)\.sql$|^U\d[^/]*__/i;
const DOWN_SECTION = /^\s*--\s*(?:\+goose\s+down|\+migrate\s+down|migrate:down|\+\+\+\s*down|down\s+migration|down)\b/i;
const UP_SECTION = /^\s*--\s*(?:\+goose\s+up|\+migrate\s+up|migrate:up|up\s+migration|up)\b/i;

/** Blanks the rollback half of a migration, keeping line numbers. */
function forwardOnly(sql: string): string {
  let down = false;
  return sql
    .split("\n")
    .map((line) => {
      if (DOWN_SECTION.test(line)) down = true;
      else if (UP_SECTION.test(line)) down = false;
      return down ? "" : line;
    })
    .join("\n");
}

/** Files of one directory form one history; directories per migration or per version share their parent. */
function historyOf(file: string): string {
  let dir = posix.dirname(file);
  if (/^(?:migration|up)\.sql$/i.test(posix.basename(file))) dir = posix.dirname(dir);
  // `migrations/0.22/01.sql` and `migrations/0.23/01.sql` are one history.
  while (/^v?\d[\d._-]*(?:(?:alpha|beta|rc)[\d.]*)?$/i.test(posix.basename(dir))) dir = posix.dirname(dir);
  return dir;
}

/** `defines` and `removes` edges for tables and columns, in statement order. */
export function schemaEdges(file: string, source: string): CanonicalEdge[] {
  if (UNDO_FILE.test(posix.basename(file))) return [];
  const edges: CanonicalEdge[] = [];
  const history = `sql-history://${historyOf(file)}`;
  const emit = (kind: "defines" | "removes", target: string, line: number, col: number): void => {
    edges.push({
      sourceUri: history,
      targetUri: `sql://table/${target}`,
      kind,
      line: line + 1,
      // Several files share a history, so the column keeps same-line statements apart.
      col,
      provenance: "cross_boundary_exact",
      confidence: 1,
    });
  };

  let statement: SqlToken[] = [];
  let order = 0;
  const flush = (): void => {
    if (statement.length > 0) readStatement(statement, (kind, target, line) => emit(kind, target, line, ++order));
    statement = [];
  };
  for (const token of tokenizeSql(forwardOnly(source))) {
    if (token.text === ";" && token.kind === "punct") flush();
    else statement.push(token);
  }
  flush();
  return edges;
}

type Emit = (kind: "defines" | "removes", target: string, line: number) => void;

/** Splits on commas outside parentheses. */
function clauses(tokens: readonly SqlToken[]): SqlToken[][] {
  const out: SqlToken[][] = [[]];
  let depth = 0;
  for (const t of tokens) {
    if (t.text === "(") depth++;
    if (t.text === ")") depth--;
    if (t.text === "," && depth === 0) out.push([]);
    else out.at(-1)?.push(t);
  }
  return out;
}

function skip(tokens: readonly SqlToken[], at: number, ...phrases: string[]): number {
  for (const phrase of phrases) {
    const words = phrase.split(" ");
    if (words.every((w, i) => tokens[at + i]?.text === w)) return skip(tokens, at + words.length, ...phrases);
  }
  return at;
}

function readStatement(t: SqlToken[], emit: Emit): void {
  const first = t[0]?.text;
  if (first === "create") {
    const at = skip(t, 1, "or replace", "global", "local", "temporary", "temp", "unlogged", "foreign");
    if (t[at]?.text !== "table" || t.slice(1, at).some((x) => /^temp/.test(x.text))) return;
    const name = readName(t, skip(t, at + 1, "if not exists"));
    if (name === undefined) return;
    emit("defines", name.name, (t[0] as SqlToken).line);
    if (t[name.next]?.text !== "(") return;
    let depth = 0;
    let end = name.next;
    for (; end < t.length; end++) {
      if (t[end]?.text === "(") depth++;
      if (t[end]?.text === ")" && --depth === 0) break;
    }
    for (const clause of clauses(t.slice(name.next + 1, end))) {
      const column = clause[0];
      if (isName(column) && (column.kind === "quoted" || !NOT_A_COLUMN.test(column.text))) emit("defines", `${name.name}.${column.text}`, column.line);
    }
    return;
  }
  if (first === "drop" && t[1]?.text === "table") {
    for (const clause of clauses(t.slice(skip(t, 2, "if exists")))) {
      const name = readName(clause, 0);
      if (name !== undefined) emit("removes", name.name, (clause[0] as SqlToken).line);
    }
    return;
  }
  if (first === "rename" && t[1]?.text === "table") {
    const from = readName(t, 2);
    const to = from === undefined ? undefined : readName(t, skip(t, from.next, "to"));
    if (from !== undefined && to !== undefined) rename(from.name, to.name, (t[0] as SqlToken).line, emit);
    return;
  }
  if (first !== "alter" || t[1]?.text !== "table") return;
  const table = readName(t, skip(t, 2, "if exists", "only"));
  if (table === undefined) return;
  let name = table.name;
  for (const clause of clauses(t.slice(table.next))) {
    const line = clause[0]?.line ?? 0;
    const verb = clause[0]?.text;
    if (verb === "add" || verb === "drop") {
      const at = skip(clause, 1, "column", "if not exists", "if exists");
      const column = clause[at];
      const explicit = clause.slice(1, at).some((x) => x.text === "column");
      if (verb === "add" && column?.text === "(") {
        for (const c of clauses(clause.slice(at + 1, -1))) if (isName(c[0]) && !NOT_A_COLUMN.test(c[0].text)) emit("defines", `${name}.${c[0].text}`, c[0].line);
      } else if (isName(column) && (explicit || column.kind === "quoted" || !NOT_A_COLUMN.test(column.text))) {
        emit(verb === "add" ? "defines" : "removes", `${name}.${column.text}`, column.line);
      }
    } else if (verb === "rename") {
      const to = clause.findIndex((x) => x.text === "to");
      if (to < 0) continue;
      if (to === 1) {
        const next = readName(clause, 2);
        if (next === undefined) continue;
        rename(name, next.name, line, emit);
        name = next.name;
      } else if (!/^(constraint|index|value|attribute)$/.test(clause[1]?.text ?? "")) {
        const from = clause[to - 1];
        const into = clause[to + 1];
        if (isName(from) && isName(into)) rename(`${name}.${from.text}`, `${name}.${into.text}`, line, emit);
      }
    } else if (verb === "change") {
      const at = skip(clause, 1, "column");
      const from = clause[at];
      const into = clause[at + 1];
      if (isName(from) && isName(into) && from.text !== into.text) rename(`${name}.${from.text}`, `${name}.${into.text}`, line, emit);
    }
  }
}

function rename(from: string, to: string, line: number, emit: Emit): void {
  emit("removes", from, line);
  emit("defines", to, line);
}
