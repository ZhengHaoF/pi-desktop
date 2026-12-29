import { useNativeEditorSelection } from "@/hooks/useNativeEditorSelection";
import { RetryStatus } from "./composer/RetryStatus";
import { ComposerToolbar, type ComposerToolbarOptions } from "./composer/ComposerToolbar";
import { useComposerDraft } from "@/hooks/useComposerDraft";
import { getLiveTokenRate, subscribeLiveTokenRate } from "@/lib/live-token-rate";
import { useComposerSubmission, type ComposerActions } from "@/hooks/useComposerSubmission";
import React, {
  useRef,
  useState,
  useCallback,
  useEffect,
  useImperativeHandle,
  useSyncExternalStore,
  forwardRef,
  KeyboardEvent,
} from "react";
import { scaledChatFont } from "@/lib/chat-appearance";
import type { CompactResultInfo, QueuedMessages, SlashCommandInfo } from "@/hooks/useAgentSession";
import {
  buildAtInsertText,
  activePathQuery,
  type DirectoryCompletion,
  type AtQueryMatch,
  type FileIndexEntry,
} from "@/lib/file-fuzzy";
import { useFileSuggestions } from "@/hooks/useFileSuggestions";
import { FolderIcon, getFileIcon } from "./FileIcons";
import { ArrowRight, ArrowUp, Check, CornerUpLeft, File, FileText, Sparkles, Terminal, X } from "lucide-react";
import { useIsMobile } from "@/hooks/useIsMobile";
import { useI18n } from "@/i18n";
import type { SessionRetryInfo } from "@contract/types";
import type { EditorDraft } from "@shared/extension-editor";
import type { ComposerEditorHandle } from "@/hooks/useExtensionEditor";
import { localFilePathKey, splitLocalFileReferenceMarkdown } from "@/lib/file-url";
import { Button } from "@/components/ui/Button";
import { EnlargableImage } from "./ImageLightbox";

export type { AttachedImage } from "@/hooks/useComposerDraft";

interface Props extends ComposerActions, ComposerToolbarOptions {
  onEditorDraftChange?: (draft: EditorDraft, attach?: boolean) => void;
  compactResult?: CompactResultInfo | null;
  retryInfo?: SessionRetryInfo | null;
  queuedMessages?: QueuedMessages | null;
  onRecallQueue?: () => void;
  slashCommands?: SlashCommandInfo[];
  slashCommandsLoading?: boolean;
  onLoadSlashCommands?: () => Promise<SlashCommandInfo[]> | SlashCommandInfo[];
  draftKey?: string;
  /** Explicit temporary owner to carry forward when this view receives its real session ID. */
  draftPromotionFrom?: string;
  /** Session working directory — enables the @ file autocomplete menu */
  cwd?: string | null;
  /** Multi-folder project roots covered by the @ file autocomplete */
  projectRoots?: import("../../contract/project-types").ProjectRoot[];
  /** A peer holds the shared-session writer lease: block sending until takeover. */
  sendBlocked?: boolean;
  /** Session lifetime usage for the composer footer; undefined until stats exist. */
  usageTokensTotal?: number;
  usageCost?: number;
}

export interface ChatInputHandle extends ComposerEditorHandle {
  insertText: (text: string) => void;
  hasUnsentDraft(): boolean;
  prependText: (text: string) => void;
  restoreImages?: (images: ReadonlyArray<{ data: string; mimeType: string }>) => void;
  addFiles: (files: File[]) => void;
}

const COMPOSITION_END_ENTER_GRACE_MS = 100;
const SLASH_COMMAND_COLLATOR = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

