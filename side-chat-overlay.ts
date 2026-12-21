import { randomUUID } from "node:crypto";
import { Agent, type AgentEvent, type AgentMessage, type AgentTool, type ThinkingLevel } from "@mariozechner/pi-agent-core";
import type { Model } from "@mariozechner/pi-ai";
import {
  buildSessionContext,
  convertToLlm,
  createCodingTools,
  createReadOnlyTools,
  getMarkdownTheme,
  getSelectListTheme,
  type ModelRegistry,
  type SessionManager,
  type Theme,
} from "@mariozechner/pi-coding-agent";
import { Type } from "@sinclair/typebox";
import { CURSOR_MARKER, Editor, Key, matchesKey, truncateToWidth, visibleWidth, type Component, type Focusable, type TUI, type TuiMouseEvent, type TuiMouseEventResult } from "@mariozechner/pi-tui";
import type { FileActivityTracker } from "./file-activity-tracker.ts";
import { forkSurgery } from "./fork-surgery.ts";
import { getMaxEditorLines, getMaxMessageLines, getPanelHeight, type DisplayMode } from "./side-chat-layout.ts";
import { isFramingMessage, markFramingMessage, SideChatMessages } from "./side-chat-messages.ts";
import { wrapToolsWithOverlapDetection } from "./tool-wrapper.ts";

export interface ForkContext {
  messages: AgentMessage[];
  restored?: boolean;
  /** Leading messages of a restored chat that were copied from main. */
  forkedCount?: number;
  model: Model<any>;
  systemPrompt: string;
  thinkingLevel: ThinkingLevel;
  cwd: string;
  extensionTools: AgentTool[];
}

interface SideChatOverlayOptions {
  tui: TUI;
  theme: Theme;
  forkContext: ForkContext;
  tracker: FileActivityTracker;
  modelRegistry: ModelRegistry;
  sessionManager: SessionManager;
  shortcut: string;
  fullscreenShortcut: string;
  onDisplayModeChange: (mode: DisplayMode) => void;
  onOverlapWarning: (path: string) => Promise<boolean>;
  onUnfocus: () => void;
  onClose: (action: "close" | "refork" | "clear", messages: AgentMessage[], forkedCount: number) => void;
}

const SIDE_CHAT_PROMPT = `
---
## Side Chat

You're in a SIDE CHAT parallel to the main agent. Main is working independently and can't see this.

Use \`peek_main\` to see main's activity when user asks about progress or you need context.
Use \`peek_main({ since_fork: true })\` for activity since side chat opened.

The copied main context is reference only. Do not continue its pending user request, tool call, reasoning, edits, or unfinished answer. Answer the latest user message in this side chat.

Your tools are limited to the ones actually listed for you: reading files, web lookups, and peek_main (plus write/edit/bash only if the user has switched to edit mode with Ctrl+T). Do not offer to do anything your listed tools cannot do. Tools named in the copied context (subagent, codemode, todo, contact_supervisor) are not available here; never try to call them. You cannot launch agents, run background work, or send anything to main. If the user asks you to act ("go", "do it", "go for it"), say plainly that the instruction has to be typed in the main editor, and give them the exact text to paste.

Be concise - this is for quick questions. If user wants something main is doing, suggest waiting.`;

const SPINNER = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];

// Sage (#7daf9c) for the focused frame and title: the one cool colour near pi's gold editor bar,
// so focus is clear without the theme's coral accent. 256-colour terminals get index 109.
type Paint = (text: string) => string;
export function sagePaint(theme: Theme): Paint {
  const open = theme.getColorMode?.() === "256color" ? "\x1b[38;5;109m" : "\x1b[38;2;125;175;156m";
  return (text) => `${open}${text}\x1b[39m`;
}

// Key lookup for registries without streamSimple (such as OMP's): the Agent then streams
// itself and asks for keys by model or by provider name.
interface ApiKeyRegistry {
  getApiKey(model: Model<any>): Promise<string | undefined>;
  getApiKeyForProvider(provider: string): Promise<string | undefined>;
}

export class SideChatOverlay implements Component, Focusable {
  private agent: Agent;
  private messages: SideChatMessages;
  private editor: Editor;
  private isStreaming = false;
  private streamingContent = "";
  private toolMode: "full" | "read-only" = "read-only";
  private displayMode: DisplayMode = "compact";
  private _focused = true;
  private disposed = false;
  private forkLeafId: string | null;
  private forkedCount: number;
  private peekMainTool: AgentTool;
  private spinnerInterval: NodeJS.Timeout | null = null;
  private spinnerFrame = 0;

