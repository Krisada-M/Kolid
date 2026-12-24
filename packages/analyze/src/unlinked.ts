import type { Mention, StoredNodeRow, UnifiedReadView } from "@kolid/store";
import { BLANK_OR_COMMENT, IMPORT_LINE, withoutProse } from "./affected.js";
import { TEST_FILE } from "./duplicates.js";
import { MEMBER_OF } from "./files.js";

/** Where a name is used without a link that says what it means there. */
export interface NameUse {
  /** Smallest symbol around the use, or the file. */
  sourceUri: string;
  path: string;
  line: number;
}

export interface NameUses {
  uses: NameUse[];
  /** Symbols that have this name, the one asked about included. */
  sharedBy: number;
}

export const isTestPath = (path: string): boolean => TEST_FILE.test(path);

/** The word that code writes to use a symbol: `run` for `Server.run`. */
export const wordOf = (node: StoredNodeRow): string => node.name.slice(node.name.lastIndexOf(".") + 1).replace(/^#/, "");

/** Declared in code, unlike a table or a setting, which other files name in their own ways. */
export const isCodeSymbol = (node: StoredNodeRow): boolean => node.symbolUri.includes(`://${node.filePath}#`) && /^[\p{L}_$][\p{L}\p{N}_$]*$/u.test(wordOf(node));

/** Not parsed, but holds code that calls other code. */
const TEMPLATE = /\.(?:svelte|vue|astro|html?|ejs|hbs|erb|jinja2?|tmpl|gotmpl|ipynb)$/;

/** Files whose code can name a top-level symbol of `file` directly: the ones that load it, barrels included, and its directory. */
function viewers(view: UnifiedReadView, file: string): (path: string) => boolean {
  const seen = new Set([file]);
  const queue = [file];
  for (let at = queue.pop(); at !== undefined && seen.size < 5000; at = queue.pop()) {
    // In some languages a file is loaded as part of its package.
    const packages = view.getOutgoingEdges(`file://${at}`).filter((e) => e.kind === MEMBER_OF).map((e) => e.targetUri);
    for (const e of [`file://${at}`, ...packages].flatMap((uri) => view.getIncomingEdges(uri))) {
      if (seen.has(e.filePath)) continue;
      seen.add(e.filePath);
      // What a file loads is visible through it only when it hands it on.
      if (e.kind === "reexports" || /(?:^|\/)(?:index|mod|lib|__init__)\.\w+$/.test(e.filePath)) queue.push(e.filePath);
    }
  }
  const directory = file.slice(0, file.lastIndexOf("/") + 1);
  return (path) => seen.has(path) || path.slice(0, path.lastIndexOf("/") + 1) === directory;
}

const within = (uri: string, outer: string): boolean => uri === outer || uri.startsWith(`${outer}.`);

/** Uses of a symbol's name anywhere in the repository, except where the name is declared or imported. */
export function nameUses(view: UnifiedReadView, node: StoredNodeRow, mentions: readonly Mention[]): NameUses {
  const word = wordOf(node);
  const owners = view.findNodesByExactName(word).filter(isCodeSymbol);
  const sharedBy = Math.max(1, new Set(owners.map((n) => n.symbolUri)).size);
  const isMember = node.kind === "method";
  const local = node.kind === "nested_function";
  const asMember = new RegExp(`(?:\\.|::|->|["'\`{,(]\\s*)#?${word.replaceAll("$", "\\$")}(?![\\w$])`);

  const declaredAt = new Set<string>();
  for (const n of owners) {
    const at = mentions.find((m) => m.path === n.filePath && m.line >= n.startLine && m.line <= n.endLine);
    // A line may both declare and use it, as minified code does.
    if (at !== undefined && at.text.split(new RegExp(`(?<![\\w$])${word.replaceAll("$", "\\$")}(?![\\w$])`)).length === 2) declaredAt.add(`${at.path}:${at.line}`);
  }

  // A test file may declare nothing and still load what it uses.
  const parsed = new Map<string, boolean>();
  const isParsed = (path: string): boolean => {
    if (!parsed.has(path)) parsed.set(path, (symbols.get(path)?.length ?? 0) > 0 || view.getOutgoingEdges(`file://${path}`).length > 0);
    return parsed.get(path) as boolean;
  };
  const symbols = new Map<string, StoredNodeRow[]>();
  const found = new Map<string, NameUse>();
  for (const { path, line, text } of mentions) {
    if (declaredAt.has(`${path}:${line}`)) continue;
    if (!symbols.has(path)) symbols.set(path, view.getNodesInFile(path));
    const inFile = symbols.get(path) as StoredNodeRow[];
    if (local && path !== node.filePath) continue;
    if (!isParsed(path) && !TEMPLATE.test(path)) {
      // In a settings file the word alone means nothing; `"src/jobs.run"` may.
      if (!new RegExp(`[./#:"']${word.replaceAll("$", "\\$")}(?![\\w$])`).test(text)) continue;
    } else if (isParsed(path)) {
      if (BLANK_OR_COMMENT.test(text) || IMPORT_LINE.test(text)) continue;
      const code = withoutProse(text);
      if (isMember ? !asMember.test(code) : !new RegExp(`(?<![\\w$])${word.replaceAll("$", "\\$")}(?![\\w$])`).test(code)) continue;
    }
    let around: StoredNodeRow | undefined;
    for (const n of inFile) {
      if (n.startLine <= line && line <= n.endLine && (around === undefined || n.endLine - n.startLine < around.endLine - around.startLine)) around = n;
    }
    const sourceUri = around?.symbolUri ?? `file://${path}`;
    if (within(sourceUri, node.symbolUri) || found.has(sourceUri)) continue;
    found.set(sourceUri, { sourceUri, path, line });
  }
  const all = [...found.values()];
  const code = all.filter((u) => isParsed(u.path) || TEMPLATE.test(u.path));
  const uses = code.length > 0 ? code : all;
  if (isMember || local) return { uses, sharedBy };
  // Only narrows: when no file that sees the symbol uses it, the others are still worth a look.
  const sees = viewers(view, node.filePath);
  const seen = uses.filter((u) => sees(u.path) || TEMPLATE.test(u.path));
  return { uses: seen.length > 0 ? seen : uses, sharedBy };
}
