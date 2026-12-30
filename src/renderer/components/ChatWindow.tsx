import "./chat-workspace.css";
import type { DesktopProject, ProjectRoot } from "../../contract/project-types";
import type { SessionBranchNavigation } from "@/lib/branch-navigator-model";
import { lastRoutedModel, ModelRoutingStatus } from "./models/ModelRoutingStatus";
import { isVirtualSelection } from "@shared/session-model-display";
import { ExtensionStatusBar } from "./ExtensionStatusBar";
import { phaseLabel } from "@/lib/agent-phase-label";
import {
  Fragment,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
} from "react";
import type { AgentMessage, ExtensionUiRequest, SessionInfo } from "@/lib/types";
import { normalizeCustomPanelLines, parseAnsiLine } from "@/lib/ansi";
import { scaledChatFont } from "@/lib/chat-appearance";
import { MessageView } from "./MessageView";
import { AskUserDialog, AskUserPanel } from "./AskUserDialog";
import { TodoPanel } from "./TodoPanel";
import { GoalPanel } from "./GoalPanel";
import { SessionMessageList, type AssistantRenderPartsCache } from "./SessionMessageList";
import type { PendingOutgoingMessage } from "./PendingOutgoingBubble";
import { SessionProfiler } from "./SessionProfiler";
import { ChatInput, type ChatInputHandle } from "./ChatInput";
import { ChatMinimap, useMessageRefs, type ChatMinimapMessage } from "./ChatMinimap";
import { useAgentSession, type NoticeItem } from "@/hooks/useAgentSession";
import { useMcpSettingsCommand } from "@/hooks/useMcpSettingsRequests";
import { useAudio } from "@/hooks/useAudio";
import { useDragDrop } from "@/hooks/useDragDrop";
import { useIsMobile } from "@/hooks/useIsMobile";
import { useObservedElementHeight } from "@/hooks/useObservedElementHeight";
import { askPanelOcclusionHeight } from "@/hooks/chat-scroll-policy";
import type { SessionPresentationStore } from "@/lib/session-presentation-store";
import { MessageRenderKeyRegistry } from "@/lib/message-render-key";
import { ToolMessageIndex } from "@/lib/tool-message-index";
import { useI18n } from "@/i18n";
import { ChevronDown } from "lucide-react";
import type { ThinkingExpansionStore } from "@/lib/thinking-expansion-store";
import { skillInvocationCommandText } from "@shared/skill-invocation";
import { Button } from "@/components/ui/Button";
import { StatusDot } from "@/components/ui/StatusDot";
import { ExtensionDialog } from "./ExtensionDialog";
import { GoalBudgetDialog } from "./GoalBudgetDialog";
import { MultiAgentModal } from "./MultiAgentModal";
import { DEFAULT_MAX_REWORK_ROUNDS } from "@contract/model-settings";
import { SessionDirectoryNotice } from "./SessionDirectoryNotice";
import { SessionWriterBar } from "./SessionWriterBar";
import { useSessionWriter } from "@/hooks/useSessionWriter";
import { usePeerPresence } from "@/hooks/usePeerPresence";
import { projectIsShared } from "../../contract/project-types";
import type { AttachedImage } from "@/hooks/useComposerDraft";

interface Props {
  session: SessionInfo | null;
  newSessionCwd: string | null;
  project?: DesktopProject | null;
  projectRoots?: ProjectRoot[];
  onAgentEnd?: () => void;
  onSessionCreated?: (session: SessionInfo) => void;
  onSessionForked?: (session: string | SessionInfo) => void;
  modelsRefreshKey?: number;
  chatInputRef?: React.RefObject<ChatInputHandle | null>;
  onOpenHistory?: () => void;
  onBranchDataChange?: (navigation: SessionBranchNavigation | null) => void;
  onSystemPromptChange?: (prompt: string | null) => void;
  presentationStore: SessionPresentationStore;
  onSessionStatsPanelOpen?: () => void;
  onOpenFile?: (filePath: string) => void;
  thinkingExpansionStore: ThinkingExpansionStore;
  processDetailsExpansionStore: ThinkingExpansionStore;
}

const CHAT_MINIMAP_WIDTH = 36;
const CHAT_COLUMN_PADDING = 16;
const CHAT_INPUT_RIGHT_PADDING = CHAT_COLUMN_PADDING + CHAT_MINIMAP_WIDTH;

function toMinimapMessage(message: AgentMessage | Partial<AgentMessage>): ChatMinimapMessage | null {
  if (message.role !== "user" && message.role !== "assistant") return null;
  const content = message.content;
  if (message.role === "user") {
    const rawPreview =
      typeof content === "string"
        ? content
        : Array.isArray(content)
          ? content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join(" ")
          : "";
    const preview = skillInvocationCommandText(rawPreview);
    return { role: "user", preview: preview.slice(0, 200), hasText: true };
  }
  const blocks = Array.isArray(content) ? content : [];
  const text = blocks.flatMap((block) => (block.type === "text" ? [block.text] : [])).join(" ");
  const toolNames = blocks.flatMap((block) => (block.type === "toolCall" ? [block.toolName] : []));
  return {
    role: "assistant",
    preview: (text || toolNames.join(", ")).slice(0, 200),
    hasText: text.length > 0,
  };
}

