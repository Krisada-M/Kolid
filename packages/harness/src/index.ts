export {
  assertNotSymlink,
  buildDefaultKolidConfig,
  ConfigSafetyError,
  hasMergeConflictMarkers,
  KOLID_PRE_TOOL_COMMAND,
  KOLID_PRE_TOOL_MATCHER,
  mergeClaudeSettings,
  readSafeJsonObject,
  validateKolidConfig,
  writeFileAtomic,
  type KolidConfig,
  type KolidSarifTool,
} from "./config-safety.js";
export {
  DEFAULT_PROTECTED_PATHS,
  evaluatePreToolUse,
  extractMutatedTargetsFromCommand,
  matchesProtectedPath,
  type EvaluatePreToolOptions,
} from "./policy.js";
export {
  tokenizeShellCommand,
  type ShellEnvAssignment,
  type ShellRedirection,
  type ShellSegment,
} from "./shell-tokenizer.js";
