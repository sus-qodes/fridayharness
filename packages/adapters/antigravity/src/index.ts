/**
 * @friday/adapter-antigravity
 * Experimental IDE attach and managed ACP pilot. For IDE attach (plan M8b.3), `friday harness config
 * antigravity` writes Friday's hooks into `.agents/hooks.json`, the friday MCP server into
 * `.agents/mcp_config.json`, the `/friday` command into `.agents/skills/friday/` and Friday's
 * guidance into `AGENTS.md`. The hook launcher can deny or ask for an IDE tool call.
 * The read-only ACP pilot starts one assigned task through `friday harness antigravity-acp`.
 */
export const PACKAGE_NAME = '@friday/adapter-antigravity';

export { AntigravityAcpPilot, type AntigravityAcpPilotOptions } from './acp-pilot.js';
export {
  type AntigravityCliIo,
  type AntigravityConfigFlags,
  antigravityConfigCli,
  antigravityDoctorCli,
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
  agyVersion,
  BOM_SAFE,
  DOCUMENTED_VERSION,
  findAntigravity,
  HOOKS_MIN,
  parseVersion,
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
  TOOL_MATCHER,
  VENDOR,
} from './templates.js';