export function ChatWindow({
  session,
  newSessionCwd,
  project = null,
  projectRoots,
  onAgentEnd,
  onSessionCreated,
  onSessionForked,
  modelsRefreshKey,
  chatInputRef: externalChatInputRef,
  onBranchDataChange,
  onOpenHistory,
  onSystemPromptChange,
  presentationStore,
  onSessionStatsPanelOpen,
  onOpenFile,
  thinkingExpansionStore,
  processDetailsExpansionStore,
}: Props) {
  const localChatInputRef = useRef<ChatInputHandle | null>(null);
  const chatInputRef = externalChatInputRef ?? localChatInputRef;
  const { soundEnabled, onSoundToggle, playDoneSound, unlockAudio } = useAudio();
  const isMobile = useIsMobile();
  const { t } = useI18n();
  // Promotion keeps this view mounted; selecting another session remounts it.
  const [draftPromotionFrom] = useState(() =>
    !session && newSessionCwd ? `new:${project?.id ?? newSessionCwd}` : undefined,
  );
  const messageRenderKeys = useRef(new MessageRenderKeyRegistry()).current;
  const assistantRenderParts = useRef<AssistantRenderPartsCache>(new WeakMap()).current;

  // Keep completion audio on the current callback; event-handler refs change each render.
  const playDoneSoundRef = useRef(playDoneSound);
  playDoneSoundRef.current = playDoneSound;
  const soundEnabledRef = useRef(soundEnabled);
  soundEnabledRef.current = soundEnabled;
  const wrappedOnAgentEnd = useCallback(
    (aborted: boolean) => {
      if (!aborted && soundEnabledRef.current) {
        playDoneSoundRef.current();
      }
      onAgentEnd?.();
    },
    [onAgentEnd],
  );

  const {
    confirmDialog,
    sessionId: currentSessionId,
    data: sessionDetail,
    loading,
    error,
    messages,
    entryIds,
    streamState,
    agentRunning,
    modelNames,
    modelImageInputs,
    modelList,
    modelCatalog,
    modelRefreshing,
    modelDirectoryUnavailableCwd,
    modelThinkingLevels,
    modelThinkingLevelMaps,
    thinkingLevel,
    retryInfo,
    onEditorDraftChange,
    forkingEntryId,
    recentCompaction,
    isCompacting,
    compactError,
    compactResult,
    displayModel: displayModelValue,
    slashCommands,
    slashCommandsLoading,
    queuedMessages,
    sessionStats,
    hasOlder,
    loadingOlder,
    notices,
    extensionDialog,
    extensionCustomUi,
    extensionStatuses,
    extensionWidgets,
    todoPlan,
    goalState,
    multiAgentState,
    liveDelegations,
    respondToExtensionUi,
    sendExtensionCustomInput,
    isAutoModelSelection,
    agentPhase,
    isNew,
    messagesEndRef,
    liveContentEndRef,
    scrollContainerRef,
    lastUserMsgRef,
    handleSend,
    handleAbort,
    resolveGoal,
    clearTodoPlan,
    handleFork,
    handleNavigate,
    handleModelChange,
    refreshModels,
    cancelModelRefresh,
    handleCompact,
    handleSteer,
    handleFollowUp,
    handlePromptWithStreamingBehavior,
    handleAbortCompaction,
    handleRecallQueue,
    handleBuiltinSlashCommand,
    handleThinkingLevelChange,
    setMultiAgentConfig,
    loadSlashCommands,
    loadOlder,
    loadDeferredContent,
    isAwayFromBottom,
    reattachAutoFollow,
  } = useAgentSession({
    session,
    newSessionCwd,
    project,
    onAgentEnd: wrappedOnAgentEnd,
    onSessionCreated,
    onSessionForked,
    modelsRefreshKey,
    chatInputRef,
    onBranchDataChange,
    onSystemPromptChange,
    presentationStore,
    onSessionStatsPanelOpen,
  });
  useMcpSettingsCommand(currentSessionId);
  const [multiAgentModalOpen, setMultiAgentModalOpen] = useState(false);
  const wrappedBuiltinSlashCommand = useCallback(
    async (message: string) => {
      if (message.trim() === "/delegate") {
        setMultiAgentModalOpen(true);
        return { handled: true };
      }
      return handleBuiltinSlashCommand(message);
    },
    [handleBuiltinSlashCommand],
  );
  const runningToolCallIds = useMemo(
    () => new Set(agentPhase?.kind === "running_tools" ? agentPhase.tools.map((tool) => tool.id) : []),
    [agentPhase],
  );

  // Shared-session writer lease: a peer holding the lease blocks sending until
  // takeover; idle sessions auto-acquire on send; held sessions send normally.
  const isSharedSession = Boolean(session && project && projectIsShared(project));
  const writerState = useSessionWriter(currentSessionId, isSharedSession);
  const peerPresence = usePeerPresence();
  const writerHostLabel = writerState.writer ? peerPresence.get(writerState.writer.hostId)?.label : undefined;
  const { enabled: writerEnabled, blocked: writerBlocked, held: writerHeld, acquire: writerAcquire } = writerState;
  // Hosts owning this project's remote roots; empty for local-root projects.
  const remoteRootHostIds = useMemo(
    () => [...new Set((project?.roots ?? []).map((root) => root.hostId).filter((id): id is string => Boolean(id)))],
    [project],
  );
  // Transient bubble for the message being sent while the writer lease is
  // being acquired: without it the input clears and nothing shows for the
  // whole round trip, which can take seconds (or a timeout when offline).
  const [pendingOutgoing, setPendingOutgoing] = useState<PendingOutgoingMessage | null>(null);
  const handleWriterGatedSend = useCallback(
    async (message: string, images?: AttachedImage[]) => {
      if (!writerEnabled) return handleSend(message, images);
      if (writerBlocked) return { ok: false, reason: "busy" };
      // A lease grant can only come from a peer host. When every involved peer
      // is known offline the acquire round trip is doomed, so fail fast instead
      // of leaving the user staring at a silent composer (missing presence
      // entries keep the check conservative: no fast-fail without data).
      const candidateHostIds = remoteRootHostIds.length > 0 ? remoteRootHostIds : [...peerPresence.keys()];
      if (
        candidateHostIds.length > 0 &&
        candidateHostIds.every((hostId) => peerPresence.get(hostId)?.online === false)
      ) {
        return { ok: false, reason: "offline" };
      }
      if (!writerHeld) {
        const pendingText =
          message.trim() ||
          (images?.length
            ? t("composerPendingImagesOnly", "{count} images").replace("{count}", String(images.length))
            : "");
        if (pendingText) {
          setPendingOutgoing({
            text: pendingText,
            sendingLabel: t("composerSendingToPeer", "Sending to the paired computer…"),
          });
        }
        let result;
        try {
          result = await writerAcquire();
        } finally {
          setPendingOutgoing(null);
        }
        if (!result.granted) return { ok: false, reason: result.reason };
      }
      return handleSend(message, images);
    },
    [writerEnabled, writerBlocked, writerHeld, writerAcquire, handleSend, peerPresence, remoteRootHostIds, t],
  );

  const onDrop = useCallback(
    (files: File[]) => {
      // Attaching while the agent runs is fine — send stays gated separately.
      chatInputRef?.current?.addFiles(files);
    },
    [chatInputRef],
  );

  const { isDragOver, handleDragEnter, handleDragOver, handleDragLeave, handleDrop } = useDragDrop(onDrop);

  const visibleMessages = messages.filter((m) => m.role === "user" || m.role === "assistant");
  const messageRefs = useMessageRefs(visibleMessages.length);
  const minimapMessages = useMemo(() => messages.flatMap((message) => toMinimapMessage(message) ?? []), [messages]);
  const minimapStreamingMessage = useMemo(
    () => (streamState.streamingMessage ? toMinimapMessage(streamState.streamingMessage) : null),
    [streamState.streamingMessage],
  );
  const [toolIndex] = useState(() => new ToolMessageIndex());
  const toolMessageIndex = useMemo(() => toolIndex.build(messages), [messages, toolIndex]);
  const olderHistorySentinelRef = useRef<HTMLDivElement | null>(null);
  const automaticHistoryPagesRef = useRef(0);

  useEffect(() => {
    automaticHistoryPagesRef.current = 0;
  }, [session?.id]);

  useEffect(() => {
    const sentinel = olderHistorySentinelRef.current;
    const root = scrollContainerRef.current;
    if (!sentinel || !root || !hasOlder || loadingOlder) return;
    const observer = new IntersectionObserver(
      ([entry]) => {
        if (!entry.isIntersecting || automaticHistoryPagesRef.current >= 3) return;
        automaticHistoryPagesRef.current += 1;
        void loadOlder();
      },
      { root, rootMargin: "160px 0px 0px" },
    );
    observer.observe(sentinel);
    return () => observer.disconnect();
  }, [hasOlder, loadOlder, loadingOlder, messages.length, scrollContainerRef]);

  const isEmptyNew = isNew && messages.length === 0 && !streamState.isStreaming && !agentRunning;
  const messageCwd = session?.cwd ?? newSessionCwd ?? undefined;
  const chatViewportHeight = useObservedElementHeight(scrollContainerRef);
  // The dock keeps the (hidden) composer's height while the ask panel is
  // open; measuring it lets the tail spacer reserve only the panel's
  // overflow beyond it. Height is tagged with the request id so a previous
  // ask's height never leaks into the next panel's first frame.
  const askDockRef = useRef<HTMLDivElement | null>(null);
  const askDockHeight = useObservedElementHeight(askDockRef);
  const [askPanelSize, setAskPanelSize] = useState<{ id: string; height: number } | null>(null);

  const availableThinkingLevels = displayModelValue
    ? (modelThinkingLevels[`${displayModelValue.provider}:${displayModelValue.modelId}`] ?? null)
    : null;

  const currentThinkingLevelMap = displayModelValue
    ? (modelThinkingLevelMaps[`${displayModelValue.provider}:${displayModelValue.modelId}`] ?? null)
    : null;

  // Reduce to a string so new messages only re-render the composer when the routed model changes.
  const routedModel = isVirtualSelection(modelList, displayModelValue) ? lastRoutedModel(messages) : null;
  const modelStatus = useMemo(() => <ModelRoutingStatus route={routedModel} />, [routedModel]);

  const chatInputElement = (
    <ChatInput
      ref={chatInputRef}
      onEditorDraftChange={onEditorDraftChange}
      onSend={handleWriterGatedSend}
      sendBlocked={writerState.blocked || pendingOutgoing !== null}
      usageTokensTotal={sessionStats?.tokens.total}
      usageCost={sessionStats?.cost}
      onAbort={handleAbort}
      onSteer={agentRunning ? handleSteer : undefined}
      onFollowUp={agentRunning ? handleFollowUp : undefined}
      onPromptWithStreamingBehavior={agentRunning ? handlePromptWithStreamingBehavior : undefined}
      isStreaming={agentRunning}
      model={displayModelValue}
      modelStatus={modelStatus}
      isAutoModelSelection={isAutoModelSelection}
      modelNames={modelNames}
      modelList={modelList}
      modelImageInputs={modelImageInputs}
      modelCatalog={modelCatalog}
      modelRefreshing={modelRefreshing}
      modelDirectoryUnavailableCwd={modelDirectoryUnavailableCwd}
      onModelChange={handleModelChange}
      onModelsRefresh={refreshModels}
      onModelsRefreshCancel={cancelModelRefresh}
      onCompact={session || isNew ? handleCompact : undefined}
      hasCompactContext={messages.some(
        (m) => m.role === "user" || m.role === "assistant" || (m.role === "bashExecution" && !m.excludeFromContext),
      )}
      onAbortCompaction={handleAbortCompaction}
      isCompacting={isCompacting}
      compactError={compactError}
      compactResult={compactResult}
      thinkingLevel={thinkingLevel}
      onThinkingLevelChange={session || isNew ? handleThinkingLevelChange : undefined}
      availableThinkingLevels={availableThinkingLevels}
      thinkingLevelMap={currentThinkingLevelMap}
      retryInfo={retryInfo}
      queuedMessages={queuedMessages}
      onRecallQueue={handleRecallQueue}
      slashCommands={slashCommands}
      slashCommandsLoading={slashCommandsLoading}
      onLoadSlashCommands={loadSlashCommands}
      onBuiltinCommand={wrappedBuiltinSlashCommand}
      multiAgentState={multiAgentState}
      onOpenMultiAgentModal={() => setMultiAgentModalOpen(true)}
      soundEnabled={soundEnabled}
      onSoundToggle={onSoundToggle}
      onAudioUnlock={unlockAudio}
      draftKey={session?.id ?? (newSessionCwd ? `new:${project?.id ?? newSessionCwd}` : undefined)}
      draftPromotionFrom={session ? draftPromotionFrom : undefined}
      cwd={session?.cwd ?? newSessionCwd}
      projectRoots={projectRoots}
    />
  );

  const aboveEditorWidgets = extensionWidgets.filter((widget) => widget.placement !== "belowEditor");
  const belowEditorWidgets = extensionWidgets.filter((widget) => widget.placement === "belowEditor");
  // Wide windows dock the ask panel over the composer (the transcript stays
  // readable); narrow ones keep the modal, which has no room to dock.
  const askPanelRequest = extensionDialog?.method === "ask" && !isMobile ? extensionDialog : null;
  const askPanelRequestId = askPanelRequest?.id ?? null;
  const handleAskPanelHeight = useCallback(
    (height: number) => {
      if (!askPanelRequestId) return;
      setAskPanelSize((prev) =>
        prev?.id === askPanelRequestId && prev.height === height ? prev : { id: askPanelRequestId, height },
      );
    },
    [askPanelRequestId],
  );
  const askSpacerHeight =
    askPanelRequest && askPanelSize?.id === askPanelRequest.id
      ? askPanelOcclusionHeight(askPanelSize.height, askDockHeight)
      : 0;
  // While the spacer is mounted, isAwayFromBottom stays truthful (the
  // near-bottom check excludes both trailing spacers), so a bottom-following
  // view keeps matching here. Re-snap to the raw content end — after both
  // spacers, via messagesEndRef rather than the live anchor — whenever the
  // reserved height changes, so the last message rests above the panel.
  // A scrolled-up reader is left alone; the spacer only guarantees the tail
  // is reachable above the panel when they do scroll to the bottom.
  const askSnapKeyRef = useRef("");
  // Layout effect so the re-snap lands before paint: the spacer growing must
  // never flash a frame with the tail still hidden behind the panel.
  useLayoutEffect(() => {
    if (!askPanelRequestId || askSpacerHeight <= 0 || isAwayFromBottom) return;
    const key = `${askPanelRequestId}:${askSpacerHeight}`;
    if (askSnapKeyRef.current === key) return;
    askSnapKeyRef.current = key;
    messagesEndRef.current?.scrollIntoView({ behavior: "auto", block: "end" });
  }, [askPanelRequestId, askSpacerHeight, isAwayFromBottom, messagesEndRef]);
  // Dismissal lasts until the plan itself changes: a new or different plan
  // brings the card back, and an empty plan hides it anyway.
  const [dismissedPlanKey, setDismissedPlanKey] = useState<string | null>(null);
  const todoPlanKey = todoPlan ? todoPlan.items.map((item) => `${item.status}:${item.content}`).join("\n") : null;
  const visibleTodoPlan = todoPlan && todoPlanKey !== dismissedPlanKey ? todoPlan : null;
  const dismissTodoPlan = (plan: NonNullable<typeof todoPlan>) =>
    setDismissedPlanKey(plan.items.map((item) => `${item.status}:${item.content}`).join("\n"));

  // Same rule for the goal card: status, budget and report changes bring it
  // back; hiding only lasts until the goal moves on.
  const [dismissedGoalKey, setDismissedGoalKey] = useState<string | null>(null);
  const goalPanelKey = goalState
    ? `${goalState.status}:${goalState.continuations}:${
        goalState.report?.criteria.map((criterion) => `${criterion.met}:${criterion.criterion}`).join("|") ?? ""
      }`
    : null;
  const visibleGoalState = goalState && goalPanelKey !== dismissedGoalKey ? goalState : null;
  const dismissGoal = (state: NonNullable<typeof goalState>) =>
    setDismissedGoalKey(
      `${state.status}:${state.continuations}:${
        state.report?.criteria.map((criterion) => `${criterion.met}:${criterion.criterion}`).join("|") ?? ""
      }`,
    );

  if (loading) {
    return (
      <div className="flex h-full items-center justify-center text-text-muted">
        {t("chatLoadingSession", "Loading session…")}
      </div>
    );
  }

  if (error) {
    return <div className="flex h-full items-center justify-center text-red-400">{error}</div>;
  }

  return (
    <div
      className="chat-appearance-scope chat-workspace relative flex h-full flex-col overflow-hidden"
      style={{ background: "var(--bg-panel)" }}
      onDragEnter={handleDragEnter}
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
    >
      {/* Grid paper + corner ticks (design.html grid style) */}
      <div
        className={`chat-grid-bg${isEmptyNew ? " chat-grid-bg-idle" : ""} pointer-events-none absolute inset-0 z-0`}
        aria-hidden="true"
      />
      <div className="chat-corner-tick chat-corner-tick-tl" aria-hidden="true" />
      <div className="chat-corner-tick chat-corner-tick-tr" aria-hidden="true" />
      <div className="chat-corner-tick chat-corner-tick-bl" aria-hidden="true" />
      <div className="chat-corner-tick chat-corner-tick-br" aria-hidden="true" />

      {isDragOver && (
        <div
          className="pointer-events-none absolute inset-0 z-50 flex animate-[drop-zone-in_0.15s_ease_both] items-center justify-center backdrop-blur-[1px]"
          style={{ background: "color-mix(in srgb, var(--accent) 6%, transparent)" }}
        >
          <div className="pointer-events-none absolute inset-0 flex items-center justify-center">
            {[0, 0.8, 1.6].map((delay) => (
              <div
                key={delay}
                className="absolute h-[720px] w-[720px] rounded-full border-[1.5px] border-solid animate-[drop-ripple_2.4s_ease-out_infinite_backwards]"
                style={{
                  transformOrigin: "center",
                  animationDelay: `${delay}s`,
                  borderColor: "color-mix(in srgb, var(--accent) 50%, transparent)",
                }}
              />
            ))}
          </div>
          <svg
            width="280"
            height="280"
            viewBox="0 0 140 140"
            fill="none"
            xmlns="http://www.w3.org/2000/svg"
            style={{ filter: "drop-shadow(0 6px 18px color-mix(in srgb, var(--accent) 18%, transparent))" }}
          >
            <rect
              x="28"
              y="44"
              width="84"
              height="60"
              rx="8"
              fill="color-mix(in srgb, var(--accent) 8%, transparent)"
              stroke="color-mix(in srgb, var(--accent) 50%, transparent)"
              strokeWidth="1.8"
            />
            <path
              d="M36 100 L54 72 L68 88 L80 74 L104 100Z"
              fill="color-mix(in srgb, var(--accent) 16%, transparent)"
              stroke="color-mix(in srgb, var(--accent) 40%, transparent)"
              strokeWidth="1.4"
              strokeLinejoin="round"
            />
            <circle
              cx="96"
              cy="58"
              r="8"
              fill="color-mix(in srgb, var(--accent) 22%, transparent)"
              stroke="color-mix(in srgb, var(--accent) 55%, transparent)"
              strokeWidth="1.6"
            />
            <g stroke="color-mix(in srgb, var(--accent) 45%, transparent)" strokeWidth="1.4" strokeLinecap="round">
              <line x1="96" y1="46" x2="96" y2="43" />
              <line x1="96" y1="70" x2="96" y2="73" />
              <line x1="84" y1="58" x2="81" y2="58" />
              <line x1="108" y1="58" x2="111" y2="58" />
              <line x1="87.5" y1="49.5" x2="85.4" y2="47.4" />
              <line x1="104.5" y1="66.5" x2="106.6" y2="68.6" />
              <line x1="104.5" y1="49.5" x2="106.6" y2="47.4" />
              <line x1="87.5" y1="66.5" x2="85.4" y2="68.6" />
            </g>
          </svg>
        </div>
      )}

      {extensionDialog &&
        (extensionDialog.method === "ask" ? (
          // Wide windows dock the question panel over the composer instead of
          // covering the chat; narrow ones keep the modal (no room to dock).
          isMobile ? (
            <AskUserDialog request={extensionDialog} onRespond={respondToExtensionUi} />
          ) : null
        ) : extensionDialog.method === "goal_setup" ? (
          <GoalBudgetDialog request={extensionDialog} onRespond={respondToExtensionUi} />
        ) : (
          <ExtensionDialog
            key={extensionDialog.id}
            request={extensionDialog}
            onStop={handleAbort}
            onRespond={respondToExtensionUi}
          />
        ))}

      {extensionCustomUi && <ExtensionCustomPanel request={extensionCustomUi} onInput={sendExtensionCustomInput} />}

      {sessionDetail?.sessionId === session?.id && sessionDetail?.unavailableWorkingDirectory !== undefined && (
        <SessionDirectoryNotice
          key={sessionDetail.sessionId}
          sessionId={sessionDetail.sessionId}
          cwd={sessionDetail.unavailableWorkingDirectory}
          onForked={onSessionForked}
        />
      )}

      {isEmptyNew ? (
        <div className="relative z-[1] flex min-h-0 flex-[1_1_0] flex-col items-center justify-end overflow-y-auto px-4 pt-8">
          <div className="chat-content-column">
            <div
              className="mb-3"
              style={{
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                marginLeft: 16,
                marginRight: 52,
                fontFamily: "var(--font-mono)",
              }}
            >
              <div
                style={{
                  display: "flex",
                  alignItems: "center",
                  gap: 10,
                  lineHeight: 1.4,
                }}
              >
                <span
                  style={{
                    width: 28,
                    height: 28,
                    borderRadius: 6,
                    background: "var(--text)",
                    display: "inline-flex",
                    alignItems: "center",
                    justifyContent: "center",
                    fontSize: 14,
                    fontWeight: 700,
                    color: "var(--accent)",
                    flexShrink: 0,
                  }}
                >
                  $
                </span>
                <span
                  style={{
                    fontSize: scaledChatFont(22),
                    color: "var(--text)",
                    fontWeight: 700,
                    letterSpacing: "-0.2px",
                    flexShrink: 0,
                    whiteSpace: "nowrap",
                  }}
                >
                  Pi Agent Desktop
                </span>
              </div>
            </div>
            <NoticeShelf notices={notices} align="right" />
          </div>
        </div>
      ) : (
        <>
          <div className="chat-conversation-enter relative z-[1] flex min-h-0 flex-[1_1_0] overflow-hidden">
            <div
              style={{
                position: "absolute",
                top: 12,
                left: 0,
                right: isMobile ? 0 : CHAT_MINIMAP_WIDTH,
                zIndex: 40,
                padding: `0 ${CHAT_COLUMN_PADDING}px`,
                pointerEvents: "none",
                // Stack the card under the notices, then let it hug the chat
                // area's right edge. On wide windows the centred column is
                // narrower than this overlay, so the card sits in the empty
                // gutter beside the transcript; on narrow ones the column
                // fills the overlay and it falls back to where it floated.
                display: "flex",
                flexDirection: "column",
              }}
            >
              <div className="chat-content-column">
                <NoticeShelf notices={notices} floating align="right" />
              </div>
              {visibleTodoPlan ? (
                <div className="todo-plan-slot" style={{ display: "flex", justifyContent: "flex-end" }}>
                  <TodoPanel
                    plan={visibleTodoPlan}
                    onDismiss={() => dismissTodoPlan(visibleTodoPlan)}
                    onClear={() => {
                      setDismissedPlanKey(null);
                      void clearTodoPlan();
                    }}
                  />
                </div>
              ) : todoPlan ? (
                // Dismissed but still has a plan: keep a small handle to bring it back.
                <div className="todo-plan-slot" style={{ display: "flex", justifyContent: "flex-end" }}>
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={() => setDismissedPlanKey(null)}
                    title={t("todoPlanRestore", "Show plan")}
                    aria-label={t("todoPlanRestore", "Show plan")}
                    style={{
                      display: "inline-flex",
                      alignItems: "center",
                      gap: 6,
                      height: 24,
                      padding: "2px 8px",
                      borderRadius: 999,
                      pointerEvents: "auto",
                    }}
                  >
                    <span
                      style={{
                        fontSize: 11,
                        fontFamily: "var(--font-mono)",
                        color: "var(--text-dim)",
                      }}
                    >
                      {t("todoPlanTitle", "Plan")} {todoPlan.completed}/{todoPlan.items.length}
                    </span>
                    <ChevronDown size={13} strokeWidth={1.8} aria-hidden="true" />
                  </Button>
                </div>
              ) : null}
              {visibleGoalState ? (
                <div className="todo-plan-slot" style={{ display: "flex", justifyContent: "flex-end", marginTop: 8 }}>
                  <GoalPanel
                    state={visibleGoalState}
                    onAction={resolveGoal}
                    onDismiss={() => dismissGoal(visibleGoalState)}
                  />
                </div>
              ) : goalState ? (
                // Dismissed but the goal is still active: keep a small handle.
                <div className="todo-plan-slot" style={{ display: "flex", justifyContent: "flex-end", marginTop: 8 }}>
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={() => setDismissedGoalKey(null)}
                    title={t("goalRestore", "Show goal")}
                    aria-label={t("goalRestore", "Show goal")}
                    style={{
                      display: "inline-flex",
                      alignItems: "center",
                      gap: 6,
                      height: 24,
                      padding: "2px 8px",
                      borderRadius: 999,
                      pointerEvents: "auto",
                    }}
                  >
                    <span style={{ fontSize: 11, fontFamily: "var(--font-mono)", color: "var(--text-dim)" }}>
                      {t("goalRestore", "Show goal")}
                    </span>
                    <ChevronDown size={13} strokeWidth={1.8} aria-hidden="true" />
                  </Button>
                </div>
              ) : null}
            </div>
            <div
              ref={scrollContainerRef}
              // The minimap replaces the scrollbar; without it (narrow layout) keep the native one.
              className={`relative z-[1] flex-1 overflow-y-auto pt-4 ${isMobile ? "" : "[scrollbar-width:none]"}`}
            >
              <div
                style={{
                  paddingLeft: CHAT_COLUMN_PADDING,
                  paddingRight: CHAT_COLUMN_PADDING,
                }}
              >
                <div className="chat-content-column">
                  {(hasOlder || loadingOlder) && (
                    <div
                      ref={olderHistorySentinelRef}
                      style={{ display: "flex", justifyContent: "center", padding: 8 }}
                    >
                      <Button
                        type="button"
                        disabled={loadingOlder}
                        onClick={() => void loadOlder()}
                        style={{
                          borderRadius: 7,
                          fontSize: scaledChatFont(11),
                          padding: "5px 10px",
                        }}
                      >
                        {loadingOlder
                          ? t("chatLoadingEarlier", "Loading earlier messages…")
                          : t("chatLoadEarlier", "Load earlier messages")}
                      </Button>
                    </div>
                  )}
                  <ExtensionStatusBar statuses={extensionStatuses} />
                  <ExtensionWidgets widgets={aboveEditorWidgets} />

                  {recentCompaction &&
                    onOpenHistory &&
                    messages.some((m, i) => i > 0 && m.role === "custom" && m.customType === "compaction") && (
                      <div
                        role="status"
                        style={{
                          padding: "10px 14px",
                          border: "1px solid var(--border)",
                          borderRadius: 8,
                          color: "var(--text-muted)",
                          fontSize: scaledChatFont(12),
                        }}
                      >
                        {t("modelCompactedHistory", "Earlier messages are in the summary below.")}{" "}
                        <Button
                          type="button"
                          variant="ghost"
                          style={{ color: "var(--accent)", textDecoration: "underline", padding: 0, minHeight: 0 }}
                          onClick={onOpenHistory}
                        >
                          {t("modelViewHistory", "View full history")}
                        </Button>
                      </div>
                    )}
                  <SessionMessageList
                    messages={messages}
                    retryInfo={retryInfo}
                    sessionId={session?.id ?? sessionDetail?.sessionId}
                    entryIds={entryIds}
                    agentRunning={agentRunning}
                    isStreaming={streamState.isStreaming}
                    isNew={isNew}
                    runningToolCallIds={runningToolCallIds}
                    liveDelegations={liveDelegations}
                    toolMessageIndex={toolMessageIndex}
                    modelNames={modelNames}
                    messageCwd={messageCwd}
                    forkingEntryId={forkingEntryId}
                    onOpenFile={onOpenFile}
                    onFork={handleFork}
                    onNavigate={handleNavigate}
                    onLoadDeferredContent={loadDeferredContent}
                    thinkingExpansionStore={thinkingExpansionStore}
                    processDetailsExpansionStore={processDetailsExpansionStore}
                    messageRenderKeys={messageRenderKeys}
                    assistantRenderParts={assistantRenderParts}
                    messageRefs={messageRefs}
                    pendingOutgoing={pendingOutgoing}
                    lastUserMsgRef={lastUserMsgRef}
                  />

                  {streamState.isStreaming && streamState.streamingMessage && (
                    <SessionProfiler id="MessageView">
                      <MessageView
                        message={streamState.streamingMessage as AgentMessage}
                        isStreaming
                        liveDelegations={liveDelegations}
                        modelNames={modelNames}
                        cwd={messageCwd}
                        onOpenFile={onOpenFile}
                        entryId="streaming"
                        thinkingExpansionStore={thinkingExpansionStore}
                      />
                    </SessionProfiler>
                  )}

                  {agentRunning && !streamState.streamingMessage && (
                    <div className="py-2 text-[13px] text-text-muted">
                      <span className="animate-[pulse_1.5s_infinite]">{phaseLabel(agentPhase, t)}</span>
                    </div>
                  )}

                  <div ref={liveContentEndRef} />

                  {agentRunning && <div data-run-spacer style={{ height: chatViewportHeight }} />}

                  {askSpacerHeight > 0 ? (
                    <div data-ask-spacer aria-hidden="true" style={{ height: askSpacerHeight }} />
                  ) : null}

                  <div ref={messagesEndRef} />
                </div>
              </div>
            </div>
            {isMobile ? null : (
              <SessionProfiler id="ChatMinimap">
                <ChatMinimap
                  messages={minimapMessages}
                  streamingMessage={minimapStreamingMessage}
                  scrollContainer={scrollContainerRef}
                  messageRefs={messageRefs}
                  historyTruncated={hasOlder}
                />
              </SessionProfiler>
            )}

            {/* Floating "scroll to bottom" badge: appears when the chat has
                scrolled away from the newest content. Clicking it snaps to the
                bottom and re-magnets the viewport so streaming thinking/tool
                output keeps the view attached until the user scrolls away. */}
            {isAwayFromBottom && (
              <Button
                type="button"
                className="chat-scroll-to-bottom"
                onClick={reattachAutoFollow}
                aria-label={t("scrollToBottom", "Scroll to bottom")}
                title={agentRunning ? t("jumpToLatest", "Jump to latest") : t("scrollToBottom", "Scroll to bottom")}
                style={{
                  bottom: 12,
                  right: isMobile ? 12 : CHAT_MINIMAP_WIDTH + 12,
                }}
              >
                <ChevronDown size={16} strokeWidth={1.8} aria-hidden="true" />
                {agentRunning && (
                  <StatusDot
                    size="sm"
                    color="accent"
                    className="chat-scroll-to-bottom-live-dot"
                    style={{ position: "absolute", top: 2, right: 2 }}
                  />
                )}
              </Button>
            )}
          </div>
        </>
      )}

      <div
        ref={askDockRef}
        className="chat-input-transition-dock relative z-[2] w-full flex-shrink-0 self-center"
        data-position={isEmptyNew ? "welcome" : "conversation"}
      >
        {!isEmptyNew && belowEditorWidgets.length > 0 && (
          <div
            style={{
              padding: `0 ${CHAT_COLUMN_PADDING}px`,
              paddingRight: isMobile ? CHAT_COLUMN_PADDING : CHAT_INPUT_RIGHT_PADDING,
            }}
          >
            <div className="chat-content-column">
              <ExtensionWidgets widgets={belowEditorWidgets} />
            </div>
          </div>
        )}
        {/*
          The panel owns the composer's slot instead of displacing it: the
          composer keeps its space (visibility, not display, so nothing above
          reflows) but goes inert while the question is open.
        */}
        <div style={askPanelRequest ? { visibility: "hidden" } : undefined} inert={askPanelRequest ? true : undefined}>
          <div
            style={{
              padding: `0 ${CHAT_COLUMN_PADDING}px`,
              paddingRight: isMobile ? CHAT_COLUMN_PADDING : CHAT_INPUT_RIGHT_PADDING,
            }}
          >
            <div className="chat-content-column">
              <SessionWriterBar state={writerState} hostLabel={writerHostLabel} />
            </div>
          </div>
          {chatInputElement}
        </div>
        {askPanelRequest ? (
          <AskUserPanel
            request={askPanelRequest}
            onRespond={respondToExtensionUi}
            onHeightChange={handleAskPanelHeight}
            style={{
              padding: `0 ${CHAT_COLUMN_PADDING}px 12px`,
              paddingRight: isMobile ? CHAT_COLUMN_PADDING : CHAT_INPUT_RIGHT_PADDING,
            }}
          />
        ) : null}
      </div>

      <div className="chat-input-bottom-spacer" data-expanded={isEmptyNew ? "true" : "false"} aria-hidden="true" />
      <MultiAgentModal
        open={multiAgentModalOpen}
        onClose={() => setMultiAgentModalOpen(false)}
        config={
          multiAgentState ?? {
            enabled: false,
            askPolicy: "relay",
            autoRework: true,
            maxReworkRounds: DEFAULT_MAX_REWORK_ROUNDS,
          }
        }
        currentModel={displayModelValue}
        models={modelList}
        onSave={setMultiAgentConfig}
        onManageModels={() => {
          setMultiAgentModalOpen(false);
          window.dispatchEvent(new CustomEvent("pi-desktop:open-models-settings"));
        }}
      />
      {confirmDialog}
    </div>
  );
}

