export type DisplayMode = "compact" | "fullscreen";

const FIXED_CHROME_LINES = 7;
const MIN_COMPACT_MESSAGE_LINES = 3;
// Smallest docked panel that still shows its whole frame: chrome, one editor line, three message lines.
const MIN_COMPACT_PANEL_ROWS = FIXED_CHROME_LINES + 1 + MIN_COMPACT_MESSAGE_LINES;
// Rows pi keeps when the panel is expanded: one transcript row, the widget spacer,
// a three-row editor and a two-row footer. Measured in a live pi 1.10.0.
const EXPANDED_RESERVED_ROWS = 7;

/** Total panel height: a third of the terminal docked, or all but pi's input rows expanded. */
export function getPanelHeight(terminalRows: number, mode: DisplayMode): number {
  return mode === "fullscreen"
    ? Math.max(0, terminalRows - EXPANDED_RESERVED_ROWS)
    : Math.max(MIN_COMPACT_PANEL_ROWS, Math.floor(terminalRows / 3));
}

function minimumMessageLines(mode: DisplayMode): number {
  return mode === "fullscreen" ? 0 : MIN_COMPACT_MESSAGE_LINES;
}

/** Editor rows that fit beside the frame and the minimum transcript, so a long draft never clips the frame. */
export function getMaxEditorLines(terminalRows: number, mode: DisplayMode): number {
  return Math.max(1, getPanelHeight(terminalRows, mode) - FIXED_CHROME_LINES - minimumMessageLines(mode));
}

export function getMaxMessageLines(
  terminalRows: number,
  mode: DisplayMode,
  editorLines: number,
): number {
  return Math.max(
    minimumMessageLines(mode),
    getPanelHeight(terminalRows, mode) - editorLines - FIXED_CHROME_LINES,
  );
}
