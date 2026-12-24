/** End of the string, character or comment that starts at `i`, or `i` when none does. */
function skipLiteral(src: string, i: number): number {
  const c = src.charCodeAt(i);
  if (c === 47 /* / */) {
    if (src.charCodeAt(i + 1) === 47) {
      const end = src.indexOf("\n", i);
      return end < 0 ? src.length : end;
    }
    if (src.charCodeAt(i + 1) !== 42) return i;
    let depth = 1;
    let j = i + 2;
    for (; j < src.length && depth > 0; j++) {
      if (src.startsWith("/*", j)) depth++, j++;
      else if (src.startsWith("*/", j)) depth--, j++;
    }
    return j;
  }
  if (c === 39 /* ' */) {
    if (src.charCodeAt(i + 1) === 92) {
      const end = src.indexOf("'", i + 3);
      return end < 0 ? src.length : end + 1;
    }
    // `'a` alone is a lifetime.
    const width = src.codePointAt(i + 1)! > 0xffff ? 2 : 1;
    return src.charCodeAt(i + 1 + width) === 39 ? i + 2 + width : i;
  }
  if (c === 114 /* r */ && !/\w/.test(src[i - 1] === "b" || src[i - 1] === "c" ? (src[i - 2] ?? "") : (src[i - 1] ?? ""))) {
    let j = i + 1;
    while (src.charCodeAt(j) === 35) j++;
    if (src.charCodeAt(j) !== 34) return i;
    const close = `"${"#".repeat(j - i - 1)}`;
    const end = src.indexOf(close, j + 1);
    return end < 0 ? src.length : end + close.length;
  }
  if (c !== 34) return i;
  let j = i + 1;
  while (j < src.length && src.charCodeAt(j) !== 34) j += src.charCodeAt(j) === 92 ? 2 : 1;
  return j + 1;
}

/**
 * The file with function bodies left empty. Other files only need its declarations, and bodies are
 * most of what a parser would read.
 */
export function declarationsOnly(src: string): string {
  const parts: string[] = [];
  let copied = 0;
  let nested = 0;
  let inSignature = false;
  for (let i = 0; i < src.length; ) {
    const past = skipLiteral(src, i);
    if (past > i) {
      i = past;
      continue;
    }
    const c = src.charCodeAt(i);
    if (!inSignature) {
      if (c === 102 && src.startsWith("fn", i) && !/\w/.test(src[i - 1] ?? "") && /\s/.test(src[i + 2] ?? "") && /^\s+(?:r#)?[A-Za-z_]/.test(src.slice(i + 2, i + 40))) {
        inSignature = true;
        nested = 0;
        i += 2;
      } else i++;
      continue;
    }
    if (c === 40 || c === 91) nested++;
    else if (c === 41 || c === 93) nested--;
    else if (c === 59 && nested === 0) inSignature = false;
    else if (c === 123 && nested === 0) {
      let open = 1;
      let j = i + 1;
      while (j < src.length && open > 0) {
        const next = skipLiteral(src, j);
        if (next > j) {
          j = next;
          continue;
        }
        const d = src.charCodeAt(j++);
        if (d === 123) open++;
        else if (d === 125) open--;
      }
      // Line numbers of what follows must hold.
      parts.push(src.slice(copied, i + 1), "\n".repeat(src.slice(i, j).split("\n").length - 1));
      copied = j - 1;
      i = j;
      inSignature = false;
      continue;
    }
    i++;
  }
  parts.push(src.slice(copied));
  return parts.join("");
}
