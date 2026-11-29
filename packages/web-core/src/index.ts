/**
 * @adhdev/web-core — Shared components, hooks, type, API client
 *
 * Imported and used by web-standalone and downstream consumers.
 */

// ── Types ──
export type {
    DaemonData,
    BaseDaemonData,
    ChatMessage,
    ArtifactKind,
    ArtifactRecord,
    ChatAttachmentMeta,
    ArtifactErrorCode,
    ConnectionStatus,
    DashboardBootstrapDaemonEntry,
    DashboardStatusEventPayload,
    DaemonStatusEventPayload,
} from './types'
export type {
    InteractiveAnswer,
    InteractiveOption,
    InteractivePrompt,
    InteractivePromptResponse,
    InteractiveQuestion,
} from './interactive-prompt/types'

// ── Context: Daemon State ──
export {
    BaseDaemonProvider,
    useBaseDaemons,
    useBaseDaemonActions,
    useBaseDaemonIdentity,
    reconcileIdes,
    expandCompactDaemons,
} from './context/BaseDaemonContext'
export type {
    Toast,
    BaseDaemonContextValue,
    BaseDaemonActions,
    CompactDaemon,
    ConnectionOverrides,
} from './context/BaseDaemonContext'

// ── Context: API Client ──
export { ApiProvider, useApi } from './context/ApiContext'

// ── Context: Transport (P2P / HTTP abstraction) ──
export { TransportProvider, useTransport } from './context/TransportContext'
export type { TransportContextValue } from './context/TransportContext'
export { LaunchCliProvider, useLaunchCli } from './context/LaunchCliContext'

// ── API Client Factory ──
export { createApiClient } from './base-api'
export type {
    ApiClient,
    ApiClientConfig,
    MuxAttachedClient,
    MuxControlRequest,
    MuxLayoutNode,
    MuxPaneSummary,
    MuxRuntimePaneState,
    MuxSocketInfo,
    MuxViewportState,
    MuxWorkspaceSnapshot,
    MuxWorkspaceState,
    MuxWriteOwner,
} from './base-api'

// ── Components ──
export { default as ChatMessageList } from './components/ChatMessageList'
export type { ChatMessageListRef as ChatMessageListHandle } from './components/ChatMessageList'
export {
    AttachmentBubble,
    ArtifactContentRenderer,
    classifyDiffLine,
    formatArtifactJson,
} from './components/attachments'
export type {
    AttachmentBubbleProps,
    ArtifactContentRendererProps,
    DiffLineKind,
} from './components/attachments'
export {
    useArtifactRead,
    useArtifactFetch,
    buildArtifactCacheKey,
    clearArtifactReadCache,
    getArtifactReadCacheSize,
    clampArtifactPreviewText,
    decodeBase64Bytes,
    isAllowedArtifactKindAndMime,
    resolveArtifactSessionTarget,
    readArtifactFetchCommandResponse,
    MAX_ARTIFACT_BYTES,
    MAX_ARTIFACT_PREVIEW_CHARS,
    MAX_ARTIFACT_CACHE_ENTRIES,
    ALLOWED_ARTIFACT_KINDS,
    ALLOWED_ARTIFACT_MIMES,
} from './hooks/useArtifactRead'
export type {
    ArtifactCacheScope,
    ResolvedArtifactSessionTarget,
    ResolveArtifactSessionTargetOptions,
    ArtifactResolvedPayload,
    FetchArtifactCommandFn,
    UseArtifactReadOptions,
    UseArtifactReadResult,
} from './hooks/useArtifactRead'
export { CliTerminal } from './components/CliTerminal'
export type { CliTerminalHandle } from './components/CliTerminal'
export { default as ConnectionBadge } from './components/ConnectionBadge'
export { default as StatCard } from './components/StatCard'
export { default as Card } from './components/Card'
export type { CardProps, CardPadding, CardRadius } from './components/Card'
export { default as ConfirmDialog } from './components/ConfirmDialog'
export { unwrapDaemonCommandBody } from './utils/daemon-command-envelope'
export { useConfirmDialog } from './hooks/useConfirmDialog'
export type { ConfirmDialogRequest } from './hooks/useConfirmDialog'
export { default as ProgressBar } from './components/ProgressBar'
export { default as RemoteView } from './components/RemoteView'
export { default as ScreenshotViewer } from './components/remote/ScreenshotViewer'
export type { ScreenshotViewerProps } from './components/remote/ScreenshotViewer'
export { default as InteractivePromptModal } from './components/interactive-prompt/InteractivePromptModal'