function ExtensionWidgets({ widgets }: { widgets: Array<{ key: string; lines: string[] }> }) {
  if (widgets.length === 0) return null;
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 8, marginBottom: 10 }}>
      {widgets.map((widget) => (
        <div
          key={widget.key}
          style={{
            border: "1px solid var(--border)",
            borderRadius: 7,
            background: "var(--bg-panel)",
            overflow: "hidden",
          }}
        >
          <div
            style={{
              padding: "5px 9px",
              borderBottom: "1px solid var(--border)",
              color: "var(--text-dim)",
              fontSize: scaledChatFont(11),
              fontFamily: "var(--font-mono)",
            }}
          >
            {widget.key}
          </div>
          <pre
            style={{
              margin: 0,
              padding: "8px 9px",
              color: "var(--text-muted)",
              fontSize: scaledChatFont(12),
              lineHeight: 1.5,
              whiteSpace: "pre-wrap",
              wordBreak: "break-word",
              fontFamily: "var(--font-mono)",
            }}
          >
            {widget.lines.join("\n")}
          </pre>
        </div>
      ))}
    </div>
  );
}

function NoticeShelf({
  notices,
  floating = false,
  align = "left",
}: {
  notices: NoticeItem[];
  floating?: boolean;
  align?: "left" | "right";
}) {
  if (notices.length === 0) return null;
  return (
    <div
      style={{
        display: "flex",
        flexDirection: "column",
        alignItems: align === "right" ? "flex-end" : "stretch",
        marginBottom: floating ? 0 : 10,
      }}
    >
      {notices.map((notice, index) => {
        const color =
          notice.type === "error"
            ? "var(--danger)"
            : notice.type === "warning"
              ? "var(--warning)"
              : notice.type === "success"
                ? "var(--success)"
                : "var(--accent)";
        return (
          <div
            key={notice.id}
            className="notice-shelf-item"
            style={{
              display: "flex",
              alignItems: "center",
              gap: 10,
              minHeight: 60,
              marginBottom: index === notices.length - 1 ? 0 : 6,
              overflow: "hidden",
              borderRadius: 14,
              border: "1px solid color-mix(in srgb, var(--border) 70%, transparent)",
              background: "var(--bg)",
              color: "var(--text-muted)",
              width: "fit-content",
              maxWidth: "min(100%, 620px)",
              boxShadow: floating
                ? "0 1px 2px rgba(15,23,42,0.05), 0 10px 28px -14px rgba(15,23,42,0.24)"
                : "0 1px 2px rgba(15,23,42,0.04), 0 8px 24px -12px rgba(15,23,42,0.10)",
              fontSize: 18,
              lineHeight: 1.45,
              transformOrigin: "top center",
              animation: notice.exiting
                ? "notice-shelf-out 0.18s ease-in forwards"
                : "notice-shelf-in 0.18s ease-out both",
              padding: "0 12px",
            }}
          >
            <StatusDot size="sm" color={color} />
            <span
              style={{
                padding: "14px 0",
                minWidth: 0,
                maxWidth: "100%",
                overflowWrap: "anywhere",
                whiteSpace: "pre-wrap",
              }}
            >
              {notice.message}
            </span>
          </div>
        );
      })}
    </div>
  );
}

