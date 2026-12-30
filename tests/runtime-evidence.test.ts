import { test } from "node:test";
import assert from "node:assert/strict";
import { runProbe } from "./runtime-evidence/probe.ts";

const valid = { sessionId: "synthetic-session", generation: 1, attachment: "synthetic-attachment", model: "synthetic-model", profile: "selected", nonce: "synthetic-nonce", defaultProfile: "wrong" };

test("fixture producer applies explicit selection, independently of the wrong default and matching model", async () => {
  const result = await runProbe({ ...valid, scenario: "valid" });
  assert.equal(result.transport, "parent-spawned-ipc");
  assert.equal(result.syntheticSelection, "selected");
  assert.equal(result.prompts, 0);
  assert.equal(result.authorized, false);
  assert.equal(result.reason, "live-runtime-unproven");
});

test("fresh unbound fixture selects the startup default without prompting", async () => {
  const result = await runProbe({ ...valid, scenario: "fresh-unbound" });
  assert.equal(result.syntheticSelection, "wrong");
  assert.equal(result.prompts, 0);
  assert.equal(result.reason, "selection-mismatch");
  assert.equal(result.authorized, false);
});

test("resume without a binding refuses selection rather than applying the default", async () => {
  const result = await runProbe({ ...valid, scenario: "resume-unbound" });
  assert.equal(result.reason, "selection-required");
  assert.equal(result.syntheticSelection, undefined);
  assert.equal(result.prompts, 0);
  assert.equal(result.authorized, false);
});

test("an empty closed producer pipe fails closed", async () => {
  const result = await runProbe({ ...valid, scenario: "no-producer" });
  assert.equal(result.transport, "parent-spawned-ipc");
  assert.equal(result.reason, "no-producer");
  assert.equal(result.authorized, false);
  assert.equal(result.prompts, 0);
});

test("each invalid condition is rejected for its own cause", async () => {
  for (const [scenario, reason] of Object.entries({ "wrong-nonce": "nonce-mismatch", replay: "replay", "other-attachment": "attachment-mismatch", "other-session": "session-mismatch", "other-generation": "session-mismatch", "other-selection": "selection-mismatch", shutdown: "shutdown", "model-change": "model-mismatch", "mcp-failure": "mcp-failure" })) {
    const result = await runProbe({ ...valid, scenario });
    assert.equal(result.authorized, false, scenario);
    assert.equal(result.reason, reason, scenario);
    assert.equal(result.prompts, 0, scenario);
  }
});
