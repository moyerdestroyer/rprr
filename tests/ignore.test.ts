import { expect, test } from "bun:test";
import type { PullRequest } from "../src/github.ts";
import { ignoredByPoll, parseIgnoredPullRequest } from "../src/ignore.ts";

const pr: PullRequest = {
  url: "https://github.com/org/repo/pull/12",
  repository: "org/repo",
  number: 12,
  title: "Change",
  state: "OPEN",
  body: null,
  author: "Lonerockpoint-Bot",
  headRefOid: "a".repeat(40),
  baseRefOid: "b".repeat(40),
};

test("poll ignore selectors accept URLs and OWNER/REPO#NUMBER", () => {
  expect(parseIgnoredPullRequest("org/repo#12")).toEqual({
    repository: "org/repo",
    number: 12,
  });
  expect(
    parseIgnoredPullRequest("https://github.com/org/repo/pull/12"),
  ).toEqual({ repository: "org/repo", number: 12 });
  expect(() => parseIgnoredPullRequest("12")).toThrow();
});

test("poll ignores matching authors, repositories, and pull requests", () => {
  expect(ignoredByPoll(pr, { trigger: "review-request" })).toBe(false);
  expect(
    ignoredByPoll(pr, {
      trigger: "review-request",
      ignoreAuthors: ["lonerockpoint-bot"],
    }),
  ).toBe(true);
  expect(
    ignoredByPoll(pr, {
      trigger: "review-request",
      ignoreRepositories: ["ORG/REPO"],
    }),
  ).toBe(true);
  expect(
    ignoredByPoll(pr, {
      trigger: "review-request",
      ignorePullRequests: ["https://github.com/org/repo/pull/12"],
    }),
  ).toBe(true);
  expect(
    ignoredByPoll(pr, {
      trigger: "review-request",
      ignoreAuthors: ["someone-else"],
      ignoreRepositories: ["other/repo"],
      ignorePullRequests: ["org/repo#13"],
    }),
  ).toBe(false);
});
