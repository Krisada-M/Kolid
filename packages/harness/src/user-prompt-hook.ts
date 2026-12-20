export interface PromptVocabMatch {
  segment: string;
  symbolUri: string;
  filePath: string;
  kind: string;
}

export interface UserPromptHookOptions {
  /** Minimum matched tokens required to inject pointers (Strength Gate) */
  minMatchStrength?: number | undefined;
  /** Maximum pointers emitted per prompt */
  maxPointers?: number | undefined;
  /** Previously emitted symbol URIs in this session (Novelty Gate) */
  seenSymbolUris?: Set<string> | undefined;
}

export interface UserPromptHookDecision {
  exitCode: 0;
  injectedPointers: PromptVocabMatch[];
  stdout: string;
}

const STOP_WORDS = new Set([
  "the", "and", "for", "with", "that", "this", "from", "have", "what", "when",
  "where", "how", "fix", "add", "update", "make", "code", "file", "test", "please",
]);

export function tokenizePromptSegments(prompt: string): string[] {
  const raw = prompt
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((w) => w.length >= 3 && !STOP_WORDS.has(w));
  return [...new Set(raw)];
}

/**
 * Fail-Open UserPromptSubmit Hook implementing:
 * - Strength Gate (ignore weak/noisy prompts)
 * - Novelty Gate (never repeat pointers already emitted in this session)
 * - Pointers-Only Policy (never inject raw source payloads into prompt)
 */
export function evaluateUserPromptHook(
  promptText: string,
  lookupSegments: (segments: readonly string[]) => PromptVocabMatch[],
  options: UserPromptHookOptions = {},
): UserPromptHookDecision {
  const minStrength = options.minMatchStrength ?? 1;
  const maxPointers = options.maxPointers ?? 6;
  const seen = options.seenSymbolUris ?? new Set<string>();

  // Ignore background/system notifications to prevent hook noise
  if (/^\s*<(system-reminder|notification|hook-output)/i.test(promptText)) {
    return { exitCode: 0, injectedPointers: [], stdout: "" };
  }

  const segments = tokenizePromptSegments(promptText);
  if (segments.length === 0) {
    return { exitCode: 0, injectedPointers: [], stdout: "" };
  }

  const candidates = lookupSegments(segments);
  const novel: PromptVocabMatch[] = [];
  for (const c of candidates) {
    if (seen.has(c.symbolUri)) continue;
    novel.push(c);
    seen.add(c.symbolUri);
    if (novel.length >= maxPointers) break;
  }

  if (novel.length < minStrength) {
    return { exitCode: 0, injectedPointers: [], stdout: "" };
  }

  const lines = [
    "[kolid context pointers] Relevant symbols (use kolid_explore / kolid_impact for details):",
    ...novel.map((m) => `  - [${m.kind}] ${m.symbolUri} (${m.filePath})`),
  ];

  return {
    exitCode: 0,
    injectedPointers: novel,
    stdout: lines.join("\n") + "\n",
  };
}
