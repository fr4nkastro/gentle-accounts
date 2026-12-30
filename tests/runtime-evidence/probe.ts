import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";

type Input = { sessionId: string; generation: number; attachment: string; model: string; profile: string; defaultProfile: string; nonce: string; scenario: string };
type Result = { authorized: false; reason: string; prompts: number; transport?: string; syntheticSelection?: string };

export async function runProbe(input: Input): Promise<Result> {
  const reject = (reason: string): Result => ({ authorized: false, reason, prompts: 0 });
  try {
    const challenge = randomBytes(32).toString("hex");
    const replies = await new Promise<any[] | null>((resolve, rejectPromise) => {
      const child = spawn(process.execPath, ["--import", "tsx", fileURLToPath(new URL("./producer.ts", import.meta.url))], {
        env: { PATH: "/usr/bin:/bin" }, stdio: ["pipe", "pipe", "pipe"],
      });
      let stdout = "";
      let stderr = "";
      const timer = setTimeout(() => { child.kill(); rejectPromise(new Error("producer-timeout")); }, 2000);
      child.stdout.setEncoding("utf8");
      child.stderr.setEncoding("utf8");
      child.stdout.on("data", chunk => { stdout += chunk; if (stdout.length > 16384) child.kill(); });
      child.stderr.on("data", chunk => { stderr += chunk; if (stderr.length > 16384) child.kill(); });
      child.on("error", error => { clearTimeout(timer); rejectPromise(error); });
      child.on("close", code => {
        clearTimeout(timer);
        if (code !== 0) return rejectPromise(new Error("producer-failed"));
        if (stdout.length === 0) return resolve(null);
        try { resolve(JSON.parse(stdout)); } catch { rejectPromise(new Error("invalid-response")); }
      });
      child.stdin.on("error", () => {});
      child.stdin.end(JSON.stringify({ ...input, challenges: input.scenario === "replay" ? [challenge, challenge] : [challenge] }));
    });
    if (replies === null) return { ...reject("no-producer"), transport: "parent-spawned-ipc" };
    if (!Array.isArray(replies)) return reject("invalid-response");
    const response = replies.at(-1);
    if (!response || typeof response !== "object") return reject("invalid-response");
    if (response.error === "replay") return reject("replay");
    if (response.nonce !== input.nonce || response.challenge !== challenge) return reject("nonce-mismatch");
    if (response.sessionId !== input.sessionId || response.generation !== input.generation) return reject("session-mismatch");
    if (response.attachment !== input.attachment) return reject("attachment-mismatch");
    if (!response.alive) return reject("shutdown");
    if (response.model !== input.model) return reject("model-mismatch");
    if (response.mcp === "failed") return reject("mcp-failure");
    if (response.selectionRequired === true && response.selection === undefined) return reject("selection-required");
    if (response.selection !== input.profile) return { ...reject("selection-mismatch"), syntheticSelection: typeof response.selection === "string" ? response.selection : undefined };
    return { transport: "parent-spawned-ipc", syntheticSelection: response.selection, prompts: response.prompts, authorized: false, reason: "live-runtime-unproven" };
  } catch {
    return reject("producer-unavailable");
  }
}
