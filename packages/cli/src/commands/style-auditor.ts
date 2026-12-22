import { execFileSync } from "node:child_process";
import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { join, posix } from "node:path";
import type { FileNaming, KolidStyleConfig } from "@kolid/harness";
import { globToRegExp } from "@kolid/harness/policy";
import type { SarifLog, SarifResult } from "@kolid/sarif";

export const STYLE_TOOL_NAME = "kolid-style";

const SKIPPED_DIRS: Record<string, true> = {
  ".git": true, node_modules: true, dist: true, target: true, ".kolid": true, ".next": true, coverage: true,
};
const SOURCE_FILE = /\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs)$/;
const BARE_BUILTINS: Record<string, true> = {
  fs: true, "fs/promises": true, path: true, "path/posix": true, os: true, crypto: true,
  child_process: true, url: true, util: true, http: true, https: true, stream: true,
  readline: true, sqlite: true, events: true, assert: true, "assert/strict": true,
  test: true, buffer: true, timers: true, "timers/promises": true,
};

const MAX_GIT_LIST_BYTES = 256 * 1024 * 1024;

function gitListFiles(repoRoot: string): string[] | undefined {
  try {
    const output = execFileSync("git", ["ls-files", "-co", "--exclude-standard", "-z"], {
      cwd: repoRoot,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      maxBuffer: MAX_GIT_LIST_BYTES,
    });
    return [...new Set(output.split("\0"))].filter((file) => file.length > 0);
  } catch {
    return undefined;
  }
}

/** Tracked and untracked files that `.gitignore` keeps; walks the directory only outside a git repository. */
export function listProjectFiles(repoRoot: string): string[] {
  const listed = gitListFiles(repoRoot);
  if (listed !== undefined) {
    return listed
      .filter((file) => !file.split("/").slice(0, -1).some((dir) => SKIPPED_DIRS[dir] === true))
      // Tracked files may be deleted or replaced by symlinks in the worktree.
      .filter((file) => lstatSync(join(repoRoot, file), { throwIfNoEntry: false })?.isFile() === true)
      .sort();
  }
  const files: string[] = [];
  function visit(directory: string, prefix: string): void {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      if (entry.isSymbolicLink()) continue;
      const relative = prefix + entry.name;
      if (entry.isDirectory()) {
        if (SKIPPED_DIRS[entry.name] !== true) visit(join(directory, entry.name), relative + "/");
      } else if (entry.isFile()) {
        files.push(relative);
      }
    }
  }
  visit(repoRoot, "");
  return files.sort();
}

const JSX_OPEN = /<(?:[a-zA-Z][\w.:-]*(?=[\s/>])|(?=>))/y;
const TSX_TYPE_PARAMETER = /\s+(?:extends\s+|=)/y;

function startsJsx(source: string, offset: number): boolean {
  JSX_OPEN.lastIndex = offset;
  if (!JSX_OPEN.test(source)) return false;
  TSX_TYPE_PARAMETER.lastIndex = JSX_OPEN.lastIndex;
  if (TSX_TYPE_PARAMETER.test(source)) return false;
  let previous = offset - 1;
  while (previous >= 0 && /\s/.test(source[previous] ?? "")) previous--;
  return previous < 0 || "=([{,:;?!&|>".includes(source[previous] ?? "") ||
    /(?:^|\W)(?:return|yield)$/.test(source.slice(Math.max(0, previous - 6), previous + 1));
}