  get focused() { return this._focused; }
  set focused(v: boolean) { this._focused = v; this.editor.focused = v; }

  constructor(private options: SideChatOverlayOptions) {
    const { tui, theme, forkContext, modelRegistry, sessionManager } = options;
    const forkedMessages = forkContext.restored
      ? JSON.parse(JSON.stringify(forkContext.messages)) as AgentMessage[]
      : forkSurgery(JSON.parse(JSON.stringify(forkContext.messages)) as AgentMessage[]);
    const framingMessage = forkContext.restored
      ? undefined
      : markFramingMessage({
        role: "user",
        content: "The preceding messages are copied main-session context for reference only. Answer the latest side-chat user message; do not resume the main lane's pending work.",
        timestamp: Date.now(),
      });
    this.forkedCount = forkContext.restored ? (forkContext.forkedCount ?? 0) : forkedMessages.length;
    const initialTools = createReadOnlyTools(forkContext.cwd);

    this.forkLeafId = sessionManager.getLeafId();
    this.peekMainTool = this.createPeekMainTool(sessionManager);

    // Pi stores "off" as a thinking level; OMP separates effort from disabling reasoning.
    const usesEffortState = "setDisableReasoning" in Agent.prototype;
    const thinkingOff = forkContext.thinkingLevel === "off";
    const registry = modelRegistry as ModelRegistry & ApiKeyRegistry;

    // Pi's options type requires streamFn; Agents that stream themselves accept getApiKey instead.
    this.agent = new Agent({
      initialState: {
        systemPrompt: forkContext.systemPrompt + SIDE_CHAT_PROMPT,
        model: forkContext.model,
        ...(usesEffortState
          ? { thinkingLevel: thinkingOff ? undefined : forkContext.thinkingLevel, disableReasoning: thinkingOff }
          : { thinkingLevel: forkContext.thinkingLevel }),
        tools: [...initialTools, ...forkContext.extensionTools, this.peekMainTool],
        messages: framingMessage ? [...forkedMessages, framingMessage] : forkedMessages,
      },
      convertToLlm,
      // The registry resolves credentials per request; only hosts without it get a key callback.
      ...(typeof registry.streamSimple === "function"
        ? { streamFn: (model, context, streamOptions) => registry.streamSimple(model, context, streamOptions) }
        : {
          getApiKey: async (target: string | Model<any>) => {
            const provider = typeof target === "string" ? target : target.provider;
            const key = typeof target === "string"
              ? await registry.getApiKeyForProvider(target)
              : await registry.getApiKey(target);
            if (!key) throw new Error(`No API key available for provider "${provider}"`);
            return key;
          },
        }),
      sessionId: randomUUID(),
    } as ConstructorParameters<typeof Agent>[0]);

    this.agent.subscribe((e) => this.handleAgentEvent(e));
    // Markdown matches the main pane; runtimes without getMarkdownTheme fall back to plain text.
    const markdownTheme = typeof getMarkdownTheme === "function" ? getMarkdownTheme() : undefined;
    this.messages = new SideChatMessages(theme, 20, markdownTheme);
    this.messages.setForkedCount(this.forkedCount);
    this.messages.setMessages(forkedMessages);
    const editorTheme = { borderColor: (t: string) => theme.fg("borderMuted", t), selectList: getSelectListTheme() };
    // OMP's select-list theme carries symbols and its Editor takes only a complete theme.
    if ("symbols" in editorTheme.selectList) {
      const ompTheme = { ...editorTheme, symbols: editorTheme.selectList.symbols };
      const OmpEditor = Editor as unknown as new (theme: typeof ompTheme) => Editor & { setPaddingX(padding: number): void };
      const editor = new OmpEditor(ompTheme);
      editor.setPaddingX(0);
      this.editor = editor;
    } else {
      this.editor = new Editor(tui, editorTheme, { paddingX: 0 });
    }
    this.editor.onSubmit = (text) => this.handleSubmit(text);
  }