export { default as ScreenshotToolbar } from './components/ScreenshotToolbar'
export type { ScreenshotToolbarProps } from './components/ScreenshotToolbar'
export { default as P2PStatusIndicator } from './components/P2PStatusIndicator'
export type { P2PStatusIndicatorProps } from './components/P2PStatusIndicator'

// ── Dashboard Sub-components ──
export { default as ApprovalBanner } from './components/dashboard/ApprovalBanner'
export { default as ChatPane } from './components/dashboard/ChatPane'
export { default as CliTerminalPane } from './components/dashboard/CliTerminalPane'
export { default as SpecDebugPanel } from './components/dashboard/SpecDebugPanel'
export { default as ConnectionBanner } from './components/dashboard/ConnectionBanner'
export { default as ShellFreshnessBanner } from './components/ShellFreshnessBanner'
export { default as DashboardWireCompatOverlay } from './components/DashboardWireCompatOverlay'
export { noteDaemonWireVersion, getDashboardWireCompat, subscribeDashboardWireCompat } from './managers/dashboard-wire-compat'
export type { DashboardWireCompatState } from './managers/dashboard-wire-compat'
export type { ShellFreshnessBannerProps } from './components/ShellFreshnessBanner'
export {
    useShellFreshness,
    isShellStale,
    readRunningBuildInfo,
    SHELL_FRESHNESS_POLL_MS,
    SHELL_FRESHNESS_MIN_CHECK_INTERVAL_MS,
} from './hooks/useShellFreshness'
export type {
    ShellBuildInfo,
    ShellFreshnessState,
    UseShellFreshnessOptions,
} from './hooks/useShellFreshness'
export { default as DashboardHeader } from './components/dashboard/DashboardHeader'
export { default as HistoryModal } from './components/dashboard/HistoryModal'
export { default as ToastContainer } from './components/dashboard/ToastContainer'
export { buildConversations } from './components/dashboard/buildConversations'
// Keyed chat lane delivery into the chat pane (design 2026-09-28 §5.4, §6.4).
// Exported so the cloud / standalone assemblies — which own the worker
// transport — can route a verified view to whichever controllers are warm, ask
// the owner for a keyed base frame, read which sessions are being displayed
// (transcript interest, derived from the same registry the delivery targets),
// and hand terminal status-lane events to the controllers.
export {
    applyTranscriptViewToControllers,
    collectRetainedTranscriptSessionInterest,
    isTerminalChatStatusEvent,
    noteTerminalStatusEventForControllers,
    requestTranscriptBaseForSession,
    subscribeTranscriptSessionInterest,
} from './components/dashboard/session-chat-controller'
// The share-link viewer (web-cloud SessionShare) renders one session's keyed
// chat lane and daemon.metadata without the owner dashboard's controllers.
export { isMappableTranscriptView, mapTranscriptViewToChatView, TranscriptBubbleCache } from './components/dashboard/transcript-chat-pane-adapter'
export { materializeDaemonMetadataUpdate } from './utils/keyed-topic-fold'
export type { ActiveConversation } from './components/dashboard/types'
export { isCliConv } from './components/dashboard/types'