type ExtensionCustomRequest = Extract<ExtensionUiRequest, { method: "custom" }>;

function toTerminalKeyData(e: KeyboardEvent): string | null {
  if (e.ctrlKey && !e.metaKey && !e.altKey && e.key.length === 1) {
    const ch = e.key.toLowerCase();
    if (ch >= "a" && ch <= "z") {
      return String.fromCharCode(ch.charCodeAt(0) - 96);
    }
  }

  switch (e.key) {
    case "ArrowUp":
      return "\x1b[A";
    case "ArrowDown":
      return "\x1b[B";
    case "ArrowRight":
      return "\x1b[C";
    case "ArrowLeft":
      return "\x1b[D";
    case "Enter":
      return "\r";
    case "Escape":
      return "\x1b";
    case "Backspace":
      return "\x7f";
    case "Tab":
      return "\t";
    case " ":
      return " ";
    default:
      if (!e.ctrlKey && !e.metaKey && !e.altKey && e.key.length === 1) return e.key;
      return null;
  }
}

function renderAnsiLine(line: string, keyPrefix: string): ReactNode[] {
  return parseAnsiLine(line).map((segment, index) =>
    Object.keys(segment.style).length > 0 ? (
      <span key={`${keyPrefix}-${index}`} style={segment.style}>
        {segment.text}
      </span>
    ) : (
      segment.text
    ),
  );
}