  private createPeekMainTool(sessionManager: SessionManager): AgentTool {
    return {
      name: "peek_main",
      label: "peek_main",
      description: "View main agent's recent activity. Use when user asks about main's progress or status.",
      parameters: Type.Object({
        lines: Type.Optional(Type.Integer({ description: "Max items (default: 20)", minimum: 1, maximum: 50 })),
        since_fork: Type.Optional(Type.Boolean({ description: "Only show activity after side chat opened" })),
      }),
      execute: async (_id, args: { lines?: number; since_fork?: boolean }) => {
        const entries = sessionManager.getEntries();
        const context = buildSessionContext(entries, sessionManager.getLeafId());
        let msgs = context.messages;

        if (args.since_fork && this.forkLeafId) {
          const forkCtx = buildSessionContext(entries, this.forkLeafId);
          msgs = msgs.slice(forkCtx.messages.length);
        }

        const recent = msgs.slice(-(args.lines ?? 20));
        if (!recent.length) {
          return { content: [{ type: "text", text: args.since_fork ? "No new activity since fork." : "No recent activity." }] };
        }

        const formatted = recent.map((m) => this.formatMessage(m)).filter(Boolean).join("\n\n");
        return { content: [{ type: "text", text: `Main agent activity (${recent.length} items):\n\n${formatted}` }] };
      },
    };
  }

  private formatMessage(msg: AgentMessage): string {
    if (msg.role === "user") {
      const c = typeof msg.content === "string" ? msg.content : msg.content.map((b) => b.type === "text" ? b.text : "[image]").join("");
      return `[User]: ${c.slice(0, 300)}${c.length > 300 ? "..." : ""}`;
    }
    if (msg.role === "assistant") {
      const fullText = msg.content.filter((b) => b.type === "text").map((b) => b.text).join("\n");
      const text = fullText.slice(0, 500);
      const tools = msg.content.filter((b) => b.type === "tool_call").map((t) => t.toolName);
      const parts = [text && (text + (fullText.length > 500 ? "..." : "")), tools.length && `[Calling: ${tools.join(", ")}]`].filter(Boolean);
      return parts.length ? `[Assistant]: ${parts.join("\n")}` : "";
    }
    if (msg.role === "toolResult") {
      const fullText = msg.content[0]?.type === "text" ? msg.content[0].text : "";
      const preview = fullText.slice(0, 150);
      return `[${msg.toolName}]: ${preview}${fullText.length > 150 ? "..." : ""}`;
    }
    return "";
  }

  // Like pi's own editor, the working spinner sits in the border above the input, not in the transcript.
  private startSpinner() {
    this.stopSpinner();
    this.spinnerFrame = 0;
    this.options.tui.requestRender();
    this.spinnerInterval = setInterval(() => {
      this.spinnerFrame = (this.spinnerFrame + 1) % SPINNER.length;
      this.options.tui.requestRender();
    }, 80);
  }

  /** The divider above the input; while working it carries pi's `── ⠋ Working ──` status in the thinking colour. */
  private editorDivider(width: number, theme: Theme, paint: Paint): string {
    const plain = paint("├" + "─".repeat(width - 2) + "┤");
    if (!this.spinnerInterval) return plain;
    const label = `${SPINNER[this.spinnerFrame]} Working`;
    const fill = width - visibleWidth(label) - 6;
    if (fill < 1) return plain;
    let color = (text: string) => theme.fg("accent", text);
    try {
      color = theme.getThinkingBorderColor(this.options.forkContext.thinkingLevel as Parameters<Theme["getThinkingBorderColor"]>[0]);
    } catch {
      // Older hosts without thinking colours keep the accent.
    }
    return paint("├── ") + color(label) + paint(" " + "─".repeat(fill) + "┤");
  }

  private stopSpinner() {
    if (!this.spinnerInterval) return;
    clearInterval(this.spinnerInterval);
    this.spinnerInterval = null;
    this.messages.setToolStatus("");
  }

  private async handleSubmit(text: string) {
    const trimmed = text.trim();
    if (!trimmed || this.isStreaming || this.disposed) return;

    this.editor.setText("");
    this.isStreaming = true;
    this.streamingContent = "";
    this.messages.setStreamingContent("");
    this.messages.setErrorContent("");
    this.startSpinner();

    try {
      await this.agent.prompt(trimmed);
    } catch (e) {
      this.streamingContent = "";
      if (!this.disposed) {
        this.messages.setErrorContent(e instanceof Error ? e.message : "Unknown error");
      }
    } finally {
      this.isStreaming = false;
      this.streamingContent = "";
      this.stopSpinner();
      this.messages.setStreamingContent("");
      this.messages.setToolStatus("");
      this.messages.setMessages([...this.agent.state.messages]);
      if (!this.disposed) this.options.tui.requestRender();
    }
  }