// ── Utils ──
export {
    formatIdeType, formatUptime, formatBytes, getAgentDisplayName,
    isCliEntry, dedupeAgents, isAgentActive,
    buildProviderMaps, PLATFORM_ICONS, groupByMachine,
    getMachineNickname, getMachineHostnameLabel, getMachineDisplayName,
} from './utils/daemon-utils'
export type { IdeSessionSummary, CliSessionSummary } from './utils/daemon-utils'
export { statusPayloadToEntries } from './utils/status-transform'
export type { StatusTransformOptions } from './utils/status-transform'
export { getInstallBase, getInstallBaseForHost, getInstallCommands, PROD_INSTALL_BASE, PREVIEW_INSTALL_BASE } from './utils/install-base'
export type { InstallCommandEntry, InstallShellType } from './utils/install-base'
// Re-export daemon-core's managed-status normalizer (browser-safe /status/normalize subpath,
// type-only deps) so UI consumers use web-core as the facade instead of reaching into daemon-core.
export {
    normalizeManagedStatus,
    isManagedStatusWorking,
    isManagedStatusWaiting,
} from '@adhdev/daemon-core/status/normalize'
export type { ManagedStatus } from '@adhdev/daemon-core/status/normalize'
export {
    addProviderPriorityItem,
    defaultProviderPriorityFromInventory,
    isAvailableCliProvider,
    moveProviderPriorityItem,
    normalizeAvailableCliProviders,
    normalizeProviderPriority,
    normalizeProviderPriorityForInventory,
    removeProviderPriorityItem,
    DEFAULT_REPO_MESH_PROVIDER_PRIORITY,
    parseProviderPriorityInput,
    readRepoMeshNodePolicy,
    readRepoMeshNodeProviderPriority,
    formatRepoMeshNodeProviderPriority,
    describeRepoMeshNodeProviderPriority,
} from './utils/provider-priority'
export type { AvailableCliProviderOption, ProviderPrioritySnapshot } from './utils/provider-priority'
export { default as ProviderPriorityEditor } from './components/provider-priority/ProviderPriorityEditor'
export { parseDaemonRouteId, applyRouteTarget, extractDaemonId, collectDaemonIds } from './utils/route-id'
export { isSpecDebugEnabled, isMobileDebugBundleEnabled, isConnDebugEnabled, connDebugLog } from './utils/debug-flags'
export {
    BUILTIN_IDES,
    BUILTIN_CLI_AGENTS,
    BUILTIN_EXTENSIONS,
    DEFAULT_PROVIDER_VERIFICATION,
    PROVIDER_VERIFICATION,
    PROVIDER_VERIFICATION_STATUS,
    VERIFICATION_CANDIDATES,
    getProviderVerification,
    getProviderVerificationStatus,
    SUPPORTED_IDES,
    SUPPORTED_CLI_AGENTS,
    SUPPORTED_EXTENSIONS,
} from './constants/supported'
export type { SupportedEntry, ProviderVerification, ProviderVerificationStatus, VerificationCandidate } from './constants/supported'

// ── Managers ──
export { eventManager, describeToastError } from './managers/EventManager'
export type { StatusEventPayload, ToastConfig, ToastAction, ViewRequestRespondFn } from './managers/EventManager'
export { subscriptionManager } from './managers/SubscriptionManager'
export type { SubscriptionTransport } from './managers/SubscriptionManager'
export { webDebugStore, createWebDebugStore } from './debug/webDebugStore'
export type { WebDebugEvent, WebDebugEntry, WebDebugQuery, WebDebugStore } from './debug/webDebugStore'
// Re-export daemon-core shared types for downstream consumers
export type { StatusReportPayload } from './types'
export { cn } from './lib/utils'

// ── UI Components ──
export { PageHeader } from './components/ui/PageHeader'
export { default as AppPage } from './components/ui/AppPage'
export { default as AppShell } from './components/app/AppShell'
export type { AppShellNavItem, AppShellNavSection } from './components/app/AppShell'
export { Section } from './components/ui/Section'
export { EmptyState } from './components/ui/EmptyState'
export { AlertBanner } from './components/ui/AlertBanner'
export { FormField, Input, Textarea } from './components/ui/FormField'
export { default as Button } from './components/ui/Button'
export type { ButtonProps, ButtonVariant, ButtonSize } from './components/ui/Button'
export { default as LoadingSpinner } from './components/ui/LoadingSpinner'
export type { LoadingSpinnerProps, LoadingSpinnerColor } from './components/ui/LoadingSpinner'
export { default as Select } from './components/ui/Select'
export type { SelectProps, SelectOption } from './components/ui/Select'
export { default as Dialog, DialogShell } from './components/ui/Dialog'
export type { DialogProps, DialogSize, DialogAlign, DialogShellProps } from './components/ui/Dialog'
export { default as ModalPortal } from './components/ui/ModalPortal'
export { StatusBadge } from './components/ui/StatusBadge'
export { SettingsTabs, SettingsTabBar } from './components/ui/SettingsTabs'
export type { SettingsTab, SettingsTabsVariant, SettingsTabBarItem } from './components/ui/SettingsTabs'
export { DataTable } from './components/ui/DataTable'
export { ErrorBoundary } from './components/ui/ErrorBoundary'
export { InfoTip, Tooltip, PopoverButton, computePopoverPosition } from './components/ui/InfoTip'
export type { InfoTipProps, TooltipProps, PopoverButtonProps } from './components/ui/InfoTip'
export { Switch } from './components/ui/Switch'
export type { SwitchProps, SwitchSize } from './components/ui/Switch'
export { RefreshButton } from './components/ui/RefreshButton'
export type { RefreshButtonProps } from './components/ui/RefreshButton'
export { RelativeTime } from './components/ui/RelativeTime'
export { TechnicalDetails, CopyButton } from './components/ui/TechnicalDetails'
export type { TechnicalDetailsProps, TechnicalDetailRow, CopyButtonProps } from './components/ui/TechnicalDetails'
export type { RelativeTimeProps } from './components/ui/RelativeTime'
export type { EmptyStateVariant } from './components/ui/EmptyState'
export {
    formatRelativeTime,
    formatRelativeTimeLocalized,
    formatAbsoluteTime,
    formatDateLocalized,
    formatClockTime,
    formatElapsedCompact,
    formatDurationLocalized,
    toEpochMs,
    resolveUiLocale,
} from './utils/time'
export type { TimeInput } from './utils/time'
export { sessionStatusText, sessionRoleText, classifySessionStatusBucket } from './components/MeshGraph/MeshObservabilitySurface/meshSurfaceHelpers'
export { default as ThemeToggle } from './components/ThemeToggle'
export { default as LanguageSelector } from './components/LanguageSelector'

