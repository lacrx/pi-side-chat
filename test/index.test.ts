import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import test from "node:test";
import { join } from "node:path";
import sideChatExtension from "../index.ts";

const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
const testAgentDir = mkdtempSync(join(tmpdir(), "pi-side-chat-test-"));

const TEST_MODEL = {
  id: "test",
  name: "test",
  api: "openai-completions",
  provider: "test",
  baseUrl: "",
  reasoning: false,
  input: ["text"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 1000,
  maxTokens: 100,
};
const TEST_THEME = { fg: (_color: string, text: string) => text };

// Kitty keyboard protocol encodings.
const ALT_SLASH = "\x1b[47;3u";
const ALT_SHIFT_M = "\x1b[77;4u";
const ALT_R = "\x1b[114;3u";
const ESC = "\x1b";

test.before(() => {
  process.env.PI_CODING_AGENT_DIR = testAgentDir;
});

test.after(() => {
  if (previousAgentDir === undefined) {
    delete process.env.PI_CODING_AGENT_DIR;
  } else {
    process.env.PI_CODING_AGENT_DIR = previousAgentDir;
  }
  rmSync(testAgentDir, { recursive: true, force: true });
});

type Panel = {
  focused: boolean;
  handleInput: (data: string) => void;
  render: (width: number) => string[];
  dispose: () => void;
};
type Focusable = { focused: boolean; handleInput: (data: string) => void };
type WidgetFactory = (tui: unknown, theme: unknown) => Panel;
type WidgetCall = { key: string; factory: WidgetFactory | undefined; placement?: string };

function createMainEditor(text: string) {
  return {
    focused: false,
    text,
    handleInput(data: string) { this.text += data; },
  };
}

function registerExtension() {
  // Use default shortcuts regardless of config written by earlier tests.
  rmSync(join(testAgentDir, "pi-side-chat.json"), { force: true });
  const commands = new Map<string, { handler: (args: string, context: unknown) => unknown }>();
  const shortcuts = new Map<string, { handler: (context: unknown) => unknown }>();
  const pi = {
    on: () => {},
    getThinkingLevel: () => "off",
    registerCommand: (name: string, definition: unknown) => {
      commands.set(name, definition as { handler: (args: string, context: unknown) => unknown });
    },
    registerShortcut: (name: string, definition: unknown) => {
      shortcuts.set(name, definition as { handler: (context: unknown) => unknown });
    },
  };
  sideChatExtension(pi as never);
  const command = commands.get("side");
  const toggleShortcut = shortcuts.get("alt+/");
  const fullscreenShortcut = shortcuts.get("alt+shift+m");
  assert.ok(command);
  assert.ok(toggleShortcut);
  assert.ok(fullscreenShortcut);
  return { command, toggleShortcut, fullscreenShortcut };
}

// A host that mounts widgets the way pi does: the factory runs at once with the TUI.
// `focusGetter` picks the accessor name, since Pi and OMP name it differently.
function createHost(rows: number, focusGetter: "getFocusedComponent" | "getFocused") {
  const mainEditor = createMainEditor("main draft");
  const widgets: WidgetCall[] = [];
  let mounted: Panel | null = null;
  let focused: Focusable | null = null;
  const moveFocus = (component: Focusable | null) => {
    if (focused) focused.focused = false;
    focused = component;
    if (component) component.focused = true;
  };
  moveFocus(mainEditor);
  const tui = {
    terminal: { rows, columns: 120 },
    requestRender: () => {},
    setFocus: moveFocus,
    [focusGetter]: () => focused,
  };
  const context = {
    model: TEST_MODEL,
    cwd: "/tmp",
    getSystemPrompt: () => "test",
    modelRegistry: { getApiKeyForProvider: async () => "test" },
    sessionManager: { getEntries: () => [], getLeafId: () => null },
    ui: {
      notify: () => {},
      confirm: async () => true,
      setWidget: (key: string, factory: WidgetFactory | undefined, options?: { placement?: string }) => {
        widgets.push({ key, factory, placement: options?.placement });
        mounted = factory ? factory(tui, TEST_THEME) : null;
      },
    },
  };
  return {
    context,
    mainEditor,
    widgets,
    get mounted() { return mounted; },
    get focused() { return focused; },
    type: (data: string) => focused?.handleInput(data),
  };
}

test("/side docks a 13/30-height panel above the editor and Alt+Shift+M expands it in place", async () => {
  const { command, fullscreenShortcut } = registerExtension();
  const host = createHost(42, "getFocusedComponent");

  await command.handler("", host.context);

  assert.deepEqual(host.widgets.map(({ key, placement }) => ({ key, placement })), [
    { key: "pi-side-chat", placement: "aboveEditor" },
  ]);
  const panel = host.mounted;
  assert.ok(panel);
  assert.equal(host.focused, panel);
  assert.equal(panel.render(120).length, 18);

  panel.handleInput(ALT_SHIFT_M);
  assert.equal(host.mounted, panel);
  assert.equal(panel.render(120).length, 35);
  await fullscreenShortcut.handler(host.context);
  assert.equal(panel.render(120).length, 18);

  panel.handleInput(ESC);
  assert.equal(host.mounted, null);
  assert.equal(host.focused, host.mainEditor);
  assert.deepEqual(host.widgets.at(-1), { key: "pi-side-chat", factory: undefined, placement: undefined });
});

for (const focusGetter of ["getFocusedComponent", "getFocused"] as const) {
  test(`focus moves between the panel and the main editor through ${focusGetter} and keeps both drafts`, async () => {
    const { command, toggleShortcut } = registerExtension();
    const host = createHost(40, focusGetter);

    await command.handler("", host.context);
    const panel = host.mounted;
    assert.ok(panel);
    assert.equal(host.focused, panel);

    host.type("side draft");
    await toggleShortcut.handler(host.context);
    assert.equal(host.focused, host.mainEditor);
    host.type(" main more");
    await toggleShortcut.handler(host.context);
    assert.equal(host.focused, panel);
    host.type(" side more");
    assert.match(panel.render(100).join("\n"), /side draft side more/);
    assert.doesNotMatch(panel.render(100).join("\n"), /main more/);
    assert.equal(host.mainEditor.text, "main draft main more");

    // The panel's own shortcut unfocuses the same way.
    host.type(ALT_SLASH);
    assert.equal(host.focused, host.mainEditor);
    panel.dispose();
    assert.equal(host.mounted, null);
  });
}

test("Alt+R reforks by remounting a fresh panel in the same slot", async () => {
  const { command } = registerExtension();
  const host = createHost(40, "getFocusedComponent");

  await command.handler("", host.context);
  const first = host.mounted;
  assert.ok(first);
  first.handleInput(ALT_R);

  const second = host.mounted;
  assert.ok(second);
  assert.notEqual(second, first);
  assert.equal(host.focused, second);
  assert.deepEqual(host.widgets.map(({ factory }) => factory !== undefined), [true, false, true]);
  second.dispose();
});

test("loads custom shortcuts from the agent dir config", () => {
  writeFileSync(
    join(testAgentDir, "pi-side-chat.json"),
    JSON.stringify({ shortcut: "ctrl+\\", fullscreenShortcut: "ctrl+space" }),
  );

  const shortcuts = new Map<string, unknown>();
  const pi = {
    on: () => {},
    registerCommand: () => {},
    registerShortcut: (name: string, definition: unknown) => {
      shortcuts.set(name, definition);
    },
  };

  sideChatExtension(pi as never);

  assert.ok(shortcuts.has("ctrl+\\"));
  assert.ok(shortcuts.has("ctrl+space"));
  assert.equal(shortcuts.has("alt+/"), false);
  assert.equal(shortcuts.has("alt+shift+m"), false);
});