  private handleAgentEvent(event: AgentEvent) {
    if (this.disposed) return;

    if (event.type === "message_update" && event.assistantMessageEvent?.type === "text_delta") {
      this.stopSpinner();
      this.streamingContent += event.assistantMessageEvent.delta;
      this.messages.setStreamingContent(this.streamingContent);
    } else if (event.type === "message_end") {
      this.messages.setMessages([...this.agent.state.messages]);
      this.messages.setStreamingContent("");
      this.streamingContent = "";
    } else if (event.type === "tool_execution_start") {
      this.stopSpinner();
      this.messages.setToolStatus(`Running ${event.toolName}...`);
    } else if (event.type === "tool_execution_end") {
      this.startSpinner();
    }

    this.options.tui.requestRender();
  }

  render(width: number): string[] {
    if (width < 4) {
      return [" ".repeat(Math.max(0, width))];
    }

    const { theme, tracker } = this.options;
    const innerWidth = width - 4;
    const lines: string[] = [];
    // Sage frame while focused so the docked panel reads as a separate window.
    const paint: Paint = this._focused ? sagePaint(theme) : (text) => theme.fg("borderMuted", text);

    const title = "Side Chat";
    const focusHint = this._focused ? "" : " (unfocused)";
    const mainLabel = tracker.writeCount ? `${tracker.writeCount} file${tracker.writeCount > 1 ? "s" : ""}` : "idle";
    const modeLabel = this.toolMode === "full" ? "Edit" : "Read-only";
    const modeColor = this.toolMode === "full" ? "warning" : "dim";
    const status = theme.fg("dim", `[Main: ${mainLabel}] `) + theme.fg(modeColor, `[${modeLabel}]`);
    const stream = this.isStreaming ? theme.fg("warning", " ●") : "";
    const left = (this._focused ? paint(title) : theme.fg("dim", title)) + theme.fg("dim", focusHint) + stream;
    const leftWidth = Math.max(1, innerWidth - visibleWidth(status) - 1);
    const headerLeft = truncateToWidth(left, leftWidth);
    const headerGap = " ".repeat(Math.max(1, innerWidth - visibleWidth(headerLeft) - visibleWidth(status)));

    const divider = paint("├" + "─".repeat(width - 2) + "┤");
    lines.push(paint("╭" + "─".repeat(width - 2) + "╮"));
    lines.push(this.frameLine(`${headerLeft}${headerGap}${status}`, innerWidth, paint));
    lines.push(divider);

    const panelHeight = getPanelHeight(this.options.tui.terminal.rows, this.displayMode);
    const editorLines = this.renderEditorText(innerWidth, getMaxEditorLines(this.options.tui.terminal.rows, this.displayMode));
    const maxLines = getMaxMessageLines(
      this.options.tui.terminal.rows,
      this.displayMode,
      editorLines.length,
    );
    this.messages.setMaxVisibleLines(maxLines);
    const msgLines = maxLines > 0 ? this.messages.render(innerWidth) : [];
    for (const line of msgLines) lines.push(this.frameLine(line, innerWidth, paint));
    for (let i = msgLines.length; i < maxLines; i++) lines.push(this.frameLine("", innerWidth, paint));

    lines.push(this.editorDivider(width, theme, paint));
    for (const line of editorLines) {
      lines.push(this.frameLine(line, innerWidth, paint));
    }

    const shortcutLabel = this.formatShortcut(this.options.shortcut);
    const fullscreenLabel = this.formatShortcut(this.options.fullscreenShortcut);
    const escHint = this.isStreaming ? "Esc stop" : "Esc close";
    const displayHint = this.displayMode === "fullscreen" ? "restore" : "fullscreen";
    const modeHint = this.toolMode === "read-only" ? "Ctrl+T → edit mode" : "Ctrl+T → read-only";
    const hints = this._focused
      ? `${escHint} · Enter send · ${fullscreenLabel} ${displayHint} · Alt+R refork · Alt+N clear · ${shortcutLabel} → unfocus · ${modeHint}`
      : `${shortcutLabel} → focus side chat · ${fullscreenLabel} ${displayHint}`;
    lines.push(divider);
    lines.push(this.frameLine(theme.fg("dim", hints), innerWidth, paint));
    lines.push(paint("╰" + "─".repeat(width - 2) + "╯"));

    const rendered = lines.map((l) => visibleWidth(l) > width ? truncateToWidth(l, width) : l);
    return rendered.slice(0, Math.max(0, panelHeight));
  }