// ── Settings (shared) ──
export { ToggleRow } from './components/settings/ToggleRow'
export type { ToggleRowProps } from './components/settings/ToggleRow'
export { GeneralThemeSection } from './components/settings/GeneralThemeSection'
export { ChatThemeSection, initChatTheme, getChatTheme, setChatTheme, CHAT_THEMES } from './components/settings/ChatThemeSection'
export type { ChatThemePreset } from './components/settings/ChatThemeSection'
export {
    MobileDashboardModeSection,
    getMobileDashboardMode,
    setMobileDashboardMode,
} from './components/settings/MobileDashboardModeSection'
export type { MobileDashboardMode } from './components/settings/MobileDashboardModeSection'
export { ChatActivitySection } from './components/settings/ChatActivitySection'
export { AppearanceSettingsSection } from './components/settings/AppearanceSettingsSection'
export type { AppearanceSettingsSectionProps } from './components/settings/AppearanceSettingsSection'
export {
    FileTransferCard,
    SendFilesButton,
    REMOTE_PROJECT_ATTACH_SETTINGS_COMMAND,
} from './components/settings/FileTransferCard'
export type { FileTransferCardProps } from './components/settings/FileTransferCard'
export { ProjectTransferSection } from './components/settings/ProjectTransferSection'
export type { ProjectTransferSectionProps, ProjectTransferMachine } from './components/settings/ProjectTransferSection'
export { DriverGrantsPanel } from './components/settings/driverGrants'
export { DriverPermissionsSection } from './components/settings/DriverPermissionsSection'
export { ScheduledJobsSection } from './components/settings/ScheduledJobsSection'
export type { ScheduledJobsSectionProps, ScheduledJobsMachine } from './components/settings/ScheduledJobsSection'
export { ApprovalPolicySection } from './components/settings/ApprovalPolicySection'
export type { ApprovalPolicySectionProps, ApprovalPolicyMachine } from './components/settings/ApprovalPolicySection'
export { OwnerTimezoneReporter } from './components/settings/OwnerTimezoneReporter'
export type { DriverPermissionsSectionProps, DriverPermissionsMachine, DriverGrantsDriverView, DriverGrantView } from './components/settings/DriverPermissionsSection'

// ── Icons ──
export {
    IconDashboard, IconChevronLeft, IconServer, IconUsers, IconUser, IconCreditCard, IconKey,
    IconBook, IconWebhook, IconClipboard, IconSettings, IconInfo,
    IconLogout, IconShield, IconCpu, IconSun, IconMoon, IconSystem,
    IconChat, IconMonitor, IconEye, IconEyeOff, IconRefresh, IconSearch, IconPlug, IconMesh,
    IconBarChart, IconScroll, IconFolder, IconWarning, IconClock,
    IconTerminal, IconSplitView, IconPlay, IconX, IconRocket, IconBot, IconThought,
    IconWrench, IconCandle, IconApple, IconLinux, IconWindows, IconBell,
    IconCheckCircle, IconZap, IconVolume, IconDiscord, IconGlobe,
    IconSpinner, IconShuffle, IconMousePointer, IconHand,
    IconPackage, IconSmartphone, IconGitBranch, IconMaximize, IconMinimize, IconCheck
} from './components/Icons'

export { ProviderLogo } from './components/ProviderLogo'
export type { ProviderLogoProps } from './components/ProviderLogo'

// ── Hooks ──
export { useTheme, initTheme } from './hooks/useTheme'
export type { Theme, ThemePreference } from './hooks/useTheme'

