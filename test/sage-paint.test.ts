import assert from "node:assert/strict";
import test from "node:test";
import type { Theme } from "@mariozechner/pi-coding-agent";
import { sagePaint } from "../side-chat-overlay.ts";

test("sage paints truecolor by default and index 109 on 256-colour terminals", () => {
  const truecolor = { getColorMode: () => "truecolor" } as unknown as Theme;
  const indexed = { getColorMode: () => "256color" } as unknown as Theme;
  assert.equal(sagePaint(truecolor)("x"), "\x1b[38;2;125;175;156mx\x1b[39m");
  assert.equal(sagePaint(indexed)("x"), "\x1b[38;5;109mx\x1b[39m");
});
