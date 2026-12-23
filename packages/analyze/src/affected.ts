import type { StoredEdgeRow, StoredNodeRow, UnifiedReadView } from "@kolid/store";
import { MEMBER_OF } from "./files.js";

/** Inclusive lines of the current file. */
export interface LineRange {
  start: number;
  end: number;
}

export interface ChangedFile {
  path: string;
  /** Lines that differ from the base; undefined when the whole file counts as changed. */
  ranges?: readonly LineRange[] | undefined;
}

export interface TestSelection {
  isTest: (path: string) => boolean;
  /** Current text of a repo file. */
  read: (path: string) => string | undefined;
}

const WORD = /[\p{L}_$][\p{L}\p{N}_$]*/gu;
/** A line that only brings names in or passes them on. */
const IMPORT_LINE = /^\s*(?:import\b|from\s+\S+\s+import\b|export\s+(?:type\s+)?[*{]|(?:pub(?:\([^)]*\))?\s+)?use\s)/;
const BLANK_OR_COMMENT = /^\s*(?:$|\/\/|#(?![[!])|\/?\*|--)/;
/** Members that callers outside the text of a program reach: the runtime, printing, sorting, operators. */
const IMPLICIT = /^(?:constructor|new|__\w+__|to[A-Z]\w*|valueOf|then|next|return|throw|default|String|Error|Unwrap|Is|As|Len|Less|Swap|Push|Pop|Read|ReadFrom|ReadAt|ReadByte|Write|WriteTo|WriteString|WriteHeader|Flush|Hijack|Seek|Close|RoundTrip|ServeHTTP|(?:Un)?[Mm]arshal\w*|Scan|Value|Format|fmt|drop|from|into|try_from|deref|deref_mut|eq|cmp|partial_cmp|hash|clone|index|as_ref|borrow|poll|call|serialize|deserialize|setUp|tearDown|set_up|tear_down|has|ownKeys|deleteProperty|defineProperty|getOwnPropertyDescriptor|apply|construct|\w+Callback|handleEvent)$/;
const USES = new Set(["calls", "renders", "references", "extends", "implements", "dispatches"]);
const FILE_SCHEME = "file://";

/** Prose in comments and strings names nothing. A string that is one word may, as in `target["name"]`. */
function withoutProse(line: string): string {
  return line
    .replace(/(["'])(?:\\.|(?!\1)[^\\])*\1/g, (s) => (/^.[\w$.:-]*.$/.test(s) ? s : " ".repeat(s.length)))
    .replace(/(^|\s)\/\/.*$/, "$1");
}

/** 1-based lines of import statements, those that span several lines included. */
function importLines(lines: readonly string[]): Set<number> {
  const found = new Set<number>();
  let open = 0;
  lines.forEach((text, i) => {
    if (open === 0 && !IMPORT_LINE.test(text)) return;
    found.add(i + 1);
    const code = withoutProse(text);
    open = Math.max(0, open + (code.match(/[({]/g)?.length ?? 0) - (code.match(/[)}]/g)?.length ?? 0));
  });
  return found;
}

/** Functions that run or are handed to a framework as the file loads: Go's `init`, and decorated ones. */
const foundOnLoad = (node: StoredNodeRow, text: readonly string[]): boolean =>
  node.kind === "function" && (node.name === "init" || /^\s*@\w/.test(text[node.startLine - 1] ?? ""));

/** `const x = make()` runs `make` at once; `const x = { run() { make(); } }` does not. */
function runsOnLoad(unit: Unit, text: readonly string[]): boolean {
  const code = unit.lines.map((l) => withoutProse(text[l - 1] ?? "")).join("\n");
  // The type annotation may hold arrows of its own.
  const value = code.slice(Math.max(0, code.search(/(?<![=!<>])=(?![=>])/)) + 1);
  return /[\w$>)\]]\s*(?:\(|`)/.test((value.split("=>")[0] ?? "").replace(/\b(?:function|if|for|while|switch|catch)\b\s*\w*\s*\(/g, ""));
}

const bare = (name: string): string => name.replace(/^#/, "");

function push<K, V>(map: Map<K, V[]>, key: K, value: V): void {
  const list = map.get(key);
  if (list === undefined) map.set(key, [value]);
  else list.push(value);
}

/** Code that runs as one: a top-level symbol, a member, or a file's top-level statements. */
interface Unit {
  file: SourceFile;
  /** Undefined for a file's top-level statements. */
  node?: StoredNodeRow;
  /** The class or object that holds this member. */
  holder?: Unit;
  members: Unit[];
  /** Runs with its holder, whoever names it. */
  open: boolean;
  /** A member written in another file than its type. */
  orphan?: boolean | undefined;
  lines: number[];
  uses?: Uses;
}

interface Uses {
  units: Set<Unit>;
  /** Names read from some object whose type is not known here. */
  members: Set<string>;
}

interface SourceFile {
  path: string;
  id: number;
  module: Unit;
  /** Top-level symbols by name. */
  top: Map<string, Unit[]>;
  units: Unit[];
  orphans: Map<string, Unit[]>;
  /** Constants whose value is computed when the file loads. */
  onLoad: Unit[];
  /** Unit of each line; undefined entries are top-level statements. */
  owner: (Unit | undefined)[];
  text: string[];
  imports: Set<number>;
  importedNames: Set<string>;
  /** Local name to the name it was imported under. */
  aliases: Map<string, string>;
  dependencies: Set<SourceFile>;
  dependents: Set<SourceFile>;
  edges: StoredEdgeRow[];
  loads?: Set<SourceFile> | undefined;
}

/**
 * What each test can run, by rapid type analysis over names instead of types.
 *
 * Starting from the test's own top-level code, a top-level symbol runs once running code that can
 * see its file names it, and a member runs once its holder is in play and running code names the
 * member on any object. Both rules err towards running too much. Members that something outside the
 * repository may call, because of a decorator, a foreign base type or a runtime protocol, run
 * with their holder. Top-level statements run in every test that loads the file.
 */
class Program {
  readonly files = new Map<string, SourceFile>();
  /** Files that load together, such as those of one package. */
  private readonly groups = new Map<string, SourceFile[]>();
  private readonly byUri = new Map<string, Unit[]>();
  /** A name a barrel gives to a symbol, to that symbol. */
  private readonly renamed = new Map<string, Unit[]>();
  private readonly byName = new Map<string, Unit[]>();

  constructor(view: UnifiedReadView, read: (path: string) => string | undefined) {
    const { nodes, edges } = view.loadGraph();
    const byFile = new Map<string, StoredNodeRow[]>();
    for (const n of nodes) if (n.endLine >= n.startLine) push(byFile, n.filePath, n);
    // A file may hold no symbol at all, such as a test or a script.
    const loaded = edges.flatMap((e) => (e.targetUri.startsWith(FILE_SCHEME) ? [e.targetUri.slice(FILE_SCHEME.length)] : []));
    for (const path of new Set([...byFile.keys(), ...loaded, ...edges.map((e) => e.filePath)])) this.addFile(path, byFile.get(path) ?? [], read(path) ?? "");
    for (const file of this.files.values()) for (const unit of file.units) if (unit.holder === undefined && unit.orphan !== true && unit.node !== undefined) push(this.byName, bare(unit.node.name), unit);
    for (const e of edges) {
      const file = e.kind === MEMBER_OF ? this.files.get(e.filePath) : undefined;
      if (file !== undefined) push(this.groups, e.targetUri, file);
    }
    for (const e of edges) this.addEdge(e);
    this.markOpen();
  }

  private addFile(path: string, nodes: StoredNodeRow[], content: string): void {
    const text = content.split("\n");
    const imports = importLines(text);
    const importing = text.filter((l, i) => imports.has(i + 1) || /\brequire\(/.test(l));
    const file: SourceFile = {
      path, id: this.files.size, module: undefined as unknown as Unit, top: new Map(), units: [], onLoad: [], orphans: new Map(), owner: [], text, imports,
      importedNames: new Set(importing.flatMap((l) => l.match(WORD) ?? [])), aliases: new Map(), dependencies: new Set(), dependents: new Set(), edges: [],
    };
    for (const line of importing) for (const m of line.matchAll(/([\w$]+)(?:\s+as\s+|\s*:\s*)([\w$]+)/g)) file.aliases.set(m[2] as string, m[1] as string);
    file.module = { file, members: [], open: true, lines: [] };
    this.files.set(path, file);

    const units = new Map<string, Unit>();
    const ordered = [...nodes].sort((a, b) => a.startLine - b.startLine || b.endLine - a.endLine || a.symbolUri.length - b.symbolUri.length);
    for (const node of ordered) {
      const dot = node.symbolUri.lastIndexOf(".");
      const holder = dot > node.symbolUri.indexOf("#") && node.symbolUri.includes("#") ? units.get(node.symbolUri.slice(0, dot)) : undefined;
      let unit: Unit | undefined;
      // Overloads, nested functions and constructors run with what surrounds them.
      const same = units.get(node.symbolUri);
      if (same !== undefined) unit = same;
      else if (holder !== undefined && (node.kind === "nested_function" || node.name === "constructor" || node.name === "__init__")) unit = holder;
      else {
        unit = { file, node, members: [], open: false, lines: [] };
        file.units.push(unit);
        if (holder !== undefined) {
          unit.holder = holder;
          holder.members.push(unit);
        } else if (dot > node.symbolUri.indexOf("#") && node.symbolUri.includes("#") && node.kind === "method") {
          unit.orphan = true;
          push(file.orphans, bare(node.name), unit);
        } else push(file.top, bare(node.name), unit);
      }
      units.set(node.symbolUri, unit);
      push(this.byUri, node.symbolUri, unit);
      for (let line = node.startLine; line <= node.endLine; line++) file.owner[line] = unit;
    }
    text.forEach((_, i) => {
      const line = i + 1;
      if (imports.has(line)) return;
      const unit = file.owner[line] ?? file.module;
      unit.lines.push(line);
      // Decorators, and a base class that is computed, run when the file loads.
      if (unit !== file.module && (/^\s*@\w/.test(text[i] ?? "") || /^\s*(?:export\s+)?(?:default\s+)?class\b.*\bextends\s+[\w.]+\s*\(/.test(text[i] ?? ""))) file.module.lines.push(line);
    });
    for (const unit of file.units) if (unit.holder === undefined && unit.node !== undefined && (unit.node.kind === "const" ? runsOnLoad(unit, text) : foundOnLoad(unit.node, text))) file.onLoad.push(unit);
  }

  private addEdge(e: StoredEdgeRow): void {
    const from = this.files.get(e.filePath);
    if (from === undefined) return;
    from.edges.push(e);
    const targets = this.byUri.get(e.targetUri) ?? [];
    const file = e.targetUri.startsWith(FILE_SCHEME) ? this.files.get(e.targetUri.slice(FILE_SCHEME.length)) : undefined;
    for (const f of file === undefined ? (this.groups.get(e.targetUri) ?? targets.map((u) => u.file)) : [file]) {
      if (f === from || f === undefined) continue;
      from.dependencies.add(f);
      f.dependents.add(from);
    }
    if (e.kind === "reexports") {
      const alias = bare(e.sourceUri.slice(e.sourceUri.indexOf("#") + 1));
      for (const unit of targets) if (/^[\w$]+$/.test(alias) && alias !== unit.node?.name) push(this.renamed, alias, unit);
    }
  }

  /** Members that code outside the repository can call without naming them here. */
  private markOpen(): void {
    const named = new Set<string>();
    for (const file of this.files.values()) {
      file.text.forEach((line, i) => {
        const declared = file.owner[i + 1]?.node;
        for (const m of this.words(line)) if (m.member && !(declared?.startLine === i + 1 && bare(declared.name) === m.word)) named.add(m.word);
      });
    }
    for (const file of this.files.values()) {
      for (const unit of file.units) {
        if ((unit.holder === undefined && unit.orphan !== true) || unit.node === undefined) continue;
        const name = bare(unit.node.name);
        const above = file.text.slice(Math.max(0, unit.node.startLine - 2), unit.node.startLine).map((l) => l.trim());
        unit.open = !named.has(name) || IMPLICIT.test(name) || above.some((l) => /^(?:@|#\[)/.test(l)) || (unit.holder !== undefined && this.hasForeignBase(unit.holder));
      }
    }
  }

  private foreign = new Map<Unit, boolean>();
  private hasForeignBase(holder: Unit): boolean {
    let known = this.foreign.get(holder);
    if (known === undefined) {
      const start = holder.node?.startLine ?? 1;
      const header = holder.file.text.slice(start - 1, start + 4).join(" ").split("{")[0] ?? "";
      const bases = /\bextends\b(.*)/.exec(header)?.[1] ?? /\bimplements\b(.*)/.exec(header)?.[1] ?? /\bclass\s+\w+\s*\(([^)]*)\)/.exec(header)?.[1] ?? "";
      const outside = (bases.replace(/<[^<>]*(?:<[^<>]*>[^<>]*)*>/g, "").match(WORD) ?? []).filter((w) => !/^(?:implements|extends|Object|object|ABC|Error)$/.test(w));
      known = outside.some((w) => this.resolve(holder.file, w).length === 0 || this.importedFromOutside(holder.file, w));
      this.foreign.set(holder, known);
    }
    return known;
  }

  private importedFromOutside(file: SourceFile, name: string): boolean {
    if (!file.importedNames.has(name)) return false;
    const lines = file.text.flatMap((l, i) => (file.imports.has(i + 1) && new Set<string>(l.match(WORD)).has(name) ? [i + 1] : []));
    return lines.length > 0 && !lines.some((line) => {
      let first = line;
      while (first > 1 && !IMPORT_LINE.test(file.text[first - 1] ?? "") && file.imports.has(first - 1)) first--;
      let last = line;
      while (file.imports.has(last + 1) && !IMPORT_LINE.test(file.text[last] ?? "")) last++;
      return file.edges.some((e) => e.line !== null && e.line >= first && e.line <= last && (e.targetUri.startsWith(FILE_SCHEME) || this.byUri.has(e.targetUri)));
    });
  }

  private *words(text: string): Generator<{ word: string; member: boolean; plain: boolean; object: string | undefined }> {
    if (BLANK_OR_COMMENT.test(text)) return;
    const code = withoutProse(text);
    for (const match of code.matchAll(WORD)) {
      // `this.#field` names `field`.
      const before = code.slice(0, match.index).replace(/#$/, "");
      const object = /([\p{L}_$][\p{L}\p{N}_$]*)\s*(?:\?\.|\.|::)\s*$/u.exec(before)?.[1];
      const dotted = object !== undefined || /(?:[^.]\.|::)\s*$/.test(before);
      // A member is reached through its object, by destructuring, or by a computed key.
      yield { word: match[0], object, plain: !dotted, member: dotted || /["'`]$|[{,]\s*$|^\s*$/.test(before) };
    }
  }

  /** Every file that loading `file` can load, itself included. */
  loads(file: SourceFile): Set<SourceFile> {
    if (file.loads === undefined) {
      file.loads = new Set([file]);
      for (const f of file.loads) for (const next of f.dependencies) file.loads.add(next);
    }
    return file.loads;
  }

  /** Files that load one of `paths`, themselves included. */
  loadedBy(paths: readonly string[]): Set<string> {
    const found = new Set(paths.flatMap((p) => this.files.get(p) ?? []));
    for (const f of found) for (const next of f.dependents) found.add(next);
    return new Set([...paths, ...[...found].map((f) => f.path)]);
  }

  private usesOf(unit: Unit): Uses {
    if (unit.uses !== undefined) return unit.uses;
    const { file } = unit;
    const uses: Uses = { units: new Set(), members: new Set() };
    const typeOnly = unit.node?.kind === "interface" || unit.node?.kind === "type_alias";
    for (const line of unit.lines) {
      for (const m of this.words(file.text[line - 1] ?? "")) {
        // A type runs nothing, so the members it lists are not calls.
        if (m.member && !typeOnly) uses.members.add(m.word);
        // After a dot it is a top-level symbol only when a module stands before the dot.
        if (!m.plain && !(m.object !== undefined && file.importedNames.has(m.object))) continue;
        for (const target of this.resolve(file, m.word)) uses.units.add(target);
      }
    }
    for (const e of file.edges) {
      if (!USES.has(e.kind) || e.line === null || (file.owner[e.line] ?? file.module) !== unit) continue;
      for (const target of this.byUri.get(e.targetUri) ?? []) uses.units.add(target);
    }
    uses.units.delete(unit);
    return (unit.uses = uses);
  }

  /** Top-level symbols that `name` can stand for in `file`. */
  private resolve(file: SourceFile, name: string): Unit[] {
    const own = file.top.get(name);
    if (own !== undefined) return own;
    const original = file.aliases.get(name);
    const found = [name, ...(original === undefined ? [] : [original])].flatMap((n) => [...(this.byName.get(n) ?? []), ...(this.renamed.get(n) ?? [])]);
    if (found.length === 0) return found;
    const visible = this.loads(file);
    return found.filter((u) => visible.has(u.file));
  }

  /** Calls `reach` for each unit the test can run; stops when it returns true. */
  run(test: SourceFile, reach: (unit: Unit) => boolean): boolean {
    const live = new Set<Unit>();
    const names = new Set<string>();
    const waiting = new Map<string, Unit[]>();
    const queue: Unit[] = [];
    const add = (unit: Unit): void => {
      if (live.has(unit)) return;
      live.add(unit);
      queue.push(unit);
      if (unit.holder !== undefined) add(unit.holder);
      for (const member of unit.members) {
        const name = bare(member.node?.name ?? "");
        if (member.open || names.has(name)) add(member);
        else push(waiting, name, member);
      }
    };
    // A runner finds test functions on its own, whatever names them.
    test.units.forEach(add);
    for (const file of this.loads(test)) {
      add(file.module);
      file.onLoad.forEach(add);
      // Whether the type is in play is not known here, so its members only wait for their name.
      for (const [name, units] of file.orphans) {
        for (const unit of units) {
          if (unit.open || names.has(name)) add(unit);
          else push(waiting, name, unit);
        }
      }
    }
    while (queue.length > 0) {
      const unit = queue.pop() as Unit;
      if (reach(unit)) return true;
      const uses = this.usesOf(unit);
      for (const target of uses.units) add(target);
      for (const name of uses.members) {
        if (names.has(name)) continue;
        names.add(name);
        waiting.get(name)?.forEach(add);
        waiting.delete(name);
      }
    }
    return false;
  }

  /** What an edit touches; undefined when it cannot be narrowed below the file. */
  changedUnits({ path, ranges }: ChangedFile): Unit[] | undefined {
    const file = this.files.get(path);
    if (file === undefined || ranges === undefined || file.units.length === 0) return undefined;
    const changed = new Set<Unit>();
    for (const { start, end } of ranges) {
      for (let line = start; line <= Math.min(end, file.text.length); line++) {
        const content = file.text[line - 1] ?? "";
        const unit = file.owner[line];
        if (unit !== undefined) changed.add(unit);
        else if (BLANK_OR_COMMENT.test(content)) continue;
        // A bare `import "x"` runs code; the others only matter to whoever uses the names.
        else if (file.imports.has(line) && !/^\s*import\s*["']/.test(content) && !/^\s*export\b/.test(content)) {
          const names = new Set(content.match(WORD));
          for (const user of [file.module, ...file.units]) if (user.lines.some((l) => (file.text[l - 1]?.match(WORD) ?? []).some((w) => names.has(w)))) changed.add(user);
        } else return undefined;
      }
    }
    return [...changed];
  }
}

const programs = new WeakMap<UnifiedReadView, Program>();

/** Test files that can run something the changes touch, judged by symbol. Never more than the tests that depend on the changed files. */
export function selectTestFiles(view: UnifiedReadView, changes: readonly ChangedFile[], options: TestSelection): Set<string> {
  const selected = new Set<string>();
  let program = programs.get(view);
  if (program === undefined) programs.set(view, (program = new Program(view, options.read)));
  const candidates = [...program.loadedBy(changes.map((c) => c.path))].filter(options.isTest);

  const wanted = new Set<Unit>();
  const whole: string[] = [];
  for (const change of changes) {
    const units = program.changedUnits(change);
    if (units === undefined) whole.push(change.path);
    else units.forEach((u) => wanted.add(u));
    if (options.isTest(change.path)) selected.add(change.path);
  }
  if (whole.length > 0) for (const f of program.loadedBy(whole)) if (options.isTest(f)) selected.add(f);
  if (wanted.size === 0) return selected;
  for (const path of candidates) {
    if (selected.has(path)) continue;
    const test = program.files.get(path);
    if (test === undefined || program.run(test, (unit) => wanted.has(unit))) selected.add(path);
  }
  return selected;
}
