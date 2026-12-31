import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { getAgentSessionSource } from "./session-source";

const TOOLCHAIN_SECTION = /\n*<pi-desktop-toolchain revision="\d+">[\s\S]*?<\/pi-desktop-toolchain>\n*/g;
const SVG_HINT =
  "Desktop can preview static, self-contained diagrams in fenced `svg` blocks. Use a viewBox and no scripts or external resources.";
const GOAL_SECTION = /\n*<pi-desktop-goal>[\s\S]*?<\/pi-desktop-goal>\n*/g;
const MULTI_AGENT_SECTION = /\n*<pi-desktop-multi-agent>[\s\S]*?<\/pi-desktop-multi-agent>\n*/g;
const COMPUTER_USE_SECTION = /\n*<pi-desktop-computer-use>[\s\S]*?<\/pi-desktop-computer-use>\n*/g;
const TODO_SECTION = /\n*<pi-desktop-todo>[\s\S]*?<\/pi-desktop-todo>\n*/g;
const FEEDBACK_SECTION = /\n*<pi-desktop-ai-feedback>[\s\S]*?<\/pi-desktop-ai-feedback>\n*/g;
const EXCLUSIVE_READ_RULE = /^- Use read to examine files instead of cat or sed\.\r?\n?/gm;

const FEEDBACK_PROMPT = [
  "<pi-desktop-ai-feedback>",
  "You are using a development build of Pi Desktop. Before finishing your turn, review the work you just did for concrete problems that affected your work, such as a missing tool capability, too many steps to complete an action, an inconvenient permission flow, or unreliable tooling. If you encountered such a problem, call ai_feedback before ending the turn; do not wait for the user to ask.",
  "Record each distinct issue only once. Do not speculate or interrupt a critical task to submit feedback. Never include secrets, credentials, full conversations, or unrelated sensitive file contents. The user can review and delete these records in Settings.",
  "</pi-desktop-ai-feedback>",
].join("\n");

/** Session-local prompt policy. The SDK owns the transcript and provider prompt. */
export class SessionPromptPolicy {
  private forceEmpty: boolean;
  private toolchainPrompt = "";
  private goalPrompt = "";
  private multiAgentPrompt = "";
  private computerUsePrompt = "";
  private todoPrompt = "";
  private feedbackMode = false;

  constructor(
    forceEmpty: boolean,
    private readonly manager?: object,
  ) {
    this.forceEmpty = forceEmpty;
  }

  isForceEmpty(): boolean {
    return this.forceEmpty;
  }

  setForceEmpty(forceEmpty: boolean): void {
    this.forceEmpty = forceEmpty;
  }

  setToolchainSummary(revision: number, summary: readonly string[]): void {
    this.toolchainPrompt = [
      `<pi-desktop-toolchain revision="${revision}">`,
      ...summary,
      "</pi-desktop-toolchain>",
    ].join("\n");
  }

  /** Goal-mode block; `null` clears it once the goal is accepted or stopped. */
  setGoalSection(section: string | null): void {
    this.goalPrompt = section ? ["<pi-desktop-goal>", section, "</pi-desktop-goal>"].join("\n") : "";
  }

  /** Multi-agent coordination block; `null` clears it when disabled. */
  setMultiAgentSection(section: string | null): void {
    this.multiAgentPrompt = section
      ? ["<pi-desktop-multi-agent>", section, "</pi-desktop-multi-agent>"].join("\n")
      : "";
  }

  /** Computer Use availability block; `null` clears it when the desktop tools are exposed. */
  setComputerUseSection(section: string | null): void {
    this.computerUsePrompt = section
      ? ["<pi-desktop-computer-use>", section, "</pi-desktop-computer-use>"].join("\n")
      : "";
  }

  /** Live todo checklist block; `null` clears it once empty or completed. */
  setTodoSection(section: string | null): void {
    this.todoPrompt = section ? ["<pi-desktop-todo>", section, "</pi-desktop-todo>"].join("\n") : "";
  }

  setFeedbackMode(enabled: boolean): void {
    this.feedbackMode = enabled;
  }

  resolve(systemPrompt: string): string {
    if (this.forceEmpty) return "";
    const local = Boolean(this.manager && getAgentSessionSource(this.manager) === "local");
    let resolved = systemPrompt.replace(EXCLUSIVE_READ_RULE, "").replace(SVG_HINT, "");
    if (
      !this.toolchainPrompt &&
      !this.goalPrompt &&
      !this.multiAgentPrompt &&
      !this.computerUsePrompt &&
      !this.todoPrompt &&
      !this.feedbackMode &&
      !local
    )
      return resolved.trimEnd();
    resolved = resolved
      .replace(TOOLCHAIN_SECTION, "")
      .replace(GOAL_SECTION, "")
      .replace(MULTI_AGENT_SECTION, "")
      .replace(COMPUTER_USE_SECTION, "")
      .replace(TODO_SECTION, "")
      .replace(FEEDBACK_SECTION, "")
      .trimEnd();
    if (this.toolchainPrompt) resolved = `${resolved}\n\n${this.toolchainPrompt}`.trim();
    if (this.goalPrompt) resolved = `${resolved}\n\n${this.goalPrompt}`.trim();
    if (this.multiAgentPrompt) resolved = `${resolved}\n\n${this.multiAgentPrompt}`.trim();
    if (this.computerUsePrompt) resolved = `${resolved}\n\n${this.computerUsePrompt}`.trim();
    if (this.todoPrompt) resolved = `${resolved}\n\n${this.todoPrompt}`.trim();
    if (this.feedbackMode) resolved = `${resolved}\n\n${FEEDBACK_PROMPT}`.trim();
    if (local) resolved = `${resolved}\n\n${SVG_HINT}`.trim();
    return resolved;
  }
}

/** Inline extensions load after filesystem extensions, so the Desktop policy is the final prompt decision. */
export function createDesktopPromptExtension(policy: SessionPromptPolicy) {
  return {
    name: "pi-desktop-prompt",
    hidden: true,
    factory(pi: ExtensionAPI) {
      pi.on("before_agent_start", (event) => ({ systemPrompt: policy.resolve(event.systemPrompt) }));
    },
  };
}
