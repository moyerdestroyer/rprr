import { resolve } from "node:path";
import type { ToolCallUpdate } from "@agentclientprotocol/sdk";
import type { diagnostics } from "./verification.ts";

type Stage = "Checkout" | "Discovery" | "Verification" | "Publication";
type Counts = Omit<ReturnType<typeof diagnostics>, "verdicts">;

function duration(ms: number) {
  if (ms < 1000) return `${ms}ms`;
  const seconds = Math.floor(ms / 1000);
  return seconds < 60
    ? `${seconds}s`
    : `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
}

// ACP updates can omit earlier fields. Keep only metadata used for counting.
function mergeToolUpdate(
  prior: ToolCallUpdate | undefined,
  event: ToolCallUpdate,
) {
  const call: ToolCallUpdate = prior ?? { toolCallId: event.toolCallId };
  if (event.kind !== undefined) call.kind = event.kind;
  if (event.status !== undefined) call.status = event.status;
  if (event.locations !== undefined) call.locations = event.locations;
  return call;
}

export class ReviewProgress {
  private readonly start = performance.now();
  private since = this.start;
  private stage: Stage = "Checkout";
  private detail = "";
  private readonly times = {
    Checkout: 0,
    Discovery: 0,
    Verification: 0,
    Publication: 0,
  };
  private readonly files = new Set<string>();
  private tools = 0;
  private changed = 0;
  private readonly timer: ReturnType<typeof setInterval>;

  constructor(private readonly report: (line: string) => void) {
    this.tick();
    this.timer = setInterval(() => this.tick(), 30_000);
  }

  private elapsed() {
    return Math.round(performance.now() - this.start);
  }

  private activity() {
    return `tool calls ${this.tools} · files read ${this.files.size}`;
  }

  private tick() {
    this.report(
      `${this.stage}${this.detail} · ${duration(this.elapsed())} elapsed · ${this.activity()}`,
    );
  }

  private transition(stage: Stage) {
    const now = performance.now();
    this.times[this.stage] += now - this.since;
    this.since = now;
    this.stage = stage;
  }

  checkoutDone(changed: number) {
    this.changed = changed;
    this.transition("Discovery");
  }

  session(cwd: string, chunk: number, total: number, candidates?: number) {
    const stage = candidates === undefined ? "Discovery" : "Verification";
    this.transition(stage);
    this.detail =
      ` · chunk ${chunk}/${total} · changed files ${this.changed}` +
      (candidates === undefined ? "" : ` · candidates ${candidates}`);
    this.tick();
    // Tool IDs are local to each ACP session.
    const calls = new Map<string, ToolCallUpdate>();
    return (event: ToolCallUpdate) => {
      const prior = calls.get(event.toolCallId);
      if (!prior) this.tools++;
      const call = mergeToolUpdate(prior, event);
      calls.set(call.toolCallId, call);
      if (call.kind === "read" && call.status === "completed") {
        for (const location of call.locations ?? [])
          this.files.add(resolve(cwd, location.path));
      }
    };
  }

  publishing() {
    this.transition("Publication");
    this.detail = "";
    this.tick();
  }

  finish(counts?: Counts) {
    clearInterval(this.timer);
    this.transition(this.stage);
    const metrics = {
      elapsedMs: this.elapsed(),
      discoveryMs: Math.round(this.times.Discovery),
      verificationMs: Math.round(this.times.Verification),
      checkoutMs: Math.round(this.times.Checkout),
      publicationMs: Math.round(this.times.Publication),
      changedFiles: this.changed,
      filesRead: this.files.size,
      toolCalls: this.tools,
      ...(counts
        ? {
            candidates: counts.candidates,
            confirmed: counts.confirmed,
            refuted: counts.refuted,
            insufficientEvidence: counts.insufficientEvidence,
          }
        : {}),
    };
    const outcome = counts
      ? "Review complete"
      : `Failed during ${this.stage.toLowerCase()}${this.detail}`;
    const findings = counts
      ? `\n  candidates ${counts.candidates} · confirmed ${counts.confirmed} · refuted ${counts.refuted} · insufficient evidence ${counts.insufficientEvidence}`
      : "";
    this.report(
      `${outcome} · ${duration(metrics.elapsedMs)} elapsed\n  discovery ${duration(metrics.discoveryMs)} · verification ${duration(metrics.verificationMs)}\n  changed files ${this.changed} · ${this.activity()}${findings}`,
    );
    return metrics;
  }
}