function formatTokenCount(tokens: number): string {
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(1)}M`;
  if (tokens >= 1_000) return `${Math.round(tokens / 1_000)}k`;
  return tokens.toLocaleString();
}

/** Canonical drafts keep a leading "/command " prefix; the composer renders it as a chip and edits only the text after it. */
const LEADING_SLASH_PREFIX_RE = /^\/[^\s/]+[ \t]+/;

function leadingSlashPrefix(text: string): string {
  const match = LEADING_SLASH_PREFIX_RE.exec(text);
  return match ? match[0] : "";
}

type SlashCommandPaletteItem =
  | SlashCommandInfo
  | {
      name: string;
      description: string;
      source: "builtin";
    };

type SlashCommandSource = SlashCommandPaletteItem["source"];

type SlashDescriptionT = (key: string, fallback: string) => string;

/** Built-in commands carry no literal description: i18n supplies the visible text. */
const BUILTIN_SLASH_COMMANDS: Array<{ name: string; source: "builtin" }> = [
  { name: "compact", source: "builtin" },
  { name: "reload", source: "builtin" },
  { name: "name", source: "builtin" },
  { name: "session", source: "builtin" },
  { name: "copy", source: "builtin" },
];

function builtinSlashDescription(name: string, t: SlashDescriptionT): string {
  if (name === "compact") return t("slashCommandCompact", "Compress context, optionally with instructions");
  if (name === "reload") return t("slashCommandReload", "Reload extensions, skills, prompts, and tools");
  if (name === "name") return t("slashCommandName", "Set the session display name");
  if (name === "session") return t("slashCommandSession", "Show session message, token, and cost stats");
  return t("slashCommandCopy", "Copy the last assistant message");
}

/** Host extensions shipped with Desktop are internal: translate them too. */
function internalSlashDescription(source: SlashCommandSource, name: string, t: SlashDescriptionT): string | null {
  if (source !== "extension") return null;
  if (name === "goal") return t("slashCommandGoal", "Work toward a goal with acceptance criteria until verified");
  if (name === "mcp") return t("slashCommandMcp", "Manage MCP servers in Desktop Settings");
  if (name === "delegate") return t("slashCommandDelegate", "Configure Multi-Agent Mode (Lead AI + Worker AI)");
  return null;
}

function slashSourceGroupLabel(source: SlashCommandSource, t: SlashDescriptionT): string {
  if (source === "builtin") return t("slashGroupBuiltin", "Built-in");
  if (source === "extension") return t("slashGroupExtension", "Extensions");
  if (source === "prompt") return t("slashGroupPrompt", "Prompts");
  return t("slashGroupSkill", "Skills");
}

const SLASH_SOURCES: SlashCommandSource[] = ["builtin", "extension", "prompt", "skill"];

const SLASH_SOURCE_ORDER: Record<SlashCommandSource, number> = {
  builtin: 0,
  extension: 1,
  prompt: 2,
  skill: 3,
};

function slashMatchRank(command: SlashCommandPaletteItem, query: string): number {
  const name = command.name.toLowerCase();
  const description = command.description?.toLowerCase() ?? "";
  if (name === query) return 0;
  if (name.startsWith(query)) return 1;
  if (name.includes(query)) return 2;
  if (description.includes(query)) return 3;
  return 4;
}

function QueuedMessageRow({
  kind,
  text,
  imageCount = 0,
}: {
  kind: "steer" | "follow-up";
  text: string;
  imageCount?: number;
}) {
  const { t } = useI18n();
  const segments = splitLocalFileReferenceMarkdown(text);
  const imageBadge =
    imageCount > 0
      ? imageCount === 1
        ? t("queuedSingleImageBadge", "1 image")
        : t("composerPendingImagesOnly", "{count} images").replace("{count}", String(imageCount))
      : null;
  const rowTitle = imageBadge && text ? `${imageBadge} · ${text}` : imageBadge || text;
  return (
    <div
      title={rowTitle}
      style={{
        display: "flex",
        alignItems: "center",
        gap: 8,
        padding: "3px 10px",
        fontSize: scaledChatFont(12),
        color: "var(--text-muted)",
        minWidth: 0,
      }}
    >
      <span
        style={{
          flexShrink: 0,
          fontSize: scaledChatFont(10),
          fontFamily: "var(--font-mono)",
          padding: "1px 7px",
          borderRadius: 999,
          border: `1px solid ${kind === "steer" ? "color-mix(in srgb, var(--accent) 45%, transparent)" : "var(--border)"}`,
          color: kind === "steer" ? "var(--accent)" : "var(--text-dim)",
        }}
      >
        {kind === "steer" ? t("steer", "Steer") : t("followUp", "Follow-up")}
      </span>
      {imageBadge && (
        <span
          style={{
            flexShrink: 0,
            display: "inline-flex",
            alignItems: "center",
            padding: "0 6px",
            borderRadius: 4,
            border: "1px solid var(--border)",
            background: "var(--bg-subtle)",
            color: "var(--text)",
            fontSize: scaledChatFont(11),
          }}
        >
          {imageBadge}
        </span>
      )}
      <span style={{ minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
        {segments.map((seg, i) =>
          seg.file === null ? (
            <span key={i}>{seg.text}</span>
          ) : (
            <span
              key={i}
              style={{
                display: "inline-flex",
                alignItems: "center",
                padding: "0 6px",
                margin: "0 2px",
                borderRadius: 4,
                border: "1px solid var(--border)",
                background: "var(--bg-subtle)",
                color: "var(--text)",
                fontSize: scaledChatFont(11),
                verticalAlign: "baseline",
              }}
            >
              {seg.text}
            </span>
          ),
        )}
      </span>
    </div>
  );
}

const ChatInputComponent = forwardRef<ChatInputHandle, Props>(function ChatInput(
  {
    onSend,
    onSteer,
    onFollowUp,
    isStreaming,
    compactResult,
    retryInfo,
    onEditorDraftChange,
    queuedMessages,
    onRecallQueue,
    slashCommands,
    slashCommandsLoading,
    onLoadSlashCommands,
    onBuiltinCommand,
    onAudioUnlock,
    onPromptWithStreamingBehavior,
    draftKey,
    draftPromotionFrom,
    cwd,
    projectRoots,
    sendBlocked,
    usageTokensTotal,
    usageCost,
    ...toolbarOptions
  }: Props,
  ref,
) {
  const isMobile = useIsMobile();
  const { t, language } = useI18n();
  const [slashMenuOpen, setSlashMenuOpen] = useState(false);
  const [slashActiveIndex, setSlashActiveIndex] = useState(0);
  const [atQuery, setAtQuery] = useState<AtQueryMatch | null>(null);
  const [atMenuOpen, setAtMenuOpen] = useState(false);
  const [atActiveIndex, setAtActiveIndex] = useState(0);
  const liveTps = useSyncExternalStore(subscribeLiveTokenRate, getLiveTokenRate, getLiveTokenRate);

  const modeId = React.useId();
  const modeDescription =
    isStreaming && (onSteer || onFollowUp)
      ? t("steerOrQueue", "Agent running… Enter queues a follow-up, Steer injects now")
      : isStreaming
        ? t("agentRunning", "Agent is running…")
        : t("messagePlaceholder", "Message… Type / for commands, @ for files");
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const openAttachmentPicker = useCallback(() => fileInputRef.current?.click(), []);
  const isComposingRef = useRef(false);
  const lastCompositionEndAtRef = useRef(0);
  const slashCommandsRequestedRef = useRef(false);
  const slashItemRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const atItemRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const directoryCompletion = useRef<DirectoryCompletion | undefined>(undefined);
  const resetAtQuery = useCallback(() => {
    directoryCompletion.current = undefined;
    setAtQuery(null);
  }, []);
  const draft = useComposerDraft({ draftKey, draftPromotionFrom, cwd, onReplace: resetAtQuery });
  const {
    value,
    setValue,
    getText,
    attachedImages,
    attachedFiles,
    fileInspectionByPath,
    imageAttachNotice,
    setImageAttachNotice,
    submissionNotice,
    setSubmissionNotice,
    processFiles,
    removeImage,
    removeFile,
    restoreImages,
    clearDraft,
  } = draft;
  const getEditorDraft = useCallback((): EditorDraft => {
    const ta = textareaRef.current;
    const canonical = getText();
    if (!ta) return { text: canonical, start: canonical.length, end: canonical.length };
    // The textarea shows the draft without its "/command " chip prefix; editor
    // snapshots always carry the full canonical text and caret offsets.
    const prefixLength = leadingSlashPrefix(canonical).length;
    const text = canonical.slice(0, prefixLength) + ta.value;
    return {
      text,
      start: prefixLength + (ta.selectionStart ?? ta.value.length),
      end: prefixLength + (ta.selectionEnd ?? ta.value.length),
    };
  }, [getText]);
  const publishEditorDraft = useCallback(
    () => onEditorDraftChange?.(getEditorDraft()),
    [getEditorDraft, onEditorDraftChange],
  );
  useNativeEditorSelection(textareaRef, publishEditorDraft);
  useEffect(() => onEditorDraftChange?.(getEditorDraft(), true), [getEditorDraft, onEditorDraftChange]);
  useEffect(publishEditorDraft, [publishEditorDraft, value]);
  const clearInput = useCallback(() => {
    clearDraft();
    onEditorDraftChange?.({ text: "", start: 0, end: 0 });
    resetAtQuery();
    if (textareaRef.current) {
      textareaRef.current.value = "";
      textareaRef.current.style.height = "auto";
    }
  }, [clearDraft, onEditorDraftChange, resetAtQuery]);

  const textOnly =
    !!toolbarOptions.model &&
    toolbarOptions.modelImageInputs?.[`${toolbarOptions.model.provider}:${toolbarOptions.model.modelId}`] === "text";
  const canSend =
    !(textOnly && attachedImages.length) && !!(value.trim() || attachedImages.length || attachedFiles.length);
  const { handleSend, sendQueued } = useComposerSubmission({
    textOnly,
    draft,
    clearInput,
    isStreaming,
    onSend,
    onSteer,
    onFollowUp,
    onPromptWithStreamingBehavior,
    onBuiltinCommand,
    onAudioUnlock,
  });

  // The primary send action (button and Enter): while streaming it queues as
  // a follow-up by default — immediate injection is the explicit Steer pill.
  // Falls back to steer when no follow-up path exists so a queued message is
  // never silently dropped by sendQueued.
  const handlePrimarySend = useCallback(() => {
    if (isStreaming && (onSteer || onFollowUp)) {
      void sendQueued(onFollowUp ? "followup" : "steer");
    } else {
      void handleSend();
    }
  }, [handleSend, isStreaming, onFollowUp, onSteer, sendQueued]);

  useImperativeHandle(ref, () => ({
    getEditorDraft,
    applyEditorDraft(snapshot) {
      setValue(snapshot.text);
      setAtQuery(null);
      const ta = textareaRef.current;
      if (ta) {
        // Back-to-back extension edits can arrive before React commits the controlled value.
        // The textarea displays the text after any leading "/command " chip prefix.
        const prefixLength = leadingSlashPrefix(snapshot.text).length;
        const display = snapshot.text.slice(prefixLength);
        ta.value = display;
        const clamp = (pos: number) => Math.min(Math.max(0, pos - prefixLength), display.length);
        ta.setSelectionRange(clamp(snapshot.start), clamp(snapshot.end));
      }
    },
    hasUnsentDraft() {
      return !!getText() || attachedImages.length > 0 || attachedFiles.length > 0;
    },
    prependText(text: string) {
      if (!text.trim()) return;
      const ta = textareaRef.current;
      const current = getText();
      // Mirrors the TUI's queue restore: queued text first, then whatever
      // the user already typed, separated by a blank line.
      const combined = [text, current].filter((t) => t.trim()).join("\n\n");
      setValue(combined);
      setAtQuery(null);
      requestAnimationFrame(() => {
        if (!ta) return;
        ta.focus();
        const displayLength = combined.length - leadingSlashPrefix(combined).length;
        ta.setSelectionRange(displayLength, displayLength);
        ta.style.height = "auto";
        ta.style.height = `${Math.min(ta.scrollHeight, 200)}px`;
      });
    },
    restoreImages(images: ReadonlyArray<{ data: string; mimeType: string }>) {
      restoreImages(images);
    },
    insertText(text: string) {
      const ta = textareaRef.current;
      if (!ta) {
        setValue((v) => v + (v.trim() && !v.endsWith(" ") ? " " : "") + text);
        return;
      }
      // ta.value/selection are in display coordinates (after any chip prefix).
      const start = ta.selectionStart ?? ta.value.length;
      const end = ta.selectionEnd ?? ta.value.length;
      const before = ta.value.slice(0, start);
      const after = ta.value.slice(end);
      const sep = before.length > 0 && !before.endsWith(" ") ? " " : "";
      const newVal = before + sep + text + after;
      setValue(leadingSlashPrefix(getText()) + newVal);
      setAtQuery(null);
      requestAnimationFrame(() => {
        if (!ta) return;
        const pos = start + sep.length + text.length;
        ta.setSelectionRange(pos, pos);
        ta.focus();
        ta.style.height = "auto";
        ta.style.height = `${Math.min(ta.scrollHeight, 200)}px`;
      });
    },
    addFiles(files: File[]) {
      void processFiles(files);
    },
  }));

  useEffect(() => {
    const ta = textareaRef.current;
    if (!ta) return;
    ta.style.height = "auto";
    if (value) ta.style.height = `${Math.min(ta.scrollHeight, 200)}px`;
  }, [value]);

  const slashQuery = value.startsWith("/") && !/\s/.test(value.slice(1)) ? value.slice(1).toLowerCase() : null;

  const localizedSlashCommands: SlashCommandPaletteItem[] = [
    ...(isStreaming
      ? []
      : BUILTIN_SLASH_COMMANDS.map((command) => ({
          ...command,
          description: builtinSlashDescription(command.name, t),
        }))),
    ...(slashCommands ?? []).map((command) => {
      const localized = internalSlashDescription(command.source, command.name, t);
      return localized === null ? command : { ...command, description: localized };
    }),
  ];

  const filteredSlashCommands = (() => {
    if (slashQuery === null) return [];
    return [...localizedSlashCommands]
      .filter((command) => {
        const name = command.name.toLowerCase();
        const description = command.description?.toLowerCase() ?? "";
        return name.includes(slashQuery) || description.includes(slashQuery);
      })
      .sort((a, b) => {
        const rankDelta = slashMatchRank(a, slashQuery) - slashMatchRank(b, slashQuery);
        if (rankDelta !== 0) return rankDelta;
        return (
          SLASH_SOURCE_ORDER[a.source] - SLASH_SOURCE_ORDER[b.source] || SLASH_COMMAND_COLLATOR.compare(a.name, b.name)
        );
      });
  })();

  const groupedSlashCommands = (() => {
    const groups = new Map<
      SlashCommandSource,
      { source: SlashCommandSource; items: { command: SlashCommandPaletteItem; index: number }[] }
    >();
    for (const source of SLASH_SOURCES) {
      groups.set(source, { source, items: [] });
    }
    filteredSlashCommands.forEach((command, index) => {
      groups.get(command.source)?.items.push({ command, index });
    });
    return SLASH_SOURCES.map((source) => groups.get(source)!).filter((group) => group.items.length > 0);
  })();

  const slashCommandCountLabel =
    filteredSlashCommands.length === 1
      ? slashQuery
        ? t("oneMatch", "1 match")
        : t("oneCommand", "1 command")
      : slashQuery
        ? t("matchCount", "{count} matches").replace("{count}", String(filteredSlashCommands.length))
        : t("commandCount", "{count} commands").replace("{count}", String(filteredSlashCommands.length));
  const hasInputText = Boolean(value.trim());
  const canQueueStreamingMessage = hasInputText || attachedFiles.length > 0 || attachedImages.length > 0;

  // A leading "/command " renders as a removable chip above the textarea; the
  // draft value stays canonical ("/command rest") so submission, persisted
  // drafts and editor snapshots are unchanged. The textarea edits only the
  // text after the prefix, and every handler translates between the two.
  const slashPrefix = leadingSlashPrefix(value);
  const slashChipName = slashPrefix ? slashPrefix.trim().slice(1) : null;
  const displayValue = slashPrefix ? value.slice(slashPrefix.length) : value;
  const slashChipCommand = slashChipName
    ? localizedSlashCommands.find((command) => command.name === slashChipName)
    : undefined;

  // Footer right segment: live stream rate while generating, otherwise the
  // session's cumulative cost/tokens (hidden on mobile to keep the line short).
  const footerUsageText = (() => {
    if (isStreaming && liveTps !== null) return `${liveTps.toFixed(1)} t/s`;
    if (isMobile) return null;
    const parts: string[] = [];
    if (usageCost && usageCost > 0) parts.push(`$${usageCost.toFixed(4)}`);
    if (usageTokensTotal && usageTokensTotal > 0)
      parts.push(`${formatTokenCount(usageTokensTotal)} ${t("tokens", "tokens")}`);
    return parts.length > 0 ? parts.join(" · ") : null;
  })();

  const updateAtQuery = useCallback(
    (text: string, cursor: number | null) => {
      if (!cwd) {
        resetAtQuery();
        return;
      }
      const pos = cursor ?? text.length;
      const fragment = text.slice(0, pos);
      const next = activePathQuery(fragment, directoryCompletion.current);
      if (
        !next ||
        (directoryCompletion.current &&
          !fragment.startsWith(directoryCompletion.current.before + directoryCompletion.current.prefix))
      )
        directoryCompletion.current = undefined;
      setAtQuery(next);
    },
    [cwd, resetAtQuery],
  );

  const {
    tokenKey: atTokenKey,
    state: activeSuggestionState,
    matches: atMatches,
  } = useFileSuggestions(cwd, atQuery, projectRoots);

  // A changed token reopens the menu; Escape closes it until the next edit.
  useEffect(() => {
    if (atTokenKey === null) {
      setAtMenuOpen(false);
      setAtActiveIndex(0);
      return;
    }
    setAtMenuOpen(true);
    setAtActiveIndex(0);
  }, [atTokenKey]);

  const applyAtCompletion = useCallback(
    (entry: FileIndexEntry) => {
      if (!atQuery) return;
      const ta = textareaRef.current;
      // atQuery offsets and the caret are in display coordinates (after any chip prefix).
      const cursor = ta?.selectionStart ?? displayValue.length;
      const current = activePathQuery(displayValue.slice(0, cursor), directoryCompletion.current);
      if (
        (ta && ta.value !== displayValue) ||
        !current ||
        current.start !== atQuery.start ||
        current.query !== atQuery.query ||
        current.quoted !== atQuery.quoted
      )
        return;
      const before = displayValue.slice(0, atQuery.start);
      let after = displayValue.slice(cursor);
      // Completing inside a quoted token (@"my dir/… with the caret before the
      // closing quote): the replacement carries its own closing quote, so drop
      // the old one right after the caret (mirrors the TUI's applyCompletion).
      if (atQuery.quoted && after.startsWith('"')) {
        after = after.slice(1);
      }
      const insert = buildAtInsertText(entry.path, entry.isDir, atQuery.quoted);
      const displayNewValue = before + insert.text + after;
      const newPos = before.length + insert.cursorOffset;
      setValue(slashPrefix + displayNewValue);
      // setValue alone does not fire onChange — re-derive the token here. Files
      // end with a space (token closes, menu hides); directories end with "/"
      // before the caret (token stays open for drill-down into the directory).
      directoryCompletion.current = entry.isDir
        ? { before, prefix: insert.text.slice(0, insert.cursorOffset), quoted: insert.text.startsWith('"') }
        : undefined;
      setAtQuery(activePathQuery(displayNewValue.slice(0, newPos), directoryCompletion.current));
      requestAnimationFrame(() => {
        const el = textareaRef.current;
        if (!el) return;
        el.focus();
        el.setSelectionRange(newPos, newPos);
        el.style.height = "auto";
        el.style.height = `${Math.min(el.scrollHeight, 200)}px`;
      });
    },
    [atQuery, setValue, slashPrefix, displayValue],
  );

  useEffect(() => {
    if (atActiveIndex >= atMatches.length) {
      setAtActiveIndex(Math.max(0, atMatches.length - 1));
    }
  }, [atMatches.length, atActiveIndex]);

  useEffect(() => {
    atItemRefs.current.length = atMatches.length;
  }, [atMatches.length]);

  useEffect(() => {
    if (!atMenuOpen) return;
    atItemRefs.current[atActiveIndex]?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [atActiveIndex, atMenuOpen]);

  const applySlashCommand = useCallback(
    (command: SlashCommandPaletteItem) => {
      const nextValue = `/${command.name} `;
      setValue(nextValue);
      setSlashMenuOpen(false);
      setSlashActiveIndex(0);
      requestAnimationFrame(() => {
        const ta = textareaRef.current;
        if (!ta) return;
        ta.focus();
        // The applied "/command " becomes a chip; the textarea starts empty.
        ta.setSelectionRange(0, 0);
        ta.style.height = "auto";
        ta.style.height = `${Math.min(ta.scrollHeight, 200)}px`;
      });
    },
    [setValue],
  );

  const removeSlashChip = useCallback(() => {
    setValue((v) => v.slice(leadingSlashPrefix(v).length));
    setAtQuery(null);
    requestAnimationFrame(() => {
      const ta = textareaRef.current;
      if (!ta) return;
      ta.focus();
      ta.setSelectionRange(0, 0);
    });
  }, [setValue]);

  const handleKeyDown = useCallback(
    (e: KeyboardEvent<HTMLTextAreaElement>) => {
      const nativeEvent = e.nativeEvent;
      const recentlyComposed = Date.now() - lastCompositionEndAtRef.current < COMPOSITION_END_ENTER_GRACE_MS;
      const isComposing = isComposingRef.current || nativeEvent.isComposing || nativeEvent.keyCode === 229;

      if (e.key === "Enter" && !e.shiftKey && (isComposing || recentlyComposed)) {
        if (recentlyComposed) e.preventDefault();
        return;
      }

      // Backspace at the start of the text removes the whole slash chip.
      if (
        e.key === "Backspace" &&
        !isComposing &&
        slashPrefix &&
        e.currentTarget.selectionStart === 0 &&
        e.currentTarget.selectionEnd === 0
      ) {
        e.preventDefault();
        removeSlashChip();
        return;
      }

      if (slashMenuOpen && slashQuery !== null) {
        if (e.key === "ArrowDown") {
          e.preventDefault();
          setSlashActiveIndex((index) => Math.min(Math.max(0, filteredSlashCommands.length - 1), index + 1));
          return;
        }
        if (e.key === "ArrowUp") {
          e.preventDefault();
          setSlashActiveIndex((index) => Math.max(0, index - 1));
          return;
        }
        if (e.key === "Escape") {
          e.preventDefault();
          setSlashMenuOpen(false);
          return;
        }
        if ((e.key === "Tab" || (e.key === "Enter" && !e.shiftKey)) && filteredSlashCommands[slashActiveIndex]) {
          e.preventDefault();
          applySlashCommand(filteredSlashCommands[slashActiveIndex]);
          return;
        }
      }

      // @ file menu — skip while composing so IME candidate navigation
      // (arrows/Enter/Tab) is never intercepted.
      if (atMenuOpen && atQuery !== null && !isComposing) {
        if (e.key === "ArrowDown") {
          e.preventDefault();
          setAtActiveIndex((i) => Math.min(Math.max(0, atMatches.length - 1), i + 1));
          return;
        }
        if (e.key === "ArrowUp") {
          e.preventDefault();
          setAtActiveIndex((i) => Math.max(0, i - 1));
          return;
        }
        if (e.key === "Escape") {
          e.preventDefault();
          setAtMenuOpen(false);
          return;
        }
        if ((e.key === "Tab" || (e.key === "Enter" && !e.shiftKey)) && atMatches[atActiveIndex]) {
          e.preventDefault();
          applyAtCompletion(atMatches[atActiveIndex]);
          return;
        }
      }

      if (e.key === "Enter" && !e.shiftKey) {
        e.preventDefault();
        handlePrimarySend();
      }
    },
    [
      slashMenuOpen,
      slashQuery,
      filteredSlashCommands,
      slashActiveIndex,
      applySlashCommand,
      removeSlashChip,
      slashPrefix,
      handlePrimarySend,
      atMenuOpen,
      atQuery,
      atMatches,
      atActiveIndex,
      applyAtCompletion,
    ],
  );

  const handleInput = useCallback(() => {
    const ta = textareaRef.current;
    if (!ta) return;
    ta.style.height = "auto";
    ta.style.height = `${Math.min(ta.scrollHeight, 200)}px`;
  }, []);

  const handlePaste = useCallback(
    (e: React.ClipboardEvent) => {
      const items = Array.from(e.clipboardData?.items ?? []);
      const fileItems = items.filter((item) => item.kind === "file");
      if (!fileItems.length) return;
      e.preventDefault();
      const files = fileItems.map((item) => item.getAsFile()).filter((f): f is File => f !== null);
      void processFiles(files);
    },
    [processFiles],
  );

  useEffect(() => {
    if (slashQuery === null) {
      setSlashMenuOpen(false);
      setSlashActiveIndex(0);
      slashCommandsRequestedRef.current = false;
      return;
    }
    setSlashMenuOpen(true);
    setSlashActiveIndex(0);
    if (!slashCommandsRequestedRef.current && onLoadSlashCommands) {
      slashCommandsRequestedRef.current = true;
      Promise.resolve(onLoadSlashCommands()).catch(() => {
        slashCommandsRequestedRef.current = false;
      });
    }
  }, [slashQuery, onLoadSlashCommands]);

  useEffect(() => {
    if (slashActiveIndex >= filteredSlashCommands.length) {
      setSlashActiveIndex(Math.max(0, filteredSlashCommands.length - 1));
    }
  }, [filteredSlashCommands.length, slashActiveIndex]);

  useEffect(() => {
    slashItemRefs.current.length = filteredSlashCommands.length;
  }, [filteredSlashCommands.length]);

  useEffect(() => {
    if (!slashMenuOpen) return;
    slashItemRefs.current[slashActiveIndex]?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [slashActiveIndex, slashMenuOpen]);

  const compactSavedTokens = compactResult
    ? Math.max(0, compactResult.tokensBefore - compactResult.estimatedTokensAfter)
    : 0;
  const compactResultText = compactResult
    ? t("modelCompactionResult", "Compacted {before} → {after} tokens ({saved} saved)")
        .replace("{before}", formatTokenCount(compactResult.tokensBefore))
        .replace("{after}", formatTokenCount(compactResult.estimatedTokensAfter))
        .replace("{saved}", formatTokenCount(compactSavedTokens))
    : null;
  return (
    <div
      style={{
        flexShrink: 0,
        background: "transparent",
        padding: "12px 16px",
        paddingRight: isMobile ? 16 : 52, // desktop: 16px base + 36px for ChatMinimap alignment
      }}
    >
      {/* Hidden file input */}
      <input
        ref={fileInputRef}
        type="file"
        multiple
        style={{ display: "none" }}
        onChange={(e) => {
          const files = Array.from(e.target.files ?? []);
          void processFiles(files);
          e.target.value = "";
        }}
      />
      <div className="chat-content-column">
        {/* Queued steering / follow-up messages (delivered by pi on upcoming turns) */}
        {(queuedMessages?.steering.length ?? 0) + (queuedMessages?.followUp.length ?? 0) > 0 && (
          <div
            style={{
              marginBottom: 8,
              border: "1px solid var(--border)",
              borderRadius: 6,
              background: "var(--bg-panel)",
              padding: "5px 0",
            }}
          >
            <div
              style={{
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                gap: 8,
                padding: "2px 8px 4px 10px",
              }}
            >
              <span
                style={{
                  fontSize: scaledChatFont(10),
                  fontFamily: "var(--font-mono)",
                  color: "var(--text-dim)",
                  textTransform: "uppercase",
                  letterSpacing: 0.4,
                }}
              >
                {t("queued", "Queued")} ·{" "}
                {(queuedMessages?.steering.length ?? 0) + (queuedMessages?.followUp.length ?? 0)}
              </span>
              {onRecallQueue && (
                <Button
                  onClick={onRecallQueue}
                  title={t(
                    "recallQueueDescription",
                    "Remove all queued messages and put them back into the input box for editing",
                  )}
                  style={{
                    display: "flex",
                    alignItems: "center",
                    gap: 6,
                    padding: "4px 12px",
                    fontSize: scaledChatFont(12),
                    color: "var(--text)",
                    borderRadius: 7,
                    whiteSpace: "nowrap",
                  }}
                >
                  <CornerUpLeft size={13} />
                  {t("recallToInput", "Recall to input")}
                </Button>
              )}
            </div>
            {queuedMessages?.steering.map((text, i) => (
              <QueuedMessageRow
                key={`steer-${i}`}
                kind="steer"
                text={text}
                imageCount={queuedMessages.steeringImageCounts?.[i] ?? 0}
              />
            ))}
            {queuedMessages?.followUp.map((text, i) => (
              <QueuedMessageRow
                key={`followup-${i}`}
                kind="follow-up"
                text={text}
                imageCount={queuedMessages.followUpImageCounts?.[i] ?? 0}
              />
            ))}
          </div>
        )}
        {retryInfo && <RetryStatus retryInfo={retryInfo} />}
        {attachedImages.length > 0 && textOnly && (
          <div role="status" className="mb-2 text-xs text-text-muted">
            {t(
              "textModelAttachmentHint",
              "This model accepts text only. Choose a model that supports images or remove the images.",
            )}
          </div>
        )}
        {imageAttachNotice && (
          <div
            role="alert"
            style={{
              marginBottom: 8,
              padding: "5px 10px",
              background: "color-mix(in srgb, var(--danger) 8%, transparent)",
              border: "1px solid color-mix(in srgb, var(--danger) 28%, var(--border))",
              borderRadius: 6,
              fontSize: scaledChatFont(12),
              color: "var(--danger)",
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              gap: 8,
            }}
          >
            <span>{imageAttachNotice}</span>
            <Button
              type="button"
              variant="ghost"
              onClick={() => setImageAttachNotice(null)}
              aria-label="Dismiss image attachment error"
              style={{
                border: "none",
                color: "inherit",
                padding: 2,
                lineHeight: 1,
              }}
            >
              ×
            </Button>
          </div>
        )}
        {submissionNotice && (
          <div
            role="alert"
            data-testid="composer-submission-error"
            style={{
              marginBottom: 8,
              padding: "5px 10px",
              background: "color-mix(in srgb, var(--danger) 8%, transparent)",
              border: "1px solid color-mix(in srgb, var(--danger) 28%, var(--border))",
              borderRadius: 6,
              fontSize: scaledChatFont(12),
              color: "var(--danger)",
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              gap: 8,
            }}
          >
            <span>{submissionNotice}</span>
            <Button
              type="button"
              variant="ghost"
              onClick={() => setSubmissionNotice(null)}
              aria-label={t("dismissSubmissionError", "Dismiss submission error")}
              style={{
                border: "none",
                color: "inherit",
                padding: 2,
                lineHeight: 1,
              }}
            >
              ×
            </Button>
          </div>
        )}
        {compactResultText && (
          <div
            style={{
              marginBottom: 8,
              padding: "5px 10px",
              background: "var(--success-soft)",
              border: "1px solid var(--success-border)",
              borderRadius: 6,
              fontSize: scaledChatFont(12),
              color: "var(--success)",
              display: "flex",
              alignItems: "center",
              gap: 6,
            }}
          >
            <Check size={11} style={{ flexShrink: 0 }} />
            {compactResultText}
          </div>
        )}
        {/* Image previews */}
        {attachedImages.length > 0 && (
          <div style={{ display: "flex", gap: 6, marginBottom: 6, flexWrap: "wrap" }}>
            {attachedImages.map((img, i) => (
              <div key={i} style={{ position: "relative", flexShrink: 0 }}>
                <EnlargableImage
                  src={img.previewUrl}
                  alt={t("composerImageNumber", "Attached image {index}").replace("{index}", String(i + 1))}
                  aria-label={t("attachedImagePreview", "View attached image")}
                  style={{
                    minWidth: 56,
                    maxWidth: 128,
                    height: 64,
                    objectFit: "contain",
                    background: "var(--bg-panel)",
                    borderRadius: 6,
                    border: "1px solid var(--border)",
                    display: "block",
                  }}
                />
                <Button
                  type="button"
                  aria-label={t("composerRemoveImage", "Remove image {index}").replace("{index}", String(i + 1))}
                  onClick={() => removeImage(i)}
                  style={{
                    position: "absolute",
                    top: -4,
                    right: -4,
                    width: 16,
                    height: 16,
                    minHeight: 16,
                    borderRadius: "50%",
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "center",
                    padding: 0,
                  }}
                >
                  <X size={8} strokeWidth={1.5} />
                </Button>
              </div>
            ))}
          </div>
        )}

        {/* File attachment chips */}
        {attachedFiles.length > 0 && (
          <div style={{ marginBottom: 6 }}>
            <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
              {attachedFiles.map((file, i) => (
                <div
                  key={`${file.path}-${i}`}
                  title={`${file.path}${
                    fileInspectionByPath.get(localFilePathKey(file.path))?.insideCwd === false
                      ? ` — ${t("outsideProject", "Outside project")}`
                      : ""
                  }`}
                  onClick={() => void window.piBridge?.showItemInFolder?.(file.path)}
                  onContextMenu={(event) => {
                    event.preventDefault();
                    const request = window.piBridge.showFileContextMenu({
                      href: file.path,
                      cwd: cwd ?? undefined,
                      source: "local-file-reference",
                      language,
                    });
                    void request
                      .then((result) => {
                        if (!result.shown) {
                          setSubmissionNotice(t("fileContextMenuUnavailable", "The file menu could not be opened."));
                        }
                      })
                      .catch(() => {
                        setSubmissionNotice(t("fileContextMenuUnavailable", "The file menu could not be opened."));
                      });
                  }}
                  style={{
                    display: "inline-flex",
                    alignItems: "center",
                    gap: 6,
                    maxWidth: 260,
                    padding: "4px 6px 4px 8px",
                    borderRadius: 6,
                    border: `1px solid ${
                      fileInspectionByPath.get(localFilePathKey(file.path))?.exists === false
                        ? "var(--danger)"
                        : "var(--border)"
                    }`,
                    background: "var(--bg-panel)",
                    cursor: "pointer",
                    fontSize: scaledChatFont(12),
                  }}
                >
                  <File size={12} style={{ flexShrink: 0, color: "var(--text-muted)" }} />
                  <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                    {file.name}
                  </span>
                  {fileInspectionByPath.get(localFilePathKey(file.path))?.insideCwd === false && (
                    <span style={{ color: "var(--warning)", fontSize: scaledChatFont(10), whiteSpace: "nowrap" }}>
                      {t("outsideProject", "Outside project")}
                    </span>
                  )}
                  <Button
                    variant="ghost"
                    onClick={(event) => {
                      event.stopPropagation();
                      removeFile(i);
                    }}
                    title={t("remove", "Remove")}
                    style={{
                      width: 16,
                      height: 16,
                      minHeight: 16,
                      borderRadius: "50%",
                      border: "none",
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "center",
                      padding: 0,
                      flexShrink: 0,
                    }}
                  >
                    <X size={8} strokeWidth={1.5} />
                  </Button>
                </div>
              ))}
            </div>
            <div style={{ marginTop: 4, fontSize: scaledChatFont(10.5), color: "var(--text-dim)" }}>
              {t(
                "localFileDraftPrivacy",
                "Local file paths stay on this device and are saved with this session draft until it is sent or removed.",
              )}
            </div>
          </div>
        )}

        {/* Main input */}
        <div style={{ position: "relative" }}>
          {slashMenuOpen && slashQuery !== null && (
            <div
              style={{
                position: "absolute",
                left: 0,
                right: 0,
                bottom: "calc(100% + 8px)",
                zIndex: 120,
                background: "var(--bg)",
                border: "1px solid var(--border)",
                borderRadius: 8,
                boxShadow: "0 -6px 20px rgba(0,0,0,0.12)",
                overflow: "hidden",
                maxHeight: "min(56vh, 460px)",
              }}
            >
              <div
                style={{
                  padding: "8px 10px",
                  borderBottom: "1px solid var(--border)",
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: 8,
                  fontSize: scaledChatFont(11),
                  color: "var(--text-dim)",
                }}
              >
                <span>
                  {slashCommandsLoading
                    ? t("loadingCommands", "Loading commands…")
                    : t("slashCommandsWithCount", "Slash commands · {count}").replace(
                        "{count}",
                        slashCommandCountLabel,
                      )}
                </span>
                <span style={{ fontFamily: "var(--font-mono)" }}>Tab / Enter</span>
              </div>
              <div style={{ maxHeight: "calc(min(56vh, 460px) - 34px)", overflowY: "auto", padding: 10 }}>
                {!slashCommandsLoading && filteredSlashCommands.length === 0 ? (
                  <div style={{ padding: "2px 2px 4px", fontSize: scaledChatFont(12), color: "var(--text-dim)" }}>
                    {t("noSlashCommandsFound", "No extension, prompt, or skill commands found")}
                  </div>
                ) : (
                  groupedSlashCommands.map((group) => (
                    <section key={group.source} style={{ marginBottom: 12 }}>
                      <div
                        style={{
                          position: "sticky",
                          top: -10,
                          zIndex: 1,
                          display: "flex",
                          alignItems: "center",
                          justifyContent: "space-between",
                          gap: 8,
                          padding: "4px 0 6px",
                          background: "var(--bg)",
                          color: "var(--text-dim)",
                          fontSize: scaledChatFont(10),
                          fontWeight: 600,
                          textTransform: "uppercase",
                        }}
                      >
                        <span>{slashSourceGroupLabel(group.source, t)}</span>
                        <span style={{ fontFamily: "var(--font-mono)", fontWeight: 500 }}>{group.items.length}</span>
                      </div>
                      <div
                        style={{
                          display: "grid",
                          gridTemplateColumns: "1fr",
                          gap: 4,
                        }}
                      >
                        {group.items.map(({ command, index }) => {
                          const active = index === slashActiveIndex;
                          return (
                            <Button
                              key={`${command.source}:${command.name}`}
                              ref={(node) => {
                                slashItemRefs.current[index] = node;
                              }}
                              type="button"
                              onMouseDown={(e) => {
                                e.preventDefault();
                                applySlashCommand(command);
                              }}
                              onMouseEnter={() => setSlashActiveIndex(index)}
                              style={{
                                width: "100%",
                                minWidth: 0,
                                minHeight: 34,
                                display: "flex",
                                flexDirection: "row",
                                alignItems: "center",
                                gap: 10,
                                justifyContent: "flex-start",
                                padding: "6px 10px",
                                border: `1px solid ${active ? "var(--accent)" : "var(--border)"}`,
                                borderRadius: 7,
                                background: active ? "var(--bg-selected)" : "var(--bg-panel)",
                                color: "var(--text)",
                                cursor: "pointer",
                                textAlign: "left",
                                boxShadow: active
                                  ? "0 0 0 1px color-mix(in srgb, var(--accent) 28%, transparent)"
                                  : "none",
                              }}
                            >
                              <span
                                style={{
                                  fontSize: scaledChatFont(13),
                                  fontFamily: "var(--font-mono)",
                                  flexShrink: 0,
                                  maxWidth: "46%",
                                  overflow: "hidden",
                                  textOverflow: "ellipsis",
                                  whiteSpace: "nowrap",
                                }}
                              >
                                /{command.name}
                              </span>
                              {command.description && (
                                <span
                                  style={{
                                    flex: "1 1 0",
                                    minWidth: 0,
                                    overflow: "hidden",
                                    textOverflow: "ellipsis",
                                    whiteSpace: "nowrap",
                                    fontSize: scaledChatFont(11),
                                    color: "var(--text-dim)",
                                  }}
                                >
                                  {command.description}
                                </span>
                              )}
                            </Button>
                          );
                        })}
                      </div>
                    </section>
                  ))
                )}
              </div>
            </div>
          )}
          {atMenuOpen &&
            atQuery !== null &&
            (() => {
              const suggestionStatus = activeSuggestionState?.status ?? "loading";
              const suggestionsLoading = suggestionStatus === "loading";
              const matchCountLabel =
                atMatches.length === 1
                  ? t("oneMatch", "1 match")
                  : t("matchCount", "{count} matches").replace("{count}", String(atMatches.length));
              const resultHint = activeSuggestionState?.degradedReason
                ? ` · ${t("fileSearchDegraded", "limited to this folder")}`
                : activeSuggestionState?.truncated
                  ? ` · ${t("fileIndexTruncated", "index truncated")}`
                  : "";
              return (
                <div
                  style={{
                    position: "absolute",
                    left: 0,
                    right: 0,
                    bottom: "calc(100% + 8px)",
                    zIndex: 120,
                    background: "var(--bg)",
                    border: "1px solid var(--border)",
                    borderRadius: 8,
                    boxShadow: "0 -6px 20px rgba(0,0,0,0.12)",
                    overflow: "hidden",
                    maxHeight: "min(48vh, 400px)",
                  }}
                >
                  <div
                    aria-live="polite"
                    style={{
                      padding: "8px 10px",
                      borderBottom: "1px solid var(--border)",
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "space-between",
                      gap: 8,
                      fontSize: scaledChatFont(11),
                      color: "var(--text-dim)",
                    }}
                  >
                    <span>
                      {suggestionsLoading
                        ? t("loadingProjectFiles", "Loading files…")
                        : `${t("filesAndMatchCount", "Files · {count}").replace(
                            "{count}",
                            matchCountLabel,
                          )}${resultHint}`}
                    </span>
                    <span style={{ fontFamily: "var(--font-mono)" }}>Tab / Enter</span>
                  </div>
                  <div style={{ maxHeight: "calc(min(48vh, 400px) - 34px)", overflowY: "auto", padding: 4 }}>
                    {atMatches.length === 0 ? (
                      <div style={{ padding: "6px 8px", fontSize: scaledChatFont(12), color: "var(--text-dim)" }}>
                        {suggestionsLoading
                          ? t("searching", "Searching…")
                          : suggestionStatus === "error"
                            ? t("fileSuggestionsUnavailable", "File suggestions are temporarily unavailable")
                            : t("noMatchingProjectFiles", "No matching files")}
                      </div>
                    ) : (
                      atMatches.map((entry, index) => {
                        const active = index === atActiveIndex;
                        const displayPath = entry.displayPath ?? entry.path;
                        const name = displayPath.split("/").pop() ?? displayPath;
                        const dirPrefix = displayPath.slice(0, displayPath.length - name.length);
                        return (
                          <Button
                            key={`${entry.isDir ? "d" : "f"}:${entry.path}`}
                            ref={(node) => {
                              atItemRefs.current[index] = node;
                            }}
                            type="button"
                            onMouseDown={(e) => {
                              e.preventDefault();
                              applyAtCompletion(entry);
                            }}
                            onMouseEnter={() => setAtActiveIndex(index)}
                            style={{
                              width: "100%",
                              display: "flex",
                              alignItems: "center",
                              justifyContent: "flex-start",
                              gap: 8,
                              padding: "6px 8px",
                              border: "none",
                              borderRadius: 6,
                              background: active ? "var(--bg-selected)" : "none",
                              color: "var(--text)",
                              cursor: "pointer",
                              textAlign: "left",
                              fontSize: scaledChatFont(12.5),
                              fontFamily: "var(--font-mono)",
                            }}
                          >
                            <span style={{ flexShrink: 0, display: "flex", alignItems: "center" }}>
                              {entry.isDir ? <FolderIcon size={14} /> : getFileIcon(name, 14)}
                            </span>
                            <span
                              style={{
                                minWidth: 0,
                                overflow: "hidden",
                                textOverflow: "ellipsis",
                                whiteSpace: "nowrap",
                              }}
                            >
                              {dirPrefix && <span style={{ color: "var(--text-dim)" }}>{dirPrefix}</span>}
                              {name}
                              {entry.isDir && <span style={{ color: "var(--text-dim)" }}>/</span>}
                            </span>
                          </Button>
                        );
                      })
                    )}
                  </div>
                </div>
              );
            })()}
          <div
            className="chat-composer-shell"
            data-streaming={isStreaming || undefined}
            style={{
              display: "flex",
              flexDirection: "column",
              border: `1px solid ${isStreaming && (onSteer || onFollowUp) ? "var(--warning-border)" : "var(--border)"}`,
              borderRadius: 20,
              padding: "14px 16px 10px",
            }}
          >
            <span id={modeId} className="sr-only" role="status">
              {modeDescription}
            </span>
            {slashChipName && (
              <div style={{ display: "flex", flexWrap: "wrap", gap: 6, marginBottom: 8 }}>
                <span
                  title={slashChipCommand?.description}
                  style={{
                    display: "inline-flex",
                    alignItems: "center",
                    gap: 6,
                    maxWidth: "100%",
                    background: "var(--bg-subtle)",
                    borderRadius: 999,
                    padding: "4px 5px 4px 11px",
                    fontSize: scaledChatFont(13),
                    fontWeight: 600,
                    color: "var(--text)",
                  }}
                >
                  {slashChipCommand?.source === "skill" ? (
                    <Sparkles size={13} />
                  ) : slashChipCommand?.source === "extension" ? (
                    <ArrowRight size={13} />
                  ) : slashChipCommand?.source === "prompt" ? (
                    <FileText size={13} />
                  ) : (
                    <Terminal size={13} />
                  )}
                  <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                    {slashChipName}
                  </span>
                  <Button
                    variant="ghost"
                    onClick={removeSlashChip}
                    aria-label={`${t("remove", "Remove")} ${slashChipName}`}
                    style={{
                      width: 18,
                      height: 18,
                      minHeight: 18,
                      padding: 0,
                      borderRadius: "50%",
                      color: "var(--text-muted)",
                      display: "inline-flex",
                      alignItems: "center",
                      justifyContent: "center",
                    }}
                  >
                    <X size={11} />
                  </Button>
                </span>
              </div>
            )}
            <textarea
              ref={textareaRef}
              value={displayValue}
              onChange={(e) => {
                setValue(slashPrefix + e.target.value);
                publishEditorDraft();
                updateAtQuery(e.target.value, e.target.selectionStart);
              }}
              onSelect={(e) => {
                const el = e.currentTarget;
                publishEditorDraft();
                updateAtQuery(el.value, el.selectionStart);
              }}
              onKeyDown={handleKeyDown}
              onCompositionStart={() => {
                isComposingRef.current = true;
              }}
              onCompositionEnd={(e) => {
                isComposingRef.current = false;
                lastCompositionEndAtRef.current = Date.now();
                const el = e.currentTarget;
                updateAtQuery(el.value, el.selectionStart);
              }}
              onInput={handleInput}
              onPaste={handlePaste}
              aria-label={t("composerMessage", "Message input")}
              aria-describedby={modeId}
              placeholder={modeDescription}
              rows={1}
              style={{
                width: "100%",
                background: "none",
                border: "none",
                outline: "none",
                resize: "none",
                color: "var(--text)",
                fontSize: scaledChatFont(14),
                lineHeight: 1.6,
                fontFamily: "inherit",
                minHeight: 24,
                maxHeight: 200,
                overflow: "auto",
              }}
            />

            {/* Bottom bar lives inside the card: toolbar on the left, the circular
                send button always at the right end (it queues while streaming),
                followed by the explicit Steer pill. */}
            <div style={{ display: "flex", alignItems: "center", flexWrap: "wrap", gap: 6, paddingTop: 8 }}>
              <div style={{ flex: 1, minWidth: 0 }}>
                <ComposerToolbar
                  options={{ ...toolbarOptions, isStreaming }}
                  isMobile={isMobile}
                  hasAttachments={attachedImages.length > 0 || attachedFiles.length > 0}
                  onAttach={openAttachmentPicker}
                />
              </div>
              <Button
                variant="default"
                className="chat-composer-send"
                onClick={handlePrimarySend}
                disabled={sendBlocked || !canSend}
                aria-label={t("send", "Send")}
                title={
                  isStreaming && onFollowUp
                    ? t("followUpDescription", "Queue this message after the agent finishes")
                    : t("send", "Send")
                }
                style={{
                  flexShrink: 0,
                  width: 34,
                  height: 34,
                  minHeight: 34,
                  padding: 0,
                  borderRadius: "50%",
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "center",
                }}
              >
                <ArrowUp size={16} strokeWidth={2.2} />
              </Button>
              {isStreaming && onSteer && (
                <Button
                  onClick={() => sendQueued("steer")}
                  disabled={!canQueueStreamingMessage}
                  title={t("steerDescription", "Interrupt the current run and inject this message now")}
                  style={{
                    flexShrink: 0,
                    display: "flex",
                    alignItems: "center",
                    gap: 5,
                    padding: "6px 13px",
                    background: canQueueStreamingMessage ? "var(--warning-soft)" : "none",
                    border: "1px solid var(--warning-border)",
                    borderRadius: 999,
                    color: canQueueStreamingMessage ? "var(--warning)" : "var(--text-dim)",
                    fontSize: scaledChatFont(12.5),
                    fontWeight: 600,
                    letterSpacing: "-0.01em",
                  }}
                >
                  <ArrowRight size={12} strokeWidth={1.8} />
                  {t("steer", "Steer")}
                </Button>
              )}
            </div>
          </div>
        </div>
        {/* Footline under the card: AI disclaimer centered (mirrors the
            consumer-chat convention), session usage at the right. */}
        <div
          style={{
            display: "grid",
            gridTemplateColumns: "1fr auto 1fr",
            alignItems: "baseline",
            gap: 12,
            marginTop: 10,
            padding: "0 6px",
          }}
        >
          <span />
          <span
            style={{
              fontSize: scaledChatFont(11),
              color: "var(--text-dim)",
              textAlign: "center",
              whiteSpace: isMobile ? "normal" : "nowrap",
              overflow: "hidden",
              textOverflow: "ellipsis",
            }}
          >
            {t("composerAiDisclaimer", "Content is AI-generated. Please verify important information.")}
          </span>
          <span
            style={{
              fontSize: scaledChatFont(11),
              color: "var(--text-dim)",
              fontFamily: "var(--font-mono)",
              textAlign: "right",
              whiteSpace: "nowrap",
            }}
          >
            {footerUsageText ?? ""}
          </span>
        </div>
      </div>
    </div>
  );
});

export const ChatInput = React.memo(ChatInputComponent);
