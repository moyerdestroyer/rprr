import { expect, test } from "bun:test";
import { reviewLink } from "../src/review-link.ts";
import type { ReviewJob } from "../src/state.ts";
import { reviewUrl } from "../src/terminal.ts";

test("draft links open the Files changed tab and submitted reviews keep their anchor", () => {
  const prUrl = "https://github.com/org/repo/pull/12";
  expect(reviewLink(prUrl, { id: 42, state: "PENDING" })).toBe(
    `${prUrl}/files`,
  );
  expect(reviewLink(prUrl, { id: 42, state: "COMMENTED" })).toBe(
    `${prUrl}#pullrequestreview-42`,
  );
});

test("tracked jobs link to where their review can be opened", () => {
  const job: ReviewJob = {
    id: 1,
    repository: "org/repo",
    pr_number: 12,
    head_sha: "a".repeat(40),
    base_sha: null,
    status: "completed",
    started_at: null,
    completed_at: null,
    review_id: 42,
    review_state: "PENDING",
    error: null,
  };
  expect(reviewUrl(job)).toBe("https://github.com/org/repo/pull/12/files");
  expect(reviewUrl({ ...job, review_state: "COMMENTED" })).toBe(
    "https://github.com/org/repo/pull/12#pullrequestreview-42",
  );
});
