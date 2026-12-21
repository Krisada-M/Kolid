export interface ShellRedirection {
  readonly operator: string;
  readonly target: string;
  readonly isWrite: boolean;
}

export interface ShellEnvAssignment {
  readonly key: string;
  readonly value: string;
}

export interface ShellSegment {
  readonly argv: readonly string[];
  readonly envAssignments: readonly ShellEnvAssignment[];
  readonly redirections: readonly ShellRedirection[];
  /** Control operator that links this segment to the previous one (`&&`, `;`, `|`, newline, ...). */
  readonly operator: string | undefined;
  /** Ids of the enclosing subshells, outermost first. */
  readonly subshell: readonly number[];
}

type RawToken =
  | { readonly kind: "word"; readonly value: string }
  | { readonly kind: "operator"; readonly value: string }
  | { readonly kind: "redirect"; readonly value: string };

const CONTROL_OPERATORS = new Set([";", "&&", "||", "|", "|&", "&", "\n", "(", ")"]);
const WRITE_REDIRECTS = new Set([">", ">>", ">|", "<>", "&>", "&>>", "1>", "1>>", "2>", "2>>"]);
const ALL_REDIRECTS = new Set([...WRITE_REDIRECTS, "<", "<<", "<<-", "<<<", ">&", "<&"]);

function tokenizeRaw(command: string): RawToken[] {
  const tokens: RawToken[] = [];
  let i = 0;
  const len = command.length;
  /** Heredocs opened on the current line; their bodies start after its newline. */
  const heredocs: Array<{ delimiter: string; stripTabs: boolean }> = [];

  while (i < len) {
    const ch = command[i]!;

    // Skip spaces and tabs
    if (ch === " " || ch === "\t" || ch === "\r") {
      i++;
      continue;
    }

    // Comment to end of line
    if (ch === "#") {
      while (i < len && command[i] !== "\n") {
        i++;
      }
      continue;
    }

    // Newline separates commands
    if (ch === "\n") {
      tokens.push({ kind: "operator", value: "\n" });
      i++;
      // A body is tokenized on its own, as a subshell: a shell may run it, but its quotes and
      // `cd`s never reach the commands after the delimiter.
      for (const { delimiter, stripTabs } of heredocs.splice(0)) {
        const body: string[] = [];
        while (i < len) {
          const newline = command.indexOf("\n", i);
          const end = newline < 0 ? len : newline;
          const line = command.slice(i, end);
          i = end + 1;
          if ((stripTabs ? line.replace(/^\t+/, "") : line) === delimiter) break;
          body.push(line);
        }
        tokens.push({ kind: "operator", value: "(" }, ...tokenizeRaw(body.join("\n")));
        tokens.push({ kind: "operator", value: ")" }, { kind: "operator", value: "\n" });
      }
      continue;
    }

    // Subshell parens
    if (ch === "(" || ch === ")") {
      tokens.push({ kind: "operator", value: ch });
      i++;
      continue;
    }

    // Control operators: &&, ||, |&, ;, |, &
    if (ch === ";" || ch === "|" || ch === "&") {
      const two = command.slice(i, i + 2);
      if (two === "&&" || two === "||" || two === "|&") {
        tokens.push({ kind: "operator", value: two });
        i += 2;
        continue;
      }
      if (two === "&>" || two === ">&") {
        const three = command.slice(i, i + 3);
        if (three === "&>>") {
          tokens.push({ kind: "redirect", value: three });
          i += 3;
          continue;
        }
        tokens.push({ kind: "redirect", value: two });
        i += 2;
        continue;
      }
      tokens.push({ kind: "operator", value: ch });
      i++;
      continue;
    }

    // Numeric fd prefix before redirection (e.g. 1>, 2>>, 2>&1)
    if ((ch === "1" || ch === "2") && (command[i + 1] === ">" || command[i + 1] === "<")) {
      const fd = ch;
      i++;
      const three = command.slice(i, i + 3);
      const two = command.slice(i, i + 2);
      const one = command[i]!;
      if (ALL_REDIRECTS.has(three)) {
        tokens.push({ kind: "redirect", value: fd + three });
        i += 3;
      } else if (ALL_REDIRECTS.has(two)) {
        tokens.push({ kind: "redirect", value: fd + two });
        i += 2;
      } else {
        tokens.push({ kind: "redirect", value: fd + one });
        i += 1;
      }
      continue;
    }

    // Redirection operators
    if (ch === ">" || ch === "<") {
      const three = command.slice(i, i + 3);
      const two = command.slice(i, i + 2);
      if (ALL_REDIRECTS.has(three)) {
        tokens.push({ kind: "redirect", value: three });
        i += 3;
      } else if (ALL_REDIRECTS.has(two)) {
        tokens.push({ kind: "redirect", value: two });
        i += 2;
      } else {
        tokens.push({ kind: "redirect", value: ch });
        i += 1;
      }
      continue;
    }

    // Word token (handles single quotes, double quotes, backslash escapes)
    let word = "";
    while (i < len) {
      const c = command[i]!;
      if (
        c === " " ||
        c === "\t" ||
        c === "\r" ||
        c === "\n" ||
        c === ";" ||
        c === "|" ||
        c === "&" ||
        c === ">" ||
        c === "<" ||
        c === "(" ||
        c === ")"
      ) {
        break;
      }

      if (c === "'") {
        i++;
        while (i < len && command[i] !== "'") {
          word += command[i]!;
          i++;
        }
        if (i < len && command[i] === "'") {
          i++;
        }
        continue;
      }

      if (c === '"') {
        i++;
        while (i < len && command[i] !== '"') {
          if (command[i] === "\\" && i + 1 < len) {
            const next = command[i + 1]!;
            if (next === '"' || next === "\\" || next === "$" || next === "`") {
              word += next;
              i += 2;
              continue;
            }
            if (next === "\n") {
              i += 2;
              continue;
            }
          }
          word += command[i]!;
          i++;
        }
        if (i < len && command[i] === '"') {
          i++;
        }
        continue;
      }

      if (c === "\\" && i + 1 < len) {
        const next = command[i + 1]!;
        if (next === "\n") {
          i += 2;
          continue;
        }
        word += next;
        i += 2;
        continue;
      }

      word += c;
      i++;
    }

    const previous = tokens.at(-1);
    if (previous?.kind === "redirect" && (previous.value === "<<" || previous.value === "<<-")) {
      // `<<-EOF` lexes as `<<-` or as `<<` followed by `-EOF`.
      const dashed = previous.value === "<<" && word.startsWith("-");
      heredocs.push({ delimiter: dashed ? word.slice(1) : word, stripTabs: dashed || previous.value === "<<-" });
    }
    tokens.push({ kind: "word", value: word });
  }

  return tokens;
}

