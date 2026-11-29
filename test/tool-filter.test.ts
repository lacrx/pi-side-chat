import assert from "node:assert/strict";
import test from "node:test";
import { filterSideChatExtensionTools } from "../tool-wrapper.ts";

test("side chat keeps lookup tools and drops tools that launch or change work", () => {
  const names = [
    "web_search", "fetch_content", "get_search_content", "source_check",
    "subagent", "codemode", "todo", "contact_supervisor", "structured_output",
  ];
  const kept = filterSideChatExtensionTools(names.map((name) => ({ name }))).map((tool) => tool.name);
  assert.deepEqual(kept, ["web_search", "fetch_content", "get_search_content", "source_check"]);
});
