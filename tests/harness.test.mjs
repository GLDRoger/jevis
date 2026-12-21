import assert from "node:assert/strict";
import { test } from "node:test";
import { harnessOf } from "../src/context.mjs";

test("harness: a Claude Code transcript wins even when the event names a model", () => {
  const claude = { transcript_path: "/Users/x/.claude/projects/-a/s.jsonl", model: "claude-opus-5-5" };
  assert.deepEqual(harnessOf(claude), { harness: "Claude Code", model: "claude-opus-5-5" });
  assert.equal(harnessOf({ permission_mode: "default" }).harness, "Claude Code");
  assert.deepEqual(harnessOf({ permission_mode: "default", model: "claude-fable-5-2" }), { harness: "Claude Code", model: "claude-fable-5-2" });
  assert.deepEqual(harnessOf({ model: "gpt-6.1-sol", transcript_path: "/Users/x/.codex/sessions/r.jsonl" }), { harness: "Codex", model: "gpt-6.1-sol" });
});

test("harness: Codex stays Codex even when permission_mode is present", () => {
  assert.deepEqual(
    harnessOf({ model: "gpt-6.3-astra", permission_mode: "default", transcript_path: "/Users/x/.codex/sessions/2026/r.jsonl" }),
    { harness: "Codex", model: "gpt-6.3-astra" },
  );
  assert.deepEqual(
    harnessOf({ model: "gpt-6.3-astra", permission_mode: "default" }),
    { harness: "Codex", model: "gpt-6.3-astra" },
  );
  assert.deepEqual(
    harnessOf({ permission_mode: "default", turn_id: "turn-42" }),
    { harness: "Codex", model: null },
  );
});
