import type { StoredNodeRow, UnifiedReadView } from "@kolid/store";

export interface DuplicateHelper {
  /** Function this work added. */
  added: StoredNodeRow;
  /** One that was already there and does the same. */
  original: StoredNodeRow;
  callers: number;
  similarity: number;
}

export interface DuplicateOptions {
  read: (path: string) => string | undefined;
  isTest?: ((path: string) => boolean) | undefined;
}

export const TEST_FILE = /\.(?:test|spec)\.|_test\.|(?:^|\/)(?:tests?|__tests__|testdata|fixtures|benches|examples?)\/|(?:^|\/)(?:test_|conftest)/;

/** Shorter functions look alike by chance. */
const MIN_TOKENS = 30;
const SAME = 0.9;
/** Enough when the names match too. */
const SAME_WITH_NAME = 0.6;
const SHINGLE = 4;
const COMMENT = /\/\*[\s\S]*?\*\/|(^|\s)\/\/[^\n]*|^\s*#(?![[!]).*$/gm;
const TOKEN = /"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|[\p{L}_$][\p{L}\p{N}_$]*|\d[\w.]*|=>|->|::|[=!<>]=+|&&|\|\||[^\s\w]/gu;
const KEYWORD = /^(?:if|else|for|while|return|await|async|yield|throw|raise|try|except|catch|finally|new|in|of|not|and|or|is|None|null|nil|undefined|true|false|True|False|match|switch|case|break|continue|range|let|const|var|mut|def|fn|func|function|typeof|instanceof|with|lambda|loop)$/;

/** Names a writer picks freely become `v`. What is called, which member is read, and types and constants stay. */
function normalised(text: string): string[] {
  const tokens = text.replace(COMMENT, " ").match(TOKEN) ?? [];
  return tokens.flatMap((t, i) => {
    if (t === ";" || t === ",") return [];
    if (!/^[\p{L}_$]/u.test(t) || KEYWORD.test(t)) return [t.replace(/^'(.*)'$/s, '"$1"')];
    return [tokens[i - 1] === "." || tokens[i - 1] === "::" || tokens[i + 1] === "(" || /^[A-Z]/.test(t) ? t : "v"];
  });
}

function shingles(tokens: readonly string[]): Set<string> {
  const out = new Set<string>();
  for (let i = 0; i + SHINGLE <= tokens.length; i++) out.add(tokens.slice(i, i + SHINGLE).join(" "));
  return out;
}

function similarity(a: ReadonlySet<string>, b: ReadonlySet<string>): number {
  let shared = 0;
  for (const s of a) if (b.has(s)) shared++;
  return shared / (a.size + b.size - shared);
}

const languageOf = (n: StoredNodeRow): string => n.symbolUri.slice(0, n.symbolUri.indexOf("://"));

/** Functions this work added that repeat one the repository already has. */
export function findDuplicateHelpers(view: UnifiedReadView, { read, isTest = (path) => TEST_FILE.test(path) }: DuplicateOptions): DuplicateHelper[] {
  const changed = new Set(view.getDeltaChanges().filter((c) => c.status !== "deleted").map((c) => c.filePath));
  if (changed.size === 0) return [];
  const known = new Set(view.getReplacedSymbols());
  const wanted = (n: StoredNodeRow): boolean => n.kind === "function" && n.endLine > n.startLine && !/^(?:init|main)$/.test(n.name) && !/#(?:\w+\.)*tests?\./.test(n.symbolUri) && !isTest(n.filePath);
  const nameOf = (uri: string): string => uri.slice(uri.indexOf("#") + 1);
  // A symbol that left one file and turned up in another was moved, not written.
  const current = new Set([...changed].flatMap((f) => view.getNodesInFile(f)).map((n) => n.symbolUri));
  const moved = new Set([...known].filter((uri) => !current.has(uri)).map(nameOf));
  const isNew = (n: StoredNodeRow): boolean => changed.has(n.filePath) && !known.has(n.symbolUri) && !moved.has(nameOf(n.symbolUri));

  const texts = new Map<string, string[] | undefined>();
  const bodies = new Map<StoredNodeRow, Set<string> | undefined>();
  const body = (n: StoredNodeRow): Set<string> | undefined => {
    if (!bodies.has(n)) {
      if (!texts.has(n.filePath)) texts.set(n.filePath, read(n.filePath)?.split("\n"));
      const text = texts.get(n.filePath)?.slice(n.startLine - 1, n.endLine).join("\n") ?? "";
      // The declaration itself names the function; start after it.
      const tokens = normalised(text.slice(Math.max(0, text.indexOf(n.name)) + n.name.length));
      bodies.set(n, tokens.length < MIN_TOKENS ? undefined : shingles(tokens));
    }
    return bodies.get(n);
  };

  const added = [...changed].flatMap((f) => view.getNodesInFile(f)).filter((n) => wanted(n) && isNew(n) && body(n) !== undefined);
  if (added.length === 0) return [];
  const existing = view.loadGraph().nodes.filter((n) => wanted(n) && !isNew(n));

  return added.flatMap((n) => {
    const own = body(n) as Set<string>;
    let best: { original: StoredNodeRow; similarity: number } | undefined;
    for (const other of existing) {
      if (languageOf(other) !== languageOf(n)) continue;
      const theirs = body(other);
      if (theirs === undefined) continue;
      const needed = other.name === n.name ? SAME_WITH_NAME : SAME;
      // Sets this different in size cannot be similar enough.
      if (Math.min(own.size, theirs.size) / Math.max(own.size, theirs.size) < needed) continue;
      const score = similarity(own, theirs);
      if (score >= needed && score > (best?.similarity ?? 0)) best = { original: other, similarity: score };
    }
    if (best === undefined) return [];
    const callers = new Set(view.getIncomingEdges(best.original.symbolUri).filter((e) => e.kind === "calls" || e.kind === "renders").map((e) => e.sourceUri));
    return [{ added: n, original: best.original, callers: callers.size, similarity: best.similarity }];
  });
}