function masks(source: string, jsx = false): { withoutComments: string; code: string } {
  const withoutComments = source.split("");
  const code = source.split("");
  let state: "code" | "line" | "block" | "single" | "double" | "template" | "regex" = "code";
  let jsxMode: "code" | "tag" | "text" = "code";
  let jsxDepth = 0;
  let closingTag = false;
  let regexClass = false;
  let canStartRegex = true;
  let lastWord = "";
  const parens: boolean[] = [];
  const expressions: { resume: "template" | "text" | "tag"; depth: number; braces: number }[] = [];
  const maskCode = (i: number): void => {
    if (source[i] !== "\n" && source[i] !== "\r") code[i] = " ";
  };
  for (let i = 0; i < source.length; i++) {
    const char = source[i];
    const next = source[i + 1];
    if (state === "line") {
      if (char === "\n") state = "code";
      else if (char !== "\r") withoutComments[i] = code[i] = " ";
      continue;
    }
    if (state === "block") {
      if (char === "*" && next === "/") {
        withoutComments[i] = code[i] = " ";
        withoutComments[++i] = code[i] = " ";
        state = "code";
      } else if (char !== "\n" && char !== "\r") {
        withoutComments[i] = code[i] = " ";
      }
      continue;
    }
    if (state === "regex") {
      maskCode(i);
      if (char === "\\") {
        if (next !== undefined) maskCode(++i);
      } else if (char === "[") regexClass = true;
      else if (char === "]") regexClass = false;
      else if (char === "/" && !regexClass) {
        state = "code";
        canStartRegex = false;
        lastWord = "";
        while (/[a-z]/i.test(source[i + 1] ?? "")) maskCode(++i);
      } else if (char === "\n") state = "code";
      continue;
    }
    if (state === "single" || state === "double" || state === "template") {
      if (state === "template" && char === "$" && next === "{") {
        maskCode(i);
        maskCode(++i);
        expressions.push({ resume: "template", depth: jsxDepth, braces: 1 });
        state = "code";
        canStartRegex = true;
        lastWord = "";
        continue;
      }
      maskCode(i);
      if (char === "\\") {
        if (next !== undefined) maskCode(++i);
      } else if (
        (state === "single" && char === "'") ||
        (state === "double" && char === '"') ||
        (state === "template" && char === "`")
      ) {
        state = "code";
        canStartRegex = false;
      }
      continue;
    }

    if (jsx) {
      const expression = expressions.at(-1);
      if (jsxMode === "text") {
        if (char === "{") {
          expressions.push({ resume: "text", depth: jsxDepth, braces: 0 });
          jsxMode = "code";
          canStartRegex = true;
          lastWord = "";
        } else {
          if (char === "<") {
            jsxMode = "tag";
            closingTag = next === "/";
          }
          maskCode(i);
          continue;
        }
      } else if (jsxMode === "code" && char === "<" && startsJsx(source, i)) {
        jsxMode = "tag";
        closingTag = false;
      }
      if (jsxMode === "tag") {
        if (char === "{") {
          expressions.push({ resume: "tag", depth: jsxDepth, braces: 0 });
          jsxMode = "code";
          canStartRegex = true;
          lastWord = "";
        } else {
          if (char === "'" || char === '"') state = char === "'" ? "single" : "double";
          if (char === ">") {
            if (closingTag) jsxDepth--;
            else if (source[i - 1] !== "/") jsxDepth++;
            jsxMode = jsxDepth > (expression?.depth ?? 0) ? "text" : "code";
            if (jsxMode === "code") {
              canStartRegex = false;
              lastWord = "";
            }
          }
          maskCode(i);
          continue;
        }
      }
    }

    const expression = expressions.at(-1);
    if (expression !== undefined) {
      if (char === "{") expression.braces++;
      else if (char === "}" && --expression.braces === 0) {
        expressions.pop();
        if (expression.resume === "template") state = "template";
        else jsxMode = expression.resume;
        canStartRegex = false;
        lastWord = "";
        maskCode(i);
        continue;
      }
    }
    if (char === "/" && (next === "/" || next === "*")) {
      state = next === "/" ? "line" : "block";
      withoutComments[i] = code[i] = " ";
      withoutComments[++i] = code[i] = " ";
    } else if (char === "/" && canStartRegex) {
      state = "regex";
      regexClass = false;
      maskCode(i);
    } else if (char === "'" || char === '"' || char === "`") {
      state = char === "'" ? "single" : char === '"' ? "double" : "template";
      canStartRegex = false;
      lastWord = "";
      maskCode(i);
    } else if (/[a-zA-Z_$]/.test(char ?? "")) {
      const start = i;
      while (/[\w$]/.test(source[i + 1] ?? "")) i++;
      lastWord = source.slice(start, i + 1);
      canStartRegex = /^(?:return|throw|case|delete|void|typeof|instanceof|in|of|await|yield|new|else|do)$/.test(lastWord);
    } else if (/\d/.test(char ?? "")) {
      while (/[\w.]/.test(source[i + 1] ?? "")) i++;
      lastWord = "";
      canStartRegex = false;
    } else if (!/\s/.test(char ?? "")) {
      if (char === "(") {
        parens.push(/^(?:if|while|for|with|switch|catch)$/.test(lastWord));
        canStartRegex = true;
      } else if (char === ")") {
        canStartRegex = parens.pop() ?? false;
      } else if (char === "]" || char === "}" || char === ".") {
        canStartRegex = false;
      } else if ((char === "+" || char === "-") && next === char) {
        i++;
      } else {
        canStartRegex = true;
      }
      lastWord = "";
    }
  }
  return { withoutComments: withoutComments.join(""), code: code.join("") };
}