function isEnvAssignment(word: string): ShellEnvAssignment | null {
  const eqIndex = word.indexOf("=");
  if (eqIndex <= 0) return null;
  const key = word.slice(0, eqIndex);
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) return null;
  return { key, value: word.slice(eqIndex + 1) };
}

function isWriteRedirect(operator: string): boolean {
  if (WRITE_REDIRECTS.has(operator)) return true;
  if (operator === ">&" || operator === "1>&" || operator === "2>&") return false;
  return false;
}

export function tokenizeShellCommand(command: string): ShellSegment[] {
  const raw = tokenizeRaw(command);
  const segments: ShellSegment[] = [];

  let argv: string[] = [];
  let envAssignments: ShellEnvAssignment[] = [];
  let redirections: ShellRedirection[] = [];
  let operator: string | undefined;
  const subshell: number[] = [];
  let subshellCount = 0;

  const flush = () => {
    if (argv.length > 0 || envAssignments.length > 0 || redirections.length > 0) {
      segments.push({ argv, envAssignments, redirections, operator, subshell: [...subshell] });
      argv = [];
      envAssignments = [];
      redirections = [];
      operator = undefined;
    }
  };

  for (let i = 0; i < raw.length; i++) {
    const token = raw[i]!;

    if (token.kind === "operator" && CONTROL_OPERATORS.has(token.value)) {
      flush();
      if (token.value === "(") subshell.push(subshellCount++);
      else if (token.value === ")") subshell.pop();
      // A newline right after `&&`, `||` or `|` only continues the line.
      else if (token.value !== "\n" || operator === undefined) operator = token.value;
      continue;
    }

    if (token.kind === "redirect") {
      const next = raw[i + 1];
      if (next && next.kind === "word") {
        // Ignore fd duplication targets like 2>&1 (already non-write) or explicit "&1"
        const isFdDup = next.value.startsWith("&") && /^&\d+$/.test(next.value);
        redirections.push({
          operator: token.value,
          target: next.value,
          isWrite: !isFdDup && isWriteRedirect(token.value),
        });
        i++;
      }
      continue;
    }

    if (argv.length === 0) {
      const assignment = isEnvAssignment(token.value);
      if (assignment) {
        envAssignments.push(assignment);
        continue;
      }
    }

    argv.push(token.value);
  }

  flush();
  return segments;
}
