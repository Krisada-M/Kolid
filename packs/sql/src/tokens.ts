/** Stands for a value or fragment filled in at run time, such as `${table}`. */
export const HOLE = "\u0001";

export interface SqlToken {
  /** Lowercase text; quotes are removed from identifiers. */
  text: string;
  kind: "word" | "quoted" | "string" | "punct" | "hole" | "other";
  /** Lines after the start of the text, from 0. */
  line: number;
}

const SCANNER =
  /--[^\n]*|\/\*[\s\S]*?(?:\*\/|$)|\$([A-Za-z_]\w*)?\$[\s\S]*?(?:\$\1\$|$)|[eE]?'(?:''|\\'|[^'])*'|"(?:""|[^"])*"|`[^`]*`|\[[A-Za-z_]\w*\]|\u0001|\{\s*\w+\s*:\s*[A-Z][^{}]*\}|[A-Za-z_][\w$]*|[$:@?]\w*|\d+(?:\.\d+)?|::|[^\s]/g;

export function tokenizeSql(sql: string): SqlToken[] {
  const tokens: SqlToken[] = [];
  let line = 0;
  let end = 0;
  for (const match of sql.matchAll(SCANNER)) {
    const raw = match[0];
    for (let i = end; i < match.index; i++) if (sql[i] === "\n") line++;
    const at = line;
    for (const ch of raw) if (ch === "\n") line++;
    end = match.index + raw.length;
    if (raw.startsWith("--") || raw.startsWith("/*")) continue;
    const kind: SqlToken["kind"] =
      raw === HOLE ? "hole"
      : /^(?:[eE]?'|\$\w*\$)/.test(raw) ? "string"
      : /^["`[]./.test(raw) && raw.length > 2 ? "quoted"
      : /^[A-Za-z_]/.test(raw) ? "word"
      : /^[(),.;*=]$/.test(raw) ? "punct"
      : "other";
    tokens.push({ text: (kind === "quoted" ? raw.slice(1, -1) : raw).toLowerCase(), kind, line: at });
  }
  return tokens;
}

export const isName = (t: SqlToken | undefined): t is SqlToken =>
  t !== undefined && (t.kind === "word" || t.kind === "quoted") && /^[a-z_][\w$]*$/.test(t.text);

/** Reads `name` or `schema.name`; the schema is dropped, as everywhere in the graph. */
export function readName(tokens: readonly SqlToken[], at: number): { name: string; next: number } | undefined {
  let i = at;
  let token = tokens[i];
  if (!isName(token)) return undefined;
  while (tokens[i + 1]?.text === "." && isName(tokens[i + 2])) {
    i += 2;
    token = tokens[i] as SqlToken;
  }
  return { name: token.text, next: i + 1 };
}
