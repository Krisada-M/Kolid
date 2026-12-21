export {
  assertNotSymlink,
  buildDefaultKolidConfig,
  buildDefaultStyleConfig,
  ConfigSafetyError,
  hasMergeConflictMarkers,
  KOLID_PRE_TOOL_COMMAND,
  KOLID_PRE_TOOL_MATCHER,
  mergeClaudeSettings,
  readKolidConfig,
  readSafeJsonObject,
  validateKolidConfig,
  writeFileAtomic,
  type KolidConfig,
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
export {
  evaluatePostToolHook,
  type PostToolHookDecision,
  type PostToolImpactItem,
} from "./post-tool-hook.js";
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
