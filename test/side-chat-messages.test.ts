import assert from "node:assert/strict";
import test from "node:test";
import { markFramingMessage, SideChatMessages } from "../side-chat-messages.ts";

const theme = { fg: (_color: string, text: string) => text };

test("viewport resize clamps scroll offset without resetting it", () => {
  const messages = new SideChatMessages(theme as never, 5);
  messages.setMessages(Array.from({ length: 20 }, (_, index) => ({
    role: "user" as const,
    content: `message ${index}`,
    timestamp: index,
  })));
  messages.render(40);

  const state = messages as unknown as { scrollOffset: number };
  messages.handleInput("\x1b[5~");
  messages.handleInput("\x1b[5~");
  assert.equal(state.scrollOffset, 10);

  messages.setMaxVisibleLines(10);
  assert.equal(state.scrollOffset, 10);
  messages.setMaxVisibleLines(35);
  assert.equal(state.scrollOffset, 5);
  messages.setMaxVisibleLines(5);
  assert.equal(state.scrollOffset, 5);
});

test("framing message is sent to the agent but not rendered as a chat bubble", () => {
  const messages = new SideChatMessages(theme as never, 10);
  messages.setMessages([
    markFramingMessage({ role: "user", content: "reference only", timestamp: 1 }),
    { role: "user", content: "latest side question", timestamp: 2 },
  ]);

  const rendered = messages.render(80).join("\n");
  assert.doesNotMatch(rendered, /reference only/);
  assert.match(rendered, /latest side question/);
});

test("forked main context collapses behind one marker line and Ctrl+O expands it", () => {
  const messages = new SideChatMessages(theme as never, 20);
  messages.setForkedCount(2);
  messages.setMessages([
    { role: "user", content: "main question", timestamp: 1 },
    { role: "user", content: "main follow-up", timestamp: 2 },
    markFramingMessage({ role: "user", content: "reference only", timestamp: 3 }),
    { role: "user", content: "side question", timestamp: 4 },
  ]);

  const collapsed = messages.render(80).join("\n");
  assert.match(collapsed, /▸ Forked from main · 2 messages \(Ctrl\+O show\)/);
  assert.doesNotMatch(collapsed, /main question|main follow-up|reference only/);
  assert.match(collapsed, /side question/);

  assert.equal(messages.handleInput("\x0f"), true);
  const expanded = messages.render(80).join("\n");
  assert.match(expanded, /▾ Forked from main · 2 messages \(Ctrl\+O hide\)/);
  assert.match(expanded, /main question[\s\S]*main follow-up[\s\S]*side question/);
  assert.doesNotMatch(expanded, /reference only/);
});

test("no marker and Ctrl+O passes through when nothing was forked", () => {
  const messages = new SideChatMessages(theme as never, 20);
  messages.setMessages([{ role: "user", content: "side question", timestamp: 1 }]);
  assert.doesNotMatch(messages.render(80).join("\n"), /Forked from main/);
  assert.equal(messages.handleInput("\x0f"), false);
});

test("assistant markdown renders through the markdown theme instead of raw syntax", () => {
  const id = (t: string) => t;
  const mdTheme = {
    heading: id, link: id, linkUrl: id, code: (t: string) => `<code>${t}</code>`, codeBlock: id, codeBlockBorder: id,
    quote: id, quoteBorder: id, hr: id, listBullet: id, bold: (t: string) => `<b>${t}</b>`, italic: id,
    strikethrough: id, underline: id,
  };
  const messages = new SideChatMessages(theme as never, 20, mdTheme);
  messages.setMessages([
    { role: "assistant", content: [{ type: "text", text: "- **New:** see `data.ca.gov`" }], timestamp: 1 } as never,
  ]);
  const rendered = messages.render(60).join("\n");
  assert.match(rendered, /<b>New:<\/b>/);
  assert.match(rendered, /<code>data\.ca\.gov<\/code>/);
  assert.doesNotMatch(rendered, /\*\*|\[Assistant\]/);
});

test("spinner status drops the dot; tool status keeps it", () => {
  const messages = new SideChatMessages(theme as never, 10);
  messages.setToolStatus("⠋ Working...", false);
  assert.doesNotMatch(messages.render(40).join("\n"), /●/);
  messages.setToolStatus("Running bash...");
  assert.match(messages.render(40).join("\n"), /● Running bash/);
});