// ── i18n ──
export {
    initI18n,
    whenI18nReady,
    isI18nReady,
    I18nReadyGate,
    i18next,
    useLanguage,
    getStoredLanguage,
    resolveInitialLanguage,
    applyDocumentLanguage,
    normalizeLanguage,
    isSupportedLanguage,
    SUPPORTED_LANGUAGES,
    DEFAULT_LANGUAGE,
    LANGUAGE_OPTIONS,
    LANG_STORAGE_KEY,
    DEFAULT_NAMESPACE,
} from './i18n'
export type { SupportedLanguage, LanguageOption, I18nReadyGateProps } from './i18n'
export { useDaemonMetadataLoader } from './hooks/useDaemonMetadataLoader'
export { useDaemonMachineRuntimeLoader } from './hooks/useDaemonMachineRuntimeLoader'
export { useDaemonMachineRuntimeSubscription } from './hooks/useDaemonMachineRuntimeSubscription'
export { useSessionHostDiagnosticsSubscription } from './hooks/useSessionHostDiagnosticsSubscription'
export { useNotificationPrefs, shouldNotify, setNotificationPrefs } from './hooks/useNotificationPrefs'
export type { NotificationPrefs } from './hooks/useNotificationPrefs'
export { useBrowserNotifications, requestNotificationPermission } from './hooks/useBrowserNotifications'
export { useInteractivePrompt } from './hooks/useInteractivePrompt'

// ── Compat layer (gradual migration) ──
export { useDaemons, dashboardWS, connectionManager, setupCompat } from './compat'
export type { WebConnectionManager, WebConnectionAdapter, WebDashboardWS, WebConnectionRuntimeEvent } from './compat'

// ── Pages ──
export { default as Dashboard } from './pages/Dashboard'
export { default as MachineDetail } from './pages/MachineDetail'
export { default as MachinesPage } from './pages/Machines'
export { default as NotificationsPage } from './pages/Notifications'
export { default as RepoMesh } from './pages/RepoMesh'
// The mesh graph surfaces (MeshGraphView / MeshObservabilitySurface)
// are deliberately NOT re-exported from this barrel: they pull @xyflow/react and
// elkjs (~1.5 MB raw), and any barrel edge to them puts that stack on the eager
// critical path of every consumer route. Mount them through the lazy boundary
// instead (components/dashboard/LazyDashboardMeshGraphDialog).
export { default as LazyDashboardMeshGraphDialog, preloadDashboardMeshGraphDialog } from './components/dashboard/LazyDashboardMeshGraphDialog'
export { default as ApprovalsPage } from './pages/Approvals'
export { default as NeedsYouPage } from './pages/NeedsYou'
export { NeedsYouProvider, NeedsYouStateProvider, useNeedsYou, useNeedsYouCount } from './context/NeedsYouContext'
export { default as TodoButton } from './components/needs-you/TodoButton'
export { default as TodoDrawer, TodoDrawerHost } from './components/needs-you/TodoDrawer'
export { useTodoDrawer } from './hooks/useTodoDrawer'
export { default as ArtifactViewerPage } from './pages/ArtifactViewerPage'
export { ArtifactFullscreenViewer, openArtifactInNewWindow, purgeArtifactHandoffs } from './components/attachments'
export type { ArtifactFullscreenViewerProps, ArtifactViewerItem } from './components/attachments'
// Imported from the module itself, not the MeshGraph index, for the same reason.
export { default as PendingApprovalsInbox, derivePendingApprovals } from './components/MeshGraph/PendingApprovalsInbox'
export { deriveApprovalsFromConversations, formatApprovalWait } from './components/MeshGraph/PendingApprovalsInbox'
export type { PendingApprovalItem, PendingApprovalAction } from './components/MeshGraph'
export type { ApprovalConversationSource } from './components/MeshGraph/PendingApprovalsInbox'
export type { MeshGraphData, MeshGraphNode, MeshGraphEdge } from './components/MeshGraph'
export { buildMeshGraph, isMeshGraphStructurallyComplete } from './utils/mesh-visualization'
export type { MeshGraph, MeshGraphNode as MeshGraphNodeType, MeshGraphEdge as MeshGraphEdgeType } from './utils/mesh-visualization'
export { canonicalizeRepoMeshStatus, extractRepoMeshStatus, repoMeshNodeHasLiveGitEvidence, summarizeRepoMeshCanonicalNodeDebug } from './utils/repo-mesh-status'
export { useMeshGraphMetadataSubscription } from './hooks/useMeshGraphMetadataSubscription'
export { RepoMeshContext, useRepoMeshContext, STANDALONE_FEATURES, CLOUD_FEATURES } from './context/RepoMeshContext'
export type { RepoMeshContextValue, RepoMeshDaemonEntry, RepoMeshFeatures, LoadMeshStatusOptions, LaunchCoordinatorParams, LaunchCoordinatorResult } from './context/RepoMeshContext'
export { StandaloneRepoMeshProvider } from './context/StandaloneRepoMeshProvider'