export function stripCommentsPreserveLines(source: string): string {
  return masks(source).withoutComments;
}

export function stripCommentsAndStringsPreserveLines(source: string): string {
  return masks(source).code;
}

export function isAuditedSource(file: string): boolean {
  return SOURCE_FILE.test(file) && !file.endsWith(".d.ts");
}

export function matchesFileNaming(file: string, convention: FileNaming): boolean {
  const base = posix.basename(file).replace(SOURCE_FILE, "").replace(/(?:\.[a-z][a-z0-9-]*)+$/, "");
  if (base === "index" || /\.config(?:\.|$)/.test(base) || /^(?:page|layout|route)$/.test(base)) return true;
  if (convention === "kebab-case") return /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(base);
  if (convention === "snake_case") return /^[a-z][a-z0-9]*(?:_[a-z0-9]+)*$/.test(base);
  if (convention === "PascalCase") return /^[A-Z][a-zA-Z0-9]*$/.test(base);
  return /^[a-z][a-zA-Z0-9]*$/.test(base);
}

export function isTestFile(file: string): boolean {
  return /(^|\/)(?:tests?|__tests__|e2e|integration)\//.test(file) || /[.-](?:test|spec|test-d)\.[^/]+$/.test(file);
}

function isTestOrScript(file: string): boolean {
  return /(^|\/)(?:tests?|__tests__|evals|scripts)\//.test(file) || /\.(?:test|spec)\.[^/]+$/.test(file);
}

function importSpecifiers(withoutComments: string, code: string): Array<{ offset: number; specifier: string }> {
  const imports: Array<{ offset: number; specifier: string }> = [];
  const declaration = /\b(?:import|export)\s+(?:type\s+)?(?:[\w$]+\s*(?:,\s*(?:\*\s*as\s+[\w$]+|\{[^{};]*\}))?|\*\s*(?:as\s+[\w$]+)?|\{[^{};]*\})\s+from\b/g;
  const sideEffect = /\bimport\b/g;
  function add(offset: number, afterKeyword: number): void {
    if (code[offset - 1] === ".") return;
    let quoteAt = afterKeyword;
    while (/\s/.test(withoutComments[quoteAt] ?? "")) quoteAt++;
    const quote = withoutComments[quoteAt];
    if (quote !== "'" && quote !== '"') return;
    const end = withoutComments.indexOf(quote, quoteAt + 1);
    if (end < 0 || withoutComments.slice(quoteAt + 1, end).includes("\n")) return;
    const specifier = withoutComments.slice(quoteAt + 1, end);
    if (BARE_BUILTINS[specifier] === true) imports.push({ offset, specifier });
  }
  for (const match of code.matchAll(declaration)) {
    add(match.index, match.index + match[0].length);
  }
  for (const match of code.matchAll(sideEffect)) {
    add(match.index, match.index + match[0].length);
  }
  return imports;
}

/** Function length, nesting and parameter limits. Loads the TypeScript grammar, so callers skip it when unset. */
export async function auditFunctionShape(
  repoRoot: string,
  relativeFiles: readonly string[],
  limits: NonNullable<KolidStyleConfig["constraints"]>,
): Promise<SarifResult[]> {
  const { maxFunctionLines, maxNesting, maxParams } = limits;
  if (maxFunctionLines === undefined && maxNesting === undefined && maxParams === undefined) return [];
  const { measureFunctions } = await import("@kolid/pack-ts");
  const results: SarifResult[] = [];
  for (const file of relativeFiles.map((f) => f.replaceAll("\\", "/")).filter((f) => isAuditedSource(f) && !isTestFile(f)).sort()) {
    for (const fn of await measureFunctions(file, readFileSync(join(repoRoot, file), "utf8"))) {
      const add = (ruleId: string, what: string, value: number, max: number | undefined): void => {
        if (max === undefined || value <= max) return;
        results.push({
          ruleId,
          level: "error",
          message: { text: `${fn.name} has ${value} ${what} (maximum ${max})` },
          // The name identifies the finding, so editing inside a long function does not make it new.
          locations: [{ physicalLocation: { artifactLocation: { uri: file }, region: { startLine: fn.line, snippet: { text: fn.name } } } }],
        });
      };
      add("kolid/style-max-function-lines", "lines", fn.lines, maxFunctionLines);
      add("kolid/style-max-nesting", "levels of nesting", fn.nesting, maxNesting);
      add("kolid/style-max-params", "parameters", fn.params, maxParams);
    }
  }
  return results;
}

