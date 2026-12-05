/**
 * @friday/sdk
 * Project discovery, configuration, the daemon HTTP/RPC client, SSE parsing and context rendering.
 * Shared by the CLI, the MCP server, the hook launcher and the adapters.
 */
export const PACKAGE_NAME = '@friday/sdk';
export const FRIDAY_VERSION = '0.1.0';

export {
  type AccessReport,
  allowedPrincipals,
  checkFolderAccess,
  checkPrivateAccess,
  currentUserSid,
  protectPrivateDir,
  resetAccessCache,
} from './access.js';
export { DaemonClient, type DaemonClientOptions, DaemonUnreachableError, type RequestOptions } from './client.js';
export {
  ApprovalSettings,
  ASKABLE_COMMAND_CLASSES,
  type CheckConfig,
  type ConfigKeyEffect,
  changedConfigKeys,
  configKeyEffect,
  EDITABLE_SETTINGS,
  type EditableSetting,
  EnvName,
  ExecutionSettings,
  editConfigText,
  FridayConfig,
  LIVE_CONFIG_KEYS,
  liveConfig,
  loadConfig,
  type MasterBrainConfig,
  McpSettings,
  OPERATION_NAME,
  OperationSpec,
  type ProviderConfig,
  parseConfig,
  policyVersion,
  RESTART_CONFIG_KEYS,
  RoutingSettings,
  renderInitialConfig,
  settingPath,
} from './config.js';
export {
  CONFIG_FILE,
  checkoutRoot,
  type DaemonDiscovery,
  ensureInstallReceipt,
  ensurePrivateDir,
  FRIDAY_DIR,
  findProjectRoot,
  type InstallCheck,
  type InstallInfo,
  installCheck,
  type LocalTokenClass,
  loadProject,
  ownCliEntry,
  ownMcpEntry,
  type ProjectRef,
  privateDirFor,
  projectKey,
  readDiscovery,
  readInstallInfo,
  readToken,
  samePath,
  stateDir,
  writePrivateFile,
} from './discovery.js';
export { dpapiAvailable } from './dpapi.js';
export { ensureLintSkip, LINT_SKIP, LINT_SKIP_FILE, LINT_SKIP_FOLDERS } from './lint-skip.js';
export {
  POLICY_DIR,
  PolicyFile,
  type PolicySourceData,
  readPolicySources,
  readPolicyTrust,
  writePolicyTrust,
} from './policy-files.js';
export {
  type CheckToAdd,
  editChecksText,
  packageManagerOf,
  type SuggestedCheck,
  type SuggestedKind,
  setCheckLimitText,
  setCheckRequiredText,
  suggestChecks,
} from './project-checks.js';
export {
  approveProvider,
  choosePlanner,
  choosePlannerModel,
  KEYED_PLANNERS,
  type KeyedPlanner,
  keyedPlanner,
  type PcSetupGrants,
  PLANNER_CHOICES,
  type PlannerChoice,
  type ProviderApproval,
  parseBrainChoice,
  pcBrainChoice,
  pcSetupGrants,
  plannerChoice,
  plannerModelChoice,
  projectBrainChoice,
  providerApproval,
  providerEndpoint,
  revokeProvider,
  type SavedBrainChoice,
  setPcBrainChoice,
  setProjectBrainChoice,
  setProviderEndpoint,
} from './provider-trust.js';
export { firstTaskMessage, holdsContract, renderContextMarkdown } from './render.js';
export {
  credentialsDir,
  hasSecret,
  listSecrets,
  removeSecret,
  resolveSecret,
  type SecretProtection,
  secretProtection,
  storeSecret,
} from './secrets.js';
export { formatSse, type SseMessage, SseParser } from './sse.js';
export {
  formatWorkerFallback,
  parseWorkerFallback,
  setWorkerPreference,
  WorkerFallbackChoice,
  WorkerPreference,
  workerPreference,
} from './worker-preferences.js';