export { default as OnboardingModal, FIRST_RUN_DIALOG_EVENT } from './components/OnboardingModal'

// ── Dashboard Mesh ──
export { DashboardMeshProvider } from './context/DashboardMeshContext'
export type { DashboardMeshOverrides } from './context/DashboardMeshContext'
export type { MeshLaunchOption } from './hooks/useDashboardCommandActions'

// ── Git ──
export { default as GitStatusPill, getGitStatusPillLabel, getGitStatusPillTone } from './components/git/GitStatusPill'
export type { GitStatusPillProps } from './components/git/GitStatusPill'
export { default as GitChangeList } from './components/git/GitChangeList'
export type { GitChangeListProps } from './components/git/GitChangeList'
export { default as GitDiffPreview } from './components/git/GitDiffPreview'
export type { GitDiffPreviewProps } from './components/git/GitDiffPreview'
export { default as GitStatusDialog } from './components/git/GitStatusDialog'
export type { GitStatusDialogProps } from './components/git/GitStatusDialog'
export {
    useWorkspaceGitStatus,
    buildWorkspaceGitSubscribeRequest,
    getWorkspaceGitSubscriptionKey,
    readGitStatusCommandResponse,
    readGitDiffSummaryCommandResponse,
    readGitDiffFileCommandResponse,
    DEFAULT_WORKSPACE_GIT_REFRESH_MS,
} from './hooks/useWorkspaceGitStatus'
export type { UseWorkspaceGitStatusOptions, UseWorkspaceGitStatusResult } from './hooks/useWorkspaceGitStatus'
export { useGitRemoteUrl, extractGitHubUrl } from './hooks/useGitRemoteUrl'
export {
    buildGitSystemBubbleMessages,
    getGitSystemBubbleSummaryText,
} from './components/dashboard/git-system-bubbles'
export type { BuildGitSystemBubbleOptions } from './components/dashboard/git-system-bubbles'

// ── Mesh onboarding (shared by the mesh page and the setup wizard) ──
export { default as MeshCreateForm, isMeshCreateDisabled } from './components/mesh-onboarding/MeshCreateForm'
export type { MeshCreateFormProps } from './components/mesh-onboarding/MeshCreateForm'
export type { WorkspaceOption as MeshWorkspaceOption } from './components/mesh-onboarding/WorkspacePicker'

// ── Setup Wizard ──
// The wizard is one step (create/attach) that hands off to the mesh page, which
// owns slots, scheduling, quota and approvals. The old SlotsStep /
// SchedulingStep / ApprovalsStep had no consumer in any package and were removed.
export { default as QuotaPolicyStep, quotaPolicyDraftToOverrides } from './components/setup-wizard/QuotaPolicyStep'
export type { QuotaPolicyStepProps } from './components/setup-wizard/QuotaPolicyStep'
export { default as SetupWizard } from './components/setup-wizard/SetupWizard'
export type { SetupWizardProps } from './components/setup-wizard/SetupWizard'
export { default as MachinesStep } from './components/setup-wizard/MachinesStep'
export { runWizardPolicyCommit } from './components/setup-wizard/wizardCommit'
export type {
    WizardCommitStage,
    WizardCommitStageError,
    WizardPolicyCommitOptions,
    WizardPolicyCommitResult,
} from './components/setup-wizard/wizardCommit'

// ── CSS ──
// Import '@adhdev/web-core/index.css' in your app entry
export { RemoteAssistantOwnerToolsSection } from './components/settings/RemoteAssistantOwnerToolsSection'
export type { RemoteAssistantOwnerToolsSectionProps, RemoteAssistantMachine } from './components/settings/RemoteAssistantOwnerToolsSection'
export { REMOTE_OWNER_TOOLS, parseRemoteOwnerPolicy } from './components/settings/remoteAssistantModel'
export type { RemoteOwnerTool } from './components/settings/remoteAssistantModel'