function ExtensionCustomPanel({
  request,
  onInput,
}: {
  request: ExtensionCustomRequest;
  onInput: (request: ExtensionCustomRequest, data: string) => void;
}) {
  const { t } = useI18n();
  const panelRef = useRef<HTMLDivElement>(null);
  const displayLines = normalizeCustomPanelLines(request.lines);

  useEffect(() => {
    panelRef.current?.focus();
  }, [request.id]);

  return (
    <div
      style={{
        position: "absolute",
        inset: 0,
        zIndex: 95,
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        padding: 20,
        background: "rgba(0,0,0,0.18)",
      }}
    >
      <div
        ref={panelRef}
        tabIndex={0}
        role="dialog"
        aria-modal="true"
        onKeyDown={(e) => {
          const data = toTerminalKeyData(e);
          if (!data) return;
          e.preventDefault();
          e.stopPropagation();
          onInput(request, data);
        }}
        style={{
          width: "min(920px, 100%)",
          maxHeight: "min(760px, calc(100vh - 40px))",
          border: "1px solid var(--border)",
          borderRadius: 8,
          background: "var(--bg)",
          boxShadow: "0 20px 60px rgba(0,0,0,0.28)",
          overflow: "hidden",
          outline: "none",
        }}
      >
        <div
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 12,
            padding: "10px 12px",
            borderBottom: "1px solid var(--border)",
          }}
        >
          <div style={{ color: "var(--text)", fontSize: scaledChatFont(13), fontWeight: 650 }}>
            {t("chatExtensionPanel", "Extension panel")}
          </div>
          <Button
            onClick={() => onInput(request, "\x03")}
            style={{
              padding: "5px 9px",
              borderRadius: 6,
              fontSize: scaledChatFont(12),
            }}
          >
            Close
          </Button>
        </div>
        <pre
          style={{
            margin: 0,
            padding: 14,
            maxHeight: "calc(min(760px, 100vh - 40px) - 48px)",
            overflow: "auto",
            background: "var(--bg-panel)",
            color: "var(--text)",
            fontFamily: "var(--font-mono)",
            fontSize: scaledChatFont(13),
            lineHeight: 1.45,
            whiteSpace: "pre",
          }}
        >
          {(displayLines.length ? displayLines : [""]).map((line, index, allLines) => (
            <Fragment key={index}>
              {renderAnsiLine(line, `line-${index}`)}
              {index < allLines.length - 1 ? "\n" : null}
            </Fragment>
          ))}
        </pre>
      </div>
    </div>
  );
}
