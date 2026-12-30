// Fictional state only: this process is not an Accounts or Pi runtime.
import { readSessionAccount, sessionAccountEntry, SESSION_ACCOUNT_ENTRY } from "../../src/session-binding.ts";

let input = "";
for await (const chunk of process.stdin) input += chunk;
const request = JSON.parse(input);
if (request.scenario !== "no-producer") {
const entries = request.scenario === "fresh-unbound" || request.scenario === "resume-unbound" ? [] : [{ type: "custom", customType: SESSION_ACCOUNT_ENTRY, data: sessionAccountEntry(request.profile) }];
const bound = readSessionAccount(entries);
const selectionRequired = request.scenario === "resume-unbound" && bound === undefined;
const applied = selectionRequired ? undefined : bound ?? request.defaultProfile;
const seen = new Set<string>();
const replies = request.challenges.map((challenge: string) => {
  if (seen.has(challenge)) return { error: "replay" };
  seen.add(challenge);
  return {
    nonce: request.scenario === "wrong-nonce" ? "incorrect" : request.nonce,
    challenge,
    sessionId: request.scenario === "other-session" ? "different" : request.sessionId,
    generation: request.scenario === "other-generation" ? request.generation + 1 : request.generation,
    attachment: request.scenario === "other-attachment" ? "different" : request.attachment,
    model: request.scenario === "model-change" ? "different" : request.model,
    selection: request.scenario === "other-selection" ? "different" : applied,
    selectionRequired,
    alive: request.scenario !== "shutdown",
    mcp: request.scenario === "mcp-failure" ? "failed" : "unproven",
    prompts: 0,
  };
});
process.stdout.write(JSON.stringify(replies));
}
