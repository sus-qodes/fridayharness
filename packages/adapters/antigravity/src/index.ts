/**
 * @friday/adapter-antigravity
 * Experimental, three ways. IDE attach (plan M8b.3): `friday harness config antigravity` writes
 * Friday's hooks into `.agents/hooks.json`, the friday MCP server into `.agents/mcp_config.json`,
 * the `/friday` command into `.agents/skills/friday/` and Friday's guidance into `AGENTS.md`;
 * `friday harness doctor antigravity` checks them. Spawn mode (2026-12-02): `friday harness run
 * antigravity` starts the installed Antigravity CLI headless for each task Friday gives its agent,
 * in the task's worktree, with Friday's hooks from a plugin Friday writes there. The read-only ACP
 * pilot starts one assigned task through `friday harness antigravity-acp`. The hooks run the one
 * launcher of @friday/adapter-claude.
 */
export const PACKAGE_NAME = '@friday/adapter-antigravity';

export { AntigravityAcpPilot, type AntigravityAcpPilotOptions } from './acp-pilot.js';
export {
  ANTIGRAVITY_OWN_CHOICE,
  AntigravitySpawnAdapter,
  type AntigravitySpawnOptions,
  antigravityHostUsage,
  DEFAULT_TIME_LIMIT_MIN,
  finalFrom,
  HOOK_MARK_ENV,
  MAX_FOLLOWUPS,
  modelToRun,
  SPAWN_LAUNCHER_MIN,
  SPAWN_REFUSED_TOOLS,
  worktreeHooks,
} from './adapter.js';
export {
  type AntigravityCliIo,
  type AntigravityConfigFlags,
  type AntigravityRunFlags,
  antigravityConfigCli,
  antigravityDoctorCli,
  antigravityRunCli,
} from './cli.js';
export {
  type AntigravityConfigOptions,
  applyAntigravityPlan,
  mergeAgentsMd,
  mergeHooks,
  mergeMcpConfig,
  planAntigravity,
  readJsonObject,
} from './config.js';
export {
  type AntigravityFound,
  type AntigravityInstall,
  agyModels,
  agyVersion,
  antigravityEnvironment,
  BOM_SAFE,
  compareVersions,
  DOCUMENTED_VERSION,
  findAntigravity,
  HOOKS_MIN,
  parseModels,
  parseVersion,
  SPAWN_MIN,
} from './detect.js';
export {
  type AntigravityCheck,
  type AntigravityDoctorOptions,
  type AntigravityDoctorReport,
  antigravityDoctor,
  hookGroupProblem,
} from './doctor.js';
export {
  type AntigravityLevel,
  FAILURE_EVIDENCE,
  type FailureEvidence,
  type FailureOutcome,
  levelFromEvidence,
  levelReason,
} from './evidence.js';
export {
  AGENTS_MD_BLOCK,
  type AntigravityHookEvent,
  antigravitySpawnRules,
  fridayHookGroup,
  HARNESS_DIR,
  HARNESS_README,
  HOOK_EVENTS,
  HOOK_GROUP,
  HOOK_PATH,
  HOOK_SHIM,
  HOOK_SHIM_PATH,
  HOOK_TIMEOUTS_S,
  hookCommand,
  LAUNCH_MCP,
  LAUNCH_MCP_PATH,
  launcherBudgetMs,
  MCP_ENTRY,
  SKILL_DIR,
  SKILL_MARKER,
  SKILL_MD,
  SKILL_PATH,
  SPAWN_PLUGIN_DIR,
  SPAWN_PLUGIN_NAME,
  spawnHookCommand,
  spawnHooksJson,
  spawnPluginFiles,
  TOOL_MATCHER,
  VENDOR,
} from './templates.js';
