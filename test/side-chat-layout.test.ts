import assert from "node:assert/strict";
import test from "node:test";
import {
  getMaxEditorLines,
  getMaxMessageLines,
  getPanelHeight,
  type DisplayMode,
} from "../side-chat-layout.ts";

const cases: Array<{ mode: DisplayMode; rows: number; editorLines: number; expected: number }> = [
  { mode: "compact", rows: 40, editorLines: 1, expected: 9 },
  { mode: "compact", rows: 60, editorLines: 1, expected: 18 },
  { mode: "compact", rows: 40, editorLines: 4, expected: 6 },
  { mode: "fullscreen", rows: 40, editorLines: 1, expected: 25 },
  { mode: "fullscreen", rows: 40, editorLines: 4, expected: 22 },
  { mode: "compact", rows: 10, editorLines: 4, expected: 3 },
  { mode: "fullscreen", rows: 10, editorLines: 4, expected: 0 },
];

for (const value of cases) {
  test(`${value.mode} budget at ${value.rows} rows with ${value.editorLines} editor lines`, () => {
    assert.equal(getMaxMessageLines(value.rows, value.mode, value.editorLines), value.expected);
  });
}

test("docked panel is 13/30 of the terminal; expanded leaves pi's input rows", () => {
  assert.equal(getPanelHeight(42, "compact"), 18);
  assert.equal(getPanelHeight(40, "compact"), 17);
  assert.equal(getPanelHeight(30, "compact"), 14);
  assert.equal(getPanelHeight(40, "fullscreen"), 33);
  assert.equal(getPanelHeight(4, "fullscreen"), 0);
  // Short terminals get the 14-row floor, then shrink to keep pi's editor, never below a whole frame.
  assert.equal(getPanelHeight(24, "compact"), 14);
  assert.equal(getPanelHeight(20, "compact"), 13);
  assert.equal(getPanelHeight(10, "compact"), 11);
});

test("a long draft gets only the editor rows that leave the frame and three messages intact", () => {
  assert.equal(getMaxEditorLines(42, "compact"), 8);
  assert.equal(getMaxEditorLines(24, "compact"), 4);
  assert.equal(getMaxEditorLines(40, "fullscreen"), 26);
  assert.equal(getMaxEditorLines(4, "fullscreen"), 1);
});
