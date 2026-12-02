import type { AgentMessage } from "@mariozechner/pi-agent-core";
import { Key, Markdown, matchesKey, wrapTextWithAnsi, type Component, type MarkdownTheme } from "@mariozechner/pi-tui";
import type { Theme } from "@mariozechner/pi-coding-agent";

const FRAMING_MESSAGE = Symbol("side-chat-framing");

export function markFramingMessage(message: AgentMessage): AgentMessage {
  Object.defineProperty(message, FRAMING_MESSAGE, { value: true });
  return message;
}

export function isFramingMessage(message: AgentMessage): boolean {
  return (message as AgentMessage & { [FRAMING_MESSAGE]?: boolean })[FRAMING_MESSAGE] === true;
}

export class SideChatMessages implements Component {
  private messages: AgentMessage[] = [];
  // The first forkedCount messages are copied main context: collapsed behind one marker line.
  private forkedCount = 0;
  private forkedExpanded = false;
  private streamingContent = "";
  private errorContent = "";
  private toolStatus = "";
  private toolStatusDot = true;
  private scrollOffset = 0;
  private totalLines = 0;
  private markdownCache = new WeakMap<AgentMessage, Markdown>();
  private streamingMarkdown?: Markdown;

  constructor(private theme: Theme, private maxVisibleLines: number, private markdownTheme?: MarkdownTheme) {}

  /** Assistant text as themed Markdown, or plain wrapped text when no Markdown theme was given. */
  private renderAssistantText(text: string, width: number, md?: Markdown): string[] {
    if (!this.markdownTheme || !md) return wrapTextWithAnsi(this.theme.fg("text", text), width);
    md.setText(text);
    return [...md.render(width)];
  }

  setMessages(messages: AgentMessage[]) {
    this.messages = messages;
    this.scrollOffset = 0;
  }

  setForkedCount(count: number) {
    this.forkedCount = count;
  }

  setStreamingContent(content: string) {
    this.streamingContent = content;
    if (content) this.errorContent = "";
  }

  setErrorContent(content: string) {
    this.errorContent = content;
    if (content) this.streamingContent = "";
  }

  /** dot=false drops the leading orange dot, for a status that carries its own spinner. */
  setToolStatus(status: string, dot = true) {
    this.toolStatus = status;
    this.toolStatusDot = dot;
  }

  setMaxVisibleLines(max: number) {
    this.maxVisibleLines = Math.max(1, max);
    this.scrollOffset = Math.min(this.scrollOffset, Math.max(0, this.totalLines - this.maxVisibleLines));
  }

  render(width: number): string[] {
    const lines: string[] = [];

    const forked = Math.min(this.forkedCount, this.messages.length);
    if (forked > 0) {
      const arrow = this.forkedExpanded ? "▾" : "▸";
      const action = this.forkedExpanded ? "hide" : "show";
      lines.push(...wrapTextWithAnsi(this.theme.fg("dim", `${arrow} Forked from main · ${forked} message${forked === 1 ? "" : "s"} (Ctrl+O ${action})`), width), "");
    }

    for (const [index, msg] of this.messages.entries()) {
      if (isFramingMessage(msg)) continue;
      if (index < forked && !this.forkedExpanded) continue;
      const messageLines = this.renderMessage(msg, width);
      if (messageLines.length) {
        lines.push(...messageLines, "");
      }
    }

    if (this.errorContent) {
      lines.push(...wrapTextWithAnsi(this.theme.fg("error", "[Error]: ") + this.errorContent, width));
    } else if (this.streamingContent) {
      if (this.markdownTheme) this.streamingMarkdown ??= new Markdown("", 0, 0, this.markdownTheme);
      lines.push(...this.renderAssistantText(this.streamingContent + "▌", width, this.streamingMarkdown));
    }

    if (this.toolStatus) {
      if (lines.length) lines.push("");
      lines.push(...wrapTextWithAnsi((this.toolStatusDot ? this.theme.fg("warning", "● ") : "") + this.theme.fg("muted", this.toolStatus), width));
    }

    this.totalLines = lines.length;
    const start = Math.max(0, lines.length - this.maxVisibleLines - this.scrollOffset);
    const end = Math.max(0, lines.length - this.scrollOffset);
    return lines.slice(start, end);
  }

  private renderMessage(msg: AgentMessage, width: number): string[] {
    const { theme } = this;

    if (msg.role === "user") {
      const content = typeof msg.content === "string" ? msg.content : msg.content.map((b) => b.type === "text" ? b.text : "[image]").join("");
      return wrapTextWithAnsi(theme.fg("accent", "❯ ") + theme.fg("text", content), width);
    }

    if (msg.role === "assistant") {
      const text = msg.content.filter((b) => b.type === "text").map((b) => b.text).join("\n");
      if (text) {
        let md = this.markdownCache.get(msg);
        if (!md && this.markdownTheme) {
          md = new Markdown("", 0, 0, this.markdownTheme);
          this.markdownCache.set(msg, md);
        }
        return this.renderAssistantText(text, width, md);
      }
      if ("errorMessage" in msg && msg.errorMessage) {
        return wrapTextWithAnsi(theme.fg("error", "[Error]: ") + String(msg.errorMessage), width);
      }
      return [];
    }

    if (msg.role === "toolResult") {
      const fullText = msg.content[0]?.type === "text" ? msg.content[0].text : "";
      const preview = fullText.slice(0, 100);
      const mark = msg.isError ? theme.fg("error", "✗ ") : theme.fg("success", "✓ ");
      const firstLine = preview.split("\n")[0];
      return wrapTextWithAnsi(mark + theme.fg("accent", msg.toolName) + " " + theme.fg("dim", `${firstLine}${fullText.length > firstLine.length ? "..." : ""}`), width);
    }

    if (msg.role === "branchSummary" || msg.role === "compactionSummary") {
      return wrapTextWithAnsi(theme.fg("muted", `[Summary]: ${msg.summary}`), width);
    }

    if (msg.role === "bashExecution") {
      return wrapTextWithAnsi(theme.fg("muted", `[Bash]: ${msg.command}`), width);
    }

    if (msg.role === "custom" && msg.display) {
      const content = typeof msg.content === "string" ? msg.content : msg.content.map((b) => b.type === "text" ? b.text : "[image]").join("");
      return wrapTextWithAnsi(theme.fg("muted", "[Context]: ") + content, width);
    }

    return [];
  }

  /** Scroll by lines. Positive moves back toward older messages. */
  scrollBy(lines: number) {
    const max = Math.max(0, this.totalLines - this.maxVisibleLines);
    this.scrollOffset = Math.max(0, Math.min(this.scrollOffset + lines, max));
  }

  handleInput(data: string): boolean {
    if (this.forkedCount > 0 && matchesKey(data, Key.ctrl("o"))) {
      this.forkedExpanded = !this.forkedExpanded;
      this.scrollOffset = 0;
      return true;
    }
    if (matchesKey(data, Key.pageUp) || matchesKey(data, Key.shift("up"))) {
      this.scrollBy(5);
      return true;
    }
    if (matchesKey(data, Key.pageDown) || matchesKey(data, Key.shift("down"))) {
      this.scrollBy(-5);
      return true;
    }
    return false;
  }

  invalidate() {}
}
