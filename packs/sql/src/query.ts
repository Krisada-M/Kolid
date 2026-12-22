import type { CanonicalEdge } from "@kolid/kernel/graph-types";
import { HOLE, isName, readName, tokenizeSql, type SqlToken } from "./tokens.js";

export interface ColumnUse {
  table: string;
  column: string;
  line: number;
  /** False when the column could belong to another table in the query. */
  certain: boolean;
}

export interface QueryUses {
  tables: Map<string, number>;
  columns: ColumnUse[];
  /** Tables read with `*`. */
  stars: Map<string, number>;
}

const KEYWORDS = new Set(
  `select from where and or not in is null as on join inner left right full outer cross natural lateral using group by
   having order asc desc nulls first last limit offset fetch next row rows only union intersect except all distinct case
   when then else end exists between like ilike similar to any some cast interval values insert into update set delete
   returning conflict do nothing with recursive materialized true false default for share key no wait nowait skip locked
   of over partition window range preceding following current unbounded filter within array collate at time zone escape
   constraint excluded old new current_date current_timestamp current_time localtimestamp now ignore replace duplicate
   straight_join force index use ordinality tablesample extract epoch year month day hour minute second date timestamp
   timestamptz text integer int bigint uuid jsonb json boolean numeric varchar begin commit if`.split(/\s+/),
);

