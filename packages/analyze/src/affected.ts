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
/** Files that only have these describe data and run nothing. */
const DATA = /^(?:defines|removes|declares|maps_to_\w+)$/;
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

const isSpace = (c: number): boolean => c === 32 || c === 9 || c === 13;
const isDigit = (c: number): boolean => c >= 48 && c <= 57;
const isLetter = (c: number): boolean => (c >= 97 && c <= 122) || (c >= 65 && c <= 90) || c === 95 || c === 36 || c >= 128;

/**
 * Each word of a line and how it is reached. Runs over every line of the repository, so it reads
 * characters instead of matching patterns.
 *
 * `member`: read from an object, by destructuring, or by a computed key. `plain`: no dot before it.
 * `object`: the name before the dot.
 */
function eachWord(text: string, visit: (word: string, member: boolean, plain: boolean, object: string | undefined) => void): void {
  if (BLANK_OR_COMMENT.test(text)) return;
  const code = /["']|\/\//.test(text) ? withoutProse(text) : text;
  for (let i = 0; i < code.length; i++) {
    if (!isLetter(code.charCodeAt(i))) continue;
    const start = i;
    while (i < code.length && (isLetter(code.charCodeAt(i)) || isDigit(code.charCodeAt(i)))) i++;
    // `this.#field` names `field`.
    const edge = code[start - 1] === "#" ? start - 1 : start;
    let b = edge - 1;
    while (b >= 0 && isSpace(code.charCodeAt(b))) b--;
    const before = code[b];
    let dotted = false;
    let object: string | undefined;
    if ((before === "." && b > 0 && code[b - 1] !== ".") || (before === ":" && code[b - 1] === ":")) {
      dotted = true;
      let o = before === ":" || code[b - 1] === "?" ? b - 2 : b - 1;
      while (o >= 0 && isSpace(code.charCodeAt(o))) o--;
      const end = o + 1;
      while (o >= 0 && (isLetter(code.charCodeAt(o)) || isDigit(code.charCodeAt(o)))) o--;
      let from = o + 1;
      while (from < end && isDigit(code.charCodeAt(from))) from++;
      if (from < end) object = code.slice(from, end);
    }
    const quoted = b === edge - 1 && (before === '"' || before === "'" || before === "`");
    visit(code.slice(start, i), dotted || b < 0 || quoted || before === "{" || before === ",", !dotted, object);
  }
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
  /** Position in `Program.units`. */
  id: number;
  uses?: Uses;
}

/** By number, because a walk for each test visits them over and over. */
interface Uses {
  units: Int32Array;
  /** Names of members read from some object whose type is not known here. */
  names: Int32Array;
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
  /** One bit for each file that loading this one can load. */
  loads?: Uint32Array | undefined;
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
    const paths = new Set(byFile.keys());
    for (const e of edges) {
      if (DATA.test(e.kind)) continue;
      paths.add(e.filePath);
      if (e.targetUri.startsWith(FILE_SCHEME)) paths.add(e.targetUri.slice(FILE_SCHEME.length));
    }
    for (const path of paths) this.addFile(path, byFile.get(path) ?? [], read(path) ?? "");
    for (const file of this.files.values()) for (const unit of file.units) if (unit.holder === undefined && unit.orphan !== true && unit.node !== undefined) push(this.byName, bare(unit.node.name), unit);
    for (const e of edges) {
      const file = e.kind === MEMBER_OF ? this.files.get(e.filePath) : undefined;
      if (file !== undefined) push(this.groups, e.targetUri, file);
    }
    for (const e of edges) this.addEdge(e);
    this.markOpen();
    this.numberNames();
  }

  private readonly units: Unit[] = [];
  private readonly fileList: SourceFile[] = [];
  /** Numbers of the names that members have; no other name matters to a walk. */
  private readonly nameIds = new Map<string, number>();
  private readonly byMemberName: Unit[][] = [];
  private nameOf = new Int32Array(0);

  private unit(unit: Unit): Unit {
    unit.id = this.units.push(unit) - 1;
    return unit;
  }

  private numberNames(): void {
    this.nameOf = new Int32Array(this.units.length).fill(-1);
    for (const unit of this.units) {
      if (unit.node === undefined || (unit.holder === undefined && unit.orphan !== true)) continue;
      const name = bare(unit.node.name);
      let id = this.nameIds.get(name);
      if (id === undefined) {
        this.nameIds.set(name, (id = this.byMemberName.length));
        this.byMemberName.push([]);
      }
      this.nameOf[unit.id] = id;
      this.byMemberName[id]?.push(unit);
    }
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
    file.module = this.unit({ file, members: [], open: true, lines: [], id: 0 });
    this.files.set(path, file);
    this.fileList.push(file);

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
        unit = this.unit({ file, node, members: [], open: false, lines: [], id: 0 });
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
    // Only names of members matter, and each only until its first use.
    const unnamed = new Set<string>();
    for (const file of this.files.values()) {
      for (const unit of file.units) if (unit.node !== undefined && (unit.holder !== undefined || unit.orphan === true)) unnamed.add(bare(unit.node.name));
    }
    for (const file of this.files.values()) {
      if (unnamed.size === 0) break;
      file.text.forEach((line, i) => {
        const declared = file.owner[i + 1]?.node;
        eachWord(line, (word, member) => {
          if (member && unnamed.has(word) && !(declared?.startLine === i + 1 && bare(declared.name) === word)) unnamed.delete(word);
        });
      });
    }
    for (const file of this.files.values()) {
      for (const unit of file.units) {
        if ((unit.holder === undefined && unit.orphan !== true) || unit.node === undefined) continue;
        const name = bare(unit.node.name);
        const above = file.text.slice(Math.max(0, unit.node.startLine - 2), unit.node.startLine).map((l) => l.trim());
        unit.open = unnamed.has(name) || IMPLICIT.test(name) || above.some((l) => /^(?:@|#\[)/.test(l)) || (unit.holder !== undefined && this.hasForeignBase(unit.holder));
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

  /** Every file that loading `file` can load, itself included, as bits. */
  private loads(file: SourceFile): Uint32Array {
    if (file.loads === undefined) {
      const bits = (file.loads = new Uint32Array((this.fileList.length >> 5) + 1));
      const queue = [file];
      bits[file.id >> 5]! |= 1 << (file.id & 31);
      while (queue.length > 0) {
        for (const next of (queue.pop() as SourceFile).dependencies) {
          const bit = 1 << (next.id & 31);
          if ((bits[next.id >> 5]! & bit) !== 0) continue;
          bits[next.id >> 5]! |= bit;
          queue.push(next);
        }
      }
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
    const units = new Set<Unit>();
    const names = new Set<number>();
    const typeOnly = unit.node?.kind === "interface" || unit.node?.kind === "type_alias";
    for (const line of unit.lines) {
      eachWord(file.text[line - 1] ?? "", (word, member, plain, object) => {
        // A type runs nothing, so the members it lists are not calls.
        const name = member && !typeOnly ? this.nameIds.get(word) : undefined;
        if (name !== undefined) names.add(name);
        // After a dot it is a top-level symbol only when a module stands before the dot.
        if (!plain && !(object !== undefined && file.importedNames.has(object))) return;
        for (const target of this.resolve(file, word)) units.add(target);
      });
    }
    for (const e of file.edges) {
      if (!USES.has(e.kind) || e.line === null || (file.owner[e.line] ?? file.module) !== unit) continue;
      for (const target of this.byUri.get(e.targetUri) ?? []) units.add(target);
    }
    units.delete(unit);
    return (unit.uses = { units: Int32Array.from(units, (u) => u.id), names: Int32Array.from(names) });
  }

  /** Top-level symbols that `name` can stand for in `file`. */
  private resolve(file: SourceFile, name: string): Unit[] {
    const own = file.top.get(name);
    if (own !== undefined) return own;
    const original = file.aliases.get(name);
    const found = [name, ...(original === undefined ? [] : [original])].flatMap((n) => [...(this.byName.get(n) ?? []), ...(this.renamed.get(n) ?? [])]);
    if (found.length === 0) return found;
    const visible = this.loads(file);
    return found.filter((u) => (visible[u.file.id >> 5]! & (1 << (u.file.id & 31))) !== 0);
  }

  /** Whether the test can run one of `wanted`. */
  reaches(test: SourceFile, wanted: ReadonlySet<Unit>): boolean {
    const { units, nameOf, byMemberName } = this;
    const goal = new Uint8Array(units.length);
    for (const unit of wanted) goal[unit.id] = 1;
    const live = new Uint8Array(units.length);
    const named = new Uint8Array(byMemberName.length);
    const loaded = this.loads(test);
    const queue: number[] = [];
    let reached = false;
    const add = (unit: Unit): void => {
      if (live[unit.id] === 1) return;
      live[unit.id] = 1;
      if (goal[unit.id] === 1) reached = true;
      queue.push(unit.id);
      if (unit.holder !== undefined) add(unit.holder);
      for (const member of unit.members) if (member.open || named[nameOf[member.id]!] === 1) add(member);
    };
    const isLoaded = (file: SourceFile): boolean => (loaded[file.id >> 5]! & (1 << (file.id & 31))) !== 0;
    // A runner finds test functions on its own, whatever names them.
    test.units.forEach(add);
    for (let word = 0; word < loaded.length; word++) {
      for (let bits = loaded[word]!; bits !== 0; bits &= bits - 1) {
        const file = this.fileList[(word << 5) + 31 - Math.clz32(bits & -bits)] as SourceFile;
        add(file.module);
        file.onLoad.forEach(add);
        for (const orphans of file.orphans.values()) for (const unit of orphans) if (unit.open) add(unit);
      }
    }
    while (queue.length > 0 && !reached) {
      const uses = this.usesOf(units[queue.pop() as number] as Unit);
      for (const id of uses.units) if (live[id] === 0) add(units[id] as Unit);
      for (const name of uses.names) {
        if (named[name] === 1) continue;
        named[name] = 1;
        // Whether the type of an orphan is in play is not known here, so it only waits for its name.
        for (const unit of byMemberName[name] as Unit[]) {
          if (unit.holder === undefined ? isLoaded(unit.file) : live[unit.holder.id] === 1) add(unit);
        }
      }
    }
    return reached;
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
    if (test === undefined || program.reaches(test, wanted)) selected.add(path);
  }
  return selected;
}
