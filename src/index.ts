/**
 * What the service needs from this package.
 *
 * The daemon and CLI are the product; this entrypoint exists so the service can share the path rules
 * and wire types rather than restate them. A rule restated is a rule that drifts, and these two are
 * exactly the pair that must not: one validates what the other writes to disk.
 */

export { invalidPathReason, isValidPath } from "./internal/path";
export {
  DAEMON_VERSION_HEADER, DISCORD_BOT_PERMISSIONS, FIGMA_CALLBACK_PATH, FIGMA_SIGN_IN_PATH, FIGMA_TOKEN_PATH, MACHINE_ID_RULE, MACHINE_KEY_HEADER,
  MACHINE_MISMATCH_STATUS, MACHINE_NEEDS_ID_ERROR, SESSION_ENDED_ERROR, UPGRADE_REQUIRED_ERROR, UPGRADE_REQUIRED_STATUS,
  discordInviteLink, figmaSignInState, formatWorkflowId, isDiscordBotToken, isMachineId, isMachineKey, isRetiredMachineKey, isSlackTokens, isSkillName,
  isWorkflowSlug, jiveSignedMessage, machineKeyOfFigmaSignInState, machineSessionMessage,
  parseWorkflowId, signInClaimMessage, skillOf, slugOf,
} from "./internal/wire";
export type {
  AccountIdentity, AccountKey, AccountLimits, AccountUsage, AccountView, MachineAccountReading, MachineAccountView, AddSkillResponse, DaemonMessage, DiscordBot, DiscordBotTokenNotDelivered, FigmaSignInResult, FigmaTokenAnswer, FigmaTokenRequest, SlackBot, SlackTokens, SlackTokensNotDelivered, LocalUse, LocalUseTotal, Money, SessionUse, UsageWindow, DashboardMessage, FileHash, FolderPrefs, FolderState, FolderView, FoldersRequest, FoldersResponse,
  HubToDaemon, ListedSkill, ListFilesResponse, ListSkillsResponse, LocalSkill, MachineMismatch, MachineRenameRefused, MachineView,
  MachineSession, MachineSessionRequest, PutFileRequest, RemoteFile, SessionChallenge, SignInClaim, SignInClaimRequest, SignInRequest, SignInRequestCreated, WorkflowAddress, WorkflowGraph,
  LimitChange, LimitName, MachineRefinement, Refinement, RefinementPageData, SkillView, Snapshot, SyncedSkill,
} from "./internal/wire";