const START_STRICT =
  /^\s*(?:(?:--[^\n]*\n|\/\*[\s\S]*?\*\/)\s*)*(?:SELECT\b[\s\S]+?\bFROM\s|INSERT\s+(?:OR\s+\w+\s+)?INTO\s|UPDATE\s+(?:ONLY\s+)?[\w".`\u0001]+\s+(?:(?:AS\s+)?\w+\s+)?SET\s|DELETE\s+FROM\s|WITH\s+(?:RECURSIVE\s+)?\w+\s*(?:\([^)]*\)\s*)?AS\s)/;
const START_ANY_CASE = new RegExp(START_STRICT.source, "i");

/** Prose rarely shouts, so outside a database call only uppercase keywords count as SQL. */
export function looksLikeSql(text: string, inDatabaseCall: boolean): boolean {
  return (inDatabaseCall ? START_ANY_CASE : START_STRICT).test(text);
}

interface Scope {
  parent?: Scope | undefined;
  /** Alias or table name to the real table; `null` for a CTE, a subquery or an unknown source. */
  sources: Map<string, string | null>;
  tokens: number[];
}

/** Splits the query into one scope per SELECT, so names resolve against the right FROM clause. */
function scopesOf(tokens: readonly SqlToken[]): { scopes: Scope[]; owner: Scope[] } {
  const scopes: Scope[] = [];
  const owner: Scope[] = [];
  const open = (parent?: Scope): Scope => {
    const scope: Scope = { parent, sources: new Map(), tokens: [] };
    scopes.push(scope);
    return scope;
  };
  let current = open();
  const stack: Scope[] = [];
  tokens.forEach((t, i) => {
    if (t.text === "(" && t.kind === "punct") {
      owner[i] = current;
      stack.push(current);
      if (/^(select|with|insert|update|delete)$/.test(tokens[i + 1]?.text ?? "")) {
        // A CTE body or a derived table cannot see the query around it; other subqueries can.
        const detached = /^(as|materialized|from|join)$/.test(tokens[i - 1]?.text ?? "");
        current = open(detached ? undefined : current);
      }
      return;
    }
    if (t.text === ")" && t.kind === "punct") current = stack.pop() ?? current;
    else if (t.kind === "word" && /^(union|intersect|except)$/.test(t.text)) current = open(current.parent);
    else if (t.text === ";" && stack.length === 0) current = open();
    owner[i] = current;
    current.tokens.push(i);
  });
  return { scopes, owner };
}

export function analyzeQuery(sql: string): QueryUses {
  const tokens = tokenizeSql(sql);
  const { scopes, owner } = scopesOf(tokens);
  const uses: QueryUses = { tables: new Map(), columns: [], stars: new Map() };
  /** Tokens that name a table, an alias or an output label rather than a column. */
  const taken = new Set<number>();
  const ctes = readCtes(tokens, taken);
  const isCte = (name: string, at: number): boolean => ctes.some((c) => c.name === name && c.visibleFrom <= at && at < c.end);

  const addSource = (scope: Scope, at: number): number => {
    const token = tokens[at];
    if (token?.kind === "hole" || token?.text === "(") {
      let end = at;
      if (token.text === "(") {
        let depth = 0;
        for (; end < tokens.length; end++) {
          if (tokens[end]?.text === "(") depth++;
          if (tokens[end]?.text === ")" && --depth === 0) break;
        }
      }
      const alias = tokens[end + 1]?.text === "as" ? end + 2 : end + 1;
      const label = tokens[alias];
      if (isName(label) && !KEYWORDS.has(label.text)) {
        scope.sources.set(label.text, null);
        taken.add(alias);
      } else scope.sources.set(`\0${at}`, null);
      return end + 1;
    }
    const name = readName(tokens, at);
    if (name === undefined) return at + 1;
    for (let k = at; k < name.next; k++) taken.add(k);
    // `FROM generate_series(...)` is a function.
    const isFunction = tokens[name.next]?.text === "(" && tokens[at - 1]?.text !== "into";
    // A schema-qualified name is never a CTE.
    const table = isFunction || (name.next === at + 1 && isCte(name.name, at)) ? null : name.name;
    let next = name.next;
    if (isFunction) {
      let depth = 0;
      for (; next < tokens.length; next++) {
        if (tokens[next]?.text === "(") depth++;
        if (tokens[next]?.text === ")" && --depth === 0) break;
      }
      next++;
    }
    const aliasAt = tokens[next]?.text === "as" ? next + 1 : next;
    const alias = tokens[aliasAt];
    if (table !== null && !uses.tables.has(table)) uses.tables.set(table, (tokens[at] as SqlToken).line);
    if (isName(alias) && (alias.kind === "quoted" || !KEYWORDS.has(alias.text))) {
      scope.sources.set(alias.text, table);
      taken.add(aliasAt);
      return aliasAt + 1;
    }
    scope.sources.set(name.name, table);
    return next;
  };

  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i] as SqlToken;
    const scope = owner[i] as Scope;
    if (t.kind !== "word") continue;
    const before = tokens[i - 1]?.text;
    const opensList =
      (t.text === "from" && !(before === "distinct")) ||
      t.text === "join" ||
      t.text === "into" ||
      (t.text === "using" && tokens[i + 1]?.text !== "(") ||
      (t.text === "update" && !/^(for|no|key|do|on)$/.test(before ?? ""));
    if (!opensList) continue;
    // `EXTRACT(epoch FROM x)`, `SUBSTRING(x FROM 1)`: a FROM inside plain parentheses of the same scope.
    if (t.text === "from" && insideCall(tokens, i)) continue;
    let at = i + 1;
    while (/^(only|lateral)$/.test(tokens[at]?.text ?? "")) at++;
    at = addSource(scope, at);
    while ((t.text === "from" || t.text === "using") && tokens[at]?.text === "," && owner[at] === scope) {
      at++;
      while (/^(only|lateral)$/.test(tokens[at]?.text ?? "")) at++;
      at = addSource(scope, at);
    }
  }

  const resolveAlias = (scope: Scope | undefined, name: string): string | null | undefined => {
    for (let s = scope; s !== undefined; s = s.parent) {
      const found = s.sources.get(name);
      if (found !== undefined) return found;
    }
    return undefined;
  };
  const visibleTables = (scope: Scope): { tables: string[]; onlyOne: boolean } => {
    const all: Array<string | null> = [];
    for (let s: Scope | undefined = scope; s !== undefined; s = s.parent) all.push(...s.sources.values());
    const tables = [...new Set(all.filter((x): x is string => x !== null))];
    return { tables, onlyOne: all.length > 0 && !all.includes(null) && tables.length === 1 };
  };

  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i] as SqlToken;
    const scope = owner[i] as Scope;
    const prev = tokens[i - 1];
    const next = tokens[i + 1];
    if (t.text === "*" && t.kind === "punct") {
      if (prev?.text === "." && isName(tokens[i - 2])) {
        const table = resolveAlias(scope, (tokens[i - 2] as SqlToken).text);
        if (typeof table === "string") uses.stars.set(table, t.line);
      } else if (/^(select|distinct|all|,|returning)$/.test(prev?.text ?? "")) {
        for (const s of scope.sources.values()) if (s !== null) uses.stars.set(s, t.line);
      }
      continue;
    }
    if (!isName(t) || taken.has(i) || next?.text === "(" || next?.text === ".") continue;
    if (prev?.text === "::" || prev?.text === "as" || /^[:@]/.test(t.text)) continue;
    if (prev?.text === "." && isName(tokens[i - 2])) {
      const qualifier = (tokens[i - 2] as SqlToken).text;
      if (qualifier === "excluded") {
        const { tables } = visibleTables(scope);
        if (tables[0] !== undefined) uses.columns.push({ table: tables[0], column: t.text, line: t.line, certain: tables.length === 1 });
        continue;
      }
      const table = resolveAlias(scope, qualifier);
      if (typeof table === "string") uses.columns.push({ table, column: t.text, line: t.line, certain: true });
      continue;
    }
    if (t.kind === "word" && KEYWORDS.has(t.text)) continue;
    const { tables, onlyOne } = visibleTables(scope);
    for (const table of tables) uses.columns.push({ table, column: t.text, line: t.line, certain: onlyOne });
  }

  // `INSERT INTO t (a, b) SELECT ...`: the list belongs to `t` whatever the SELECT reads.
  for (let i = 0; i < tokens.length; i++) {
    if (tokens[i]?.text !== "into") continue;
    const name = readName(tokens, i + 1);
    if (name === undefined || tokens[name.next]?.text !== "(") continue;
    for (let j = name.next + 1; j < tokens.length && tokens[j]?.text !== ")"; j++) {
      const column = tokens[j];
      if (!isName(column)) continue;
      uses.columns = uses.columns.filter((c) => c.line !== column.line || c.column !== column.text || c.certain);
      uses.columns.push({ table: name.name, column: column.text, line: column.line, certain: true });
    }
  }
  return uses;
}