  // The pi Editor draws its own top and bottom rule; the panel frame already separates it, so
  // keep only the text rows. When the draft is taller than the room, keep the cursor row in view.
  private renderEditorText(width: number, maxRows: number): string[] {
    const rendered = this.editor.render(width);
    const end = rendered.findIndex((line, index) => index > 0 && /^(\x1b\[[0-9;]*m)*─/.test(line));
    const text = rendered.slice(1, end === -1 ? rendered.length : end);
    if (text.length <= maxRows) return text;
    const cursorRow = Math.max(0, text.findIndex((line) => line.includes(CURSOR_MARKER) || line.includes("\x1b[7m")));
    const start = Math.min(Math.max(0, cursorRow - maxRows + 1), text.length - maxRows);
    return text.slice(start, start + maxRows);
  }

  // The panel keeps the terminal's own background; the sage frame alone marks it.
  private frameLine(line: string, width: number, paint: Paint): string {
    const inner = truncateToWidth(line, width, "...", true);
    return paint("│") + ` ${inner} ` + paint("│");
  }

  private replaceAgentTools(tools: AgentTool[]): void {
    const legacyAgent = this.agent as Agent & { setTools?: (tools: AgentTool[]) => void };
    if (typeof legacyAgent.setTools === "function") {
      legacyAgent.setTools(tools);
      return;
    }
    this.agent.state.tools = tools;
  }

  private formatShortcut(shortcut: string): string {
    return shortcut
      .split("+")
      .map((part) => {
        const lower = part.toLowerCase();
        if (lower === "ctrl") return "Ctrl";
        if (lower === "shift") return "Shift";
        if (lower === "alt") return "Alt";
        return part.length === 1 ? part.toUpperCase() : part;
      })
      .join("+");
  }

  toggleDisplayMode(): void {
    this.displayMode = this.displayMode === "compact" ? "fullscreen" : "compact";
    this.options.onDisplayModeChange(this.displayMode);
    this.options.tui.requestRender();
  }

  // Wheel over the overlay scrolls the transcript, focused or not, so the main view
  // underneath does not scroll instead. Other mouse events fall through.
  handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    if (event.type !== "wheel" || !event.wheelDelta) return undefined;
    this.messages.scrollBy(-event.wheelDelta);
    return { handled: true, render: true };
  }

  handleInput(data: string): void {
    if (matchesKey(data, Key.escape)) {
      if (this.isStreaming) {
        this.agent.abort();
      } else {
        this.dispose();
      }
      return;
    }
    if (matchesKey(data, this.options.shortcut)) { this.options.onUnfocus(); return; }
    if (matchesKey(data, this.options.fullscreenShortcut)) { this.toggleDisplayMode(); return; }
    if (matchesKey(data, Key.alt("r"))) { this.dispose("refork"); return; }
    if (matchesKey(data, Key.alt("n"))) { this.dispose("clear"); return; }
    if (matchesKey(data, Key.ctrl("t"))) {
      const nextMode = this.toolMode === "full" ? "read-only" : "full";
      const { forkContext, tracker, onOverlapWarning } = this.options;
      const builtinTools = nextMode === "read-only"
        ? createReadOnlyTools(forkContext.cwd)
        : wrapToolsWithOverlapDetection(createCodingTools(forkContext.cwd), tracker, forkContext.cwd, onOverlapWarning);

      this.replaceAgentTools([...builtinTools, ...forkContext.extensionTools, this.peekMainTool]);
      this.toolMode = nextMode;
      this.options.tui.requestRender();
      return;
    }
    if (this.messages.handleInput(data)) { this.options.tui.requestRender(); return; }
    this.editor.handleInput(data);
    this.options.tui.requestRender();
  }

  dispose(action: "close" | "refork" | "clear" = "close") {
    if (this.disposed) return;
    this.disposed = true;
    this.stopSpinner();
    const messages = this.agent.state.messages.filter((message) => !isFramingMessage(message));
    this.agent.abort();
    this.options.onClose(action, messages, this.forkedCount);
  }

  invalidate() {
    this.messages.invalidate();
    this.editor.invalidate();
  }
}