export function auditProjectStyle(
  repoRoot: string,
  relativeFiles: readonly string[],
  style: KolidStyleConfig,
): SarifLog {
  const results: SarifResult[] = [];
  const defaultExportGlobs = (style.exports?.allowDefaultExportGlobs ?? []).map(globToRegExp);
  const namingOverrides = (style.naming?.overrides ?? []).map((o) => ({ glob: globToRegExp(o.glob), files: o.files }));
  for (const relativeFile of [...relativeFiles].sort()) {
    const file = relativeFile.replaceAll("\\", "/");
    if (!isAuditedSource(file)) continue;
    const source = readFileSync(join(repoRoot, relativeFile), "utf8");
    const lines = [0];
    for (let i = 0; i < source.length; i++) if (source[i] === "\n") lines.push(i + 1);
    const findings: Array<{ offset: number; result: SarifResult }> = [];
    function add(ruleId: string, level: "error" | "warning", offset: number, message: string, snippet?: string): void {
      let lo = 0;
      let hi = lines.length;
      while (lo + 1 < hi) {
        const mid = (lo + hi) >>> 1;
        if ((lines[mid] ?? 0) <= offset) lo = mid;
        else hi = mid;
      }
      const lineEnd = source.indexOf("\n", lines[lo]);
      findings.push({
        offset,
        result: {
          ruleId,
          level,
          message: { text: message },
          locations: [{ physicalLocation: {
            artifactLocation: { uri: file },
            region: {
              startLine: lo + 1,
              snippet: { text: snippet ?? source.slice(lines[lo], lineEnd < 0 ? undefined : lineEnd).replace(/\r$/, "") },
            },
          } }],
        },
      });
    }

    let naming = style.naming?.files;
    for (const override of namingOverrides) if (override.glob.test(file)) naming = override.files;
    if (naming !== undefined && naming !== "any" && !matchesFileNaming(file, naming)) {
      add("kolid/style-file-naming", "error", 0, `File name must use ${naming}`, posix.basename(file));
    }
    const maxFileLines = style.constraints?.maxFileLines;
    const fileLines = source.length === 0 ? 0 : lines.length - (source.endsWith("\n") ? 1 : 0);
    if (maxFileLines !== undefined && fileLines > maxFileLines) {
      add("kolid/style-max-file-lines", "warning", 0, `File has ${fileLines} lines (maximum ${maxFileLines})`, posix.basename(file));
    }

    if (style.constraints?.forbidAny || style.exports?.forbidDefaultExport ||
        style.constraints?.preferNodeProtocol || style.constraints?.noConsoleLog) {
      const { withoutComments, code } = masks(source, /\.[jt]sx$/.test(file));
      if (style.constraints?.forbidAny && !(style.constraints.allowAnyInTests === true && isTestFile(file))) {
        for (const match of code.matchAll(/(?::\s*any\b|\bas\s+any\b)/g)) {
          add("kolid/style-forbid-any", "error", match.index, "Avoid the any type");
        }
      }
      if (style.exports?.forbidDefaultExport && !defaultExportGlobs.some((glob) => glob.test(file))) {
        for (const match of code.matchAll(/^\s*export\s+default\b/gm)) {
          add("kolid/style-forbid-default-export", "error", match.index + match[0].indexOf("export"), "Avoid default exports");
        }
      }
      if (style.constraints?.preferNodeProtocol) {
        for (const imported of importSpecifiers(withoutComments, code)) {
          add("kolid/style-node-protocol", "error", imported.offset, `Use node:${imported.specifier} for built-in imports`);
        }
      }
      if (style.constraints?.noConsoleLog && !isTestOrScript(file)) {
        for (const match of code.matchAll(/\bconsole\.log\s*\(/g)) {
          add("kolid/style-no-console-log", "error", match.index, "Avoid console.log");
        }
      }
    }
    findings.sort((a, b) => a.offset - b.offset || (a.result.ruleId ?? "").localeCompare(b.result.ruleId ?? ""));
    results.push(...findings.map((finding) => finding.result));
  }
  return { version: "2.1.0", runs: [{ tool: { driver: { name: STYLE_TOOL_NAME } }, results }] };
}

export async function auditStyle(repoRoot: string, files: readonly string[], style: KolidStyleConfig): Promise<SarifLog> {
  const log = auditProjectStyle(repoRoot, files, style);
  const shape = await auditFunctionShape(repoRoot, files, style.constraints ?? {});
  log.runs[0]?.results?.push(...shape);
  return log;
}