interface Cte {
  name: string;
  visibleFrom: number;
  end: number;
}

/** CTE names with the token range in which each hides a table of the same name. */
function readCtes(tokens: readonly SqlToken[], taken: Set<number>): Cte[] {
  const closes = new Map<number, number>();
  const parentOf: number[] = [];
  const stack: number[] = [];
  tokens.forEach((t, i) => {
    parentOf[i] = stack.at(-1) ?? -1;
    if (t.text === "(") stack.push(i);
    else if (t.text === ")" && stack.length > 0) closes.set(stack.pop() as number, i);
  });
  const ctes: Cte[] = [];
  for (let i = 0; i < tokens.length; i++) {
    if (tokens[i]?.text !== "with" || tokens[i]?.kind !== "word") continue;
    const parent = parentOf[i] as number;
    let end = closes.get(parent) ?? tokens.length;
    for (let j = i + 1; j < end; j++) if (tokens[j]?.text === ";" && parentOf[j] === parent) end = j;
    const recursive = tokens[i + 1]?.text === "recursive";
    let at = i + (recursive ? 2 : 1);
    while (at < end && isName(tokens[at])) {
      const from = at;
      const name = (tokens[at] as SqlToken).text;
      at++;
      if (tokens[at]?.text === "(") at = (closes.get(at) ?? end) + 1;
      if (tokens[at]?.text !== "as") break;
      at++;
      if (tokens[at]?.text === "not") at++;
      if (tokens[at]?.text === "materialized") at++;
      const close = closes.get(at);
      if (close === undefined) break;
      for (let k = from; k < at; k++) taken.add(k);
      ctes.push({ name, visibleFrom: recursive ? i : close + 1, end });
      at = close + 1;
      if (tokens[at]?.text !== ",") break;
      at++;
    }
  }
  return ctes;
}

function insideCall(tokens: readonly SqlToken[], at: number): boolean {
  let depth = 0;
  for (let i = at - 1; i >= 0; i--) {
    const text = tokens[i]?.text;
    if (text === ")") depth++;
    else if (text === "(") {
      if (depth === 0) return isName(tokens[i - 1]) && !/^(select|with|insert|update|delete)$/.test(tokens[i + 1]?.text ?? "");
      depth--;
    }
  }
  return false;
}

export interface QuerySite {
  sourceUri: string;
  /** Line of the literal's first character. */
  line: number;
  confidence: number;
}

/** Edges from the code holding a query to the tables and columns the query names. */
export function queryEdges(sql: string, site: QuerySite): CanonicalEdge[] {
  const uses = analyzeQuery(sql);
  const edges: CanonicalEdge[] = [];
  const add = (target: string, kind: string, line: number, exact: boolean): void => {
    edges.push({
      sourceUri: site.sourceUri,
      targetUri: `sql://table/${target}`,
      kind,
      line: site.line + line,
      provenance: exact ? "cross_boundary_exact" : "cross_boundary_inferred",
      confidence: exact ? site.confidence : 0.5,
    });
  };
  // A table is reported where the query starts, as one use of the table.
  for (const table of uses.tables.keys()) add(table, "reads_table", 0, true);
  for (const [table, line] of uses.stars) add(table, "reads_members", line, false);
  const seen = new Set<string>();
  for (const c of uses.columns) {
    const key = `${c.table}.${c.column}:${c.line}`;
    if (seen.has(key)) continue;
    seen.add(key);
    add(`${c.table}.${c.column}`, "reads_column", c.line, c.certain);
  }
  return edges;
}

export { HOLE };
