import type { AgentMessage, AgentTool } from "@mariozechner/pi-agent-core";
import type { ExtensionAPI, ExtensionContext, ExtensionUIContext } from "@mariozechner/pi-coding-agent";
import type { Component, TUI } from "@mariozechner/pi-tui";
import { buildSessionContext, ExtensionRunner, getAgentDir } from "@mariozechner/pi-coding-agent";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { FileActivityTracker } from "./file-activity-tracker.ts";
import { SideChatOverlay, type ForkContext } from "./side-chat-overlay.ts";
import { extractWritePaths, filterSideChatExtensionTools } from "./tool-wrapper.ts";

// Patch to capture the runner instance for extension tool access in side chat.
let capturedRunner: ExtensionRunner | null = null;
const origGetAllRegisteredTools = ExtensionRunner.prototype.getAllRegisteredTools;
ExtensionRunner.prototype.getAllRegisteredTools = function () {
  capturedRunner = this;
  return origGetAllRegisteredTools.call(this);
};

function getExtensionAgentTools(): AgentTool[] {
  if (!capturedRunner) return [];
  const allowed = filterSideChatExtensionTools(
    capturedRunner.getAllRegisteredTools().map((rt) => ({ name: rt.definition.name, rt })),
  ).map(({ rt }) => rt);
  return allowed.map((rt): AgentTool => {
    const { definition } = rt;
    return {
      name: definition.name,
      label: definition.label,
      description: definition.description,
      parameters: definition.parameters,
      execute: (toolCallId, params, signal, onUpdate) =>
        definition.execute(toolCallId, params, signal, onUpdate, capturedRunner!.createContext()),
    };
  });
}

const DEFAULT_SHORTCUT = "alt+/";
const DEFAULT_FULLSCREEN_SHORTCUT = "alt+shift+m";
const WIDGET_KEY = "pi-side-chat";

interface PanelFocus {
  focus(): void;
  unfocus(): void;
  isFocused(): boolean;
}
// Pi names the focus getter getFocusedComponent; OMP names it getFocused.
type FocusTUI = TUI & { getFocused?: () => Component | null; getFocusedComponent?: () => Component | null };

function currentFocus(tui: FocusTUI): Component | null {
  return tui.getFocusedComponent?.() ?? tui.getFocused?.() ?? null;
}

// The panel is an ordinary widget in pi's input dock, so focus moves between it and
// the editor that was focused when it opened, with no overlay focus rules involved.
function getPanelFocus(tui: FocusTUI, panel: SideChatOverlay, parent: Component | null): PanelFocus {
  return {
    focus: () => {
      tui.setFocus(panel);
      tui.requestRender();
    },
    unfocus: () => {
      tui.setFocus(parent);
      tui.requestRender();
    },
    isFocused: () => currentFocus(tui) === panel,
  };
}

function loadConfig(): { shortcut: string; fullscreenShortcut: string } {
  const configPath = join(getAgentDir(), "pi-side-chat.json");
  try {
    const config = JSON.parse(readFileSync(configPath, "utf-8"));
    const shortcut = typeof config.shortcut === "string" ? config.shortcut.trim() : "";
    const fullscreenShortcut = typeof config.fullscreenShortcut === "string"
      ? config.fullscreenShortcut.trim()
      : "";
    return {
      shortcut: shortcut || DEFAULT_SHORTCUT,
      fullscreenShortcut: fullscreenShortcut || DEFAULT_FULLSCREEN_SHORTCUT,
    };
  } catch {
    return {
      shortcut: DEFAULT_SHORTCUT,
      fullscreenShortcut: DEFAULT_FULLSCREEN_SHORTCUT,
    };
  }
}

export default function sideChatExtension(pi: ExtensionAPI) {
  const config = loadConfig();
  const tracker = new FileActivityTracker();
  let activeOverlay: SideChatOverlay | null = null;
  let overlayFocus: PanelFocus | null = null;
  let lastMessages: AgentMessage[] | null = null;
  let lastForkedCount = 0;

  pi.on("tool_execution_start", (event, ctx) => {
    if (["write", "edit", "bash"].includes(event.toolName)) {
      const paths = extractWritePaths(event.toolName, event.args);
      paths.forEach((p) => tracker.trackWrite(p, ctx.cwd));
    }
  });

  const toggleSideChat = async (ctx: ExtensionContext) => {
    if (activeOverlay) {
      if (overlayFocus?.isFocused()) {
        overlayFocus.unfocus();
      } else {
        overlayFocus?.focus();
      }
      return;
    }
    return openSideChat(ctx);
  };

  const openSideChat = async (ctx: ExtensionContext, clear = false) => {
    if (!ctx.model) {
      ctx.ui.notify("Cannot open side chat: no model configured", "error");
      return;
    }

    const sessionContext = buildSessionContext(ctx.sessionManager.getEntries(), ctx.sessionManager.getLeafId());
    const forkContext: ForkContext = {
      messages: clear ? [] : (lastMessages ?? sessionContext.messages),
      restored: !clear && lastMessages !== null,
      forkedCount: lastForkedCount,
      model: ctx.model,
      systemPrompt: ctx.getSystemPrompt(),
      thinkingLevel: pi.getThinkingLevel(),
      cwd: ctx.cwd,
      extensionTools: getExtensionAgentTools(),
    };
    // Docked above the editor, the panel takes rows from the transcript instead of drawing over it.
    ctx.ui.setWidget(WIDGET_KEY, (tui: FocusTUI, theme) => {
      const parentFocus = currentFocus(tui);
      const panel: SideChatOverlay = new SideChatOverlay({
        tui,
        theme,
        forkContext,
        tracker,
        modelRegistry: ctx.modelRegistry,
        sessionManager: ctx.sessionManager,
        shortcut: config.shortcut,
        fullscreenShortcut: config.fullscreenShortcut,
        // The panel sizes itself from its display mode on each render.
        onDisplayModeChange: () => tui.requestRender(),
        onOverlapWarning: (path) => showOverlapWarning(ctx.ui, path),
        onUnfocus: () => overlayFocus?.unfocus(),
        onClose: (action, messages, forkedCount) => {
          lastMessages = action === "close" ? messages : null;
          lastForkedCount = action === "close" ? forkedCount : 0;
          overlayFocus?.unfocus();
          activeOverlay = null;
          overlayFocus = null;
          ctx.ui.setWidget(WIDGET_KEY, undefined);
          if (action === "refork") void openSideChat(ctx);
          if (action === "clear") void openSideChat(ctx, true);
        },
      });
      activeOverlay = panel;
      overlayFocus = getPanelFocus(tui, panel, parentFocus);
      overlayFocus.focus();
      return panel;
    }, { placement: "aboveEditor" });
  };

  pi.registerShortcut(config.shortcut, {
    description: "Toggle side chat focus (open if closed)",
    handler: toggleSideChat,
  });

  pi.registerShortcut(config.fullscreenShortcut, {
    description: "Toggle side chat fullscreen mode",
    handler: () => activeOverlay?.toggleDisplayMode(),
  });

  pi.registerCommand("side", {
    description: "Open side chat (fork conversation)",
    handler: (_, ctx) => toggleSideChat(ctx),
  });
}

function showOverlapWarning(ui: ExtensionUIContext, path: string): Promise<boolean> {
  return ui.confirm(
    "File Overlap",
    `Main agent has modified:\n  ${path}\n\nEditing may cause conflicts. Proceed?`
  );
}
