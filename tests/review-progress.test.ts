import { expect, test } from "bun:test";
import { ReviewProgress } from "../src/review-progress.ts";

test("progress counts unique completed reads, tool calls per session, and skipped verification", () => {
  const lines: string[] = [];
  const progress = new ReviewProgress((line) => lines.push(line));
  progress.checkoutDone(2);
  const notify = progress.session("/repo", 1, 1);
  notify({
    toolCallId: "1",
    kind: "read",
    locations: [{ path: "a" }, { path: "/repo/a" }, { path: "b" }],
  });
  notify({ toolCallId: "1", status: "completed" });
  notify({ toolCallId: "1", status: "completed" });
  notify({
    toolCallId: "2",
    kind: "read",
    locations: [{ path: "c" }],
    status: "failed",
  });
  notify({
    toolCallId: "3",
    kind: "search",
    locations: [{ path: "d" }],
    status: "completed",
  });
  progress.publishing();
  const metrics = progress.finish({
    candidates: 0,
    confirmed: 0,
    refuted: 0,
    insufficientEvidence: 0,
  });
  expect(lines.some((line) => line.includes("Publication"))).toBe(true);
  expect(metrics).toMatchObject({
    toolCalls: 3,
    filesRead: 2,
    verificationMs: 0,
  });
  expect(lines.join(" ")).not.toContain("/repo/");
});
