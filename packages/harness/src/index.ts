export {
  assertNotSymlink,
  buildDefaultKolidConfig,
  buildDefaultStyleConfig,
  ConfigSafetyError,
  hasMergeConflictMarkers,
  FILE_NAMINGS,
  KOLID_PRE_TOOL_COMMAND,
  SCOPE_FILE,
  SETTINGS_APPROVAL_FILE,
  KOLID_PRE_TOOL_MATCHER,
  KOLID_STOP_COMMAND,
  mergeClaudeSettings,
  readKolidConfig,
  readSafeJsonObject,
  validateKolidConfig,
  writeFileAtomic,
  type FileNaming,
  type ForbiddenImport,
  type KolidConfig,
  type KolidProofConfig,
  type KolidPluginConfig,
  type KolidSarifTool,
  type KolidStyleConfig,
} from "./config-safety.js";
export {
  DEFAULT_PROTECTED_PATHS,
  evaluatePreToolUse,
  extractMutatedTargetsFromCommand,
  matchesProtectedPath,
  type EvaluatePreToolOptions,
  type MutationTarget,
} from "./policy.js";
export {
  tokenizeShellCommand,
  type ShellEnvAssignment,
  type ShellRedirection,
  type ShellSegment,
} from "./shell-tokenizer.js";
export {
  evaluateStopHook,
  fileRetryState,
  type EvaluateStopHookOptions,
  type StopGateCheckResult,
  type StopRetryState,
  type StopHookDecision,
  type StopHookInput,
} from "./stop-hook.js";
export { runWorktreeRemoveHook } from "./worktree-remove-hook.js";
export {
  evaluateUserPromptHook,
  tokenizePromptSegments,
  type PromptVocabMatch,
  type UserPromptHookDecision,
  type UserPromptHookOptions,
} from "./user-prompt-hook.js";
export {
  findRelevantLearnings,
  parseLearningMarkdown,
  type SyntheticScar,
} from "./learnings.js";
export { installSarifGitMergeDriver } from "./git-merge-setup.js";
