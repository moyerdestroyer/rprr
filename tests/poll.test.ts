import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Config } from "../src/config.ts";
import type { PullRequest, RemoteReview } from "../src/github.ts";
import { pollRequested } from "../src/poll.ts";
import { ReviewLimitError } from "../src/review-plan.ts";
import { ReviewStore } from "../src/state.ts";

const directories: string[] = [];
afterEach(async () => {
  await Promise.all(
    directories
      .splice(0)
      .map((path) => rm(path, { recursive: true, force: true })),
  );
});

async function storePath(): Promise<string> {
  const path = await mkdtemp(join(tmpdir(), "rprr-poll-test-"));
  directories.push(path);
  return join(path, "reviews.sqlite");
}

const config: Config = {
  schemaVersion: 1,
  agent: { command: "fixture", args: [] },
  github: { trigger: "review-request" },
  review: { timeoutSeconds: 30, maxFindings: 20 },
};

const pr: PullRequest = {
  url: "https://github.com/org/repo/pull/12",
  repository: "org/repo",
  number: 12,
  title: "Change",
  state: "OPEN",
  body: null,
  author: "author",
  headRefOid: "a".repeat(40),
  baseRefOid: "b".repeat(40),
};

test("oversized reviews stay blocked until inputs change or a remote draft is recovered", async () => {
  const store = await ReviewStore.open(await storePath());
  let current = pr;
  let calls = 0;
  let posted: RemoteReview | undefined;
  const deps = {
    load: async () => current,
    requested: async () => true,
    existing: async () => posted,
    review: async () => {
      calls++;
      throw new ReviewLimitError("Too large");
    },
  };
  try {
    expect(
      (await pollRequested([pr.url], "ryan", config, store, deps)).failed,
    ).toHaveLength(1);
    expect(store.recent()[0]?.status).toBe("blocked");
    expect((await pollRequested([], "ryan", config, store, deps)).skipped).toBe(
      1,
    );
    expect(calls).toBe(1);
    current = { ...pr, baseRefOid: "c".repeat(40) };
    await pollRequested([], "ryan", config, store, deps);
    expect(calls).toBe(2);
    current = { ...current, headRefOid: "d".repeat(40) };
    await pollRequested([pr.url], "ryan", config, store, deps);
    expect(calls).toBe(3);
    const changed = {
      ...config,
      review: { ...config.review, excludePaths: ["**/*.map"] },
    };
    await pollRequested([], "ryan", changed, store, deps);
    expect(calls).toBe(4);
    posted = {
      id: 42,
      url: pr.url,
      state: "PENDING",
      baseSha: current.baseRefOid,
    };
    expect(
      (await pollRequested([], "ryan", changed, store, deps)).completed,
    ).toBe(1);
    expect(store.recent()[0]?.status).toBe("completed");
    expect(calls).toBe(4);
  } finally {
    store.close();
  }
});

test("a review that omits files completes instead of staying blocked", async () => {
  const store = await ReviewStore.open(await storePath());
  const deps = {
    load: async () => pr,
    requested: async () => true,
    existing: async () => undefined,
    review: async () => ({
      postedReview: {
        id: 7,
        url: `${pr.url}#pullrequestreview-7`,
        state: "PENDING" as const,
        baseSha: pr.baseRefOid,
      },
    }),
  };
  try {
    expect(
      (await pollRequested([pr.url], "ryan", config, store, deps)).completed,
    ).toBe(1);
    expect(store.recent()[0]?.status).toBe("completed");
  } finally {
    store.close();
  }
});

test("claims each head once, retries failures, and recovers posted reviews", async () => {
  const path = await storePath();
  const store = await ReviewStore.open(path);
  let current = pr;
  let requested = true;
  let posted: RemoteReview | undefined;
  let reviewCalls = 0;
  let failReview = false;
  const notifications: string[] = [];
  const deps = {
    load: async () => current,
    requested: async () => requested,
    existing: async () => posted,
    notify: async (requestedPr: PullRequest) => {
      notifications.push(requestedPr.url);
    },
    review: async (
      _url: string,
      _config: Config,
      _mode?: "draft" | "publish" | "dry-run",
      before?: (pr: PullRequest) => Promise<void>,
    ) => {
      reviewCalls++;
      await before?.(current);
      if (failReview) throw new Error("agent failed");
      posted = {
        id: reviewCalls,
        url: `${current.url}#pullrequestreview-${reviewCalls}`,
        state: "PENDING",
        baseSha: current.baseRefOid,
      };
      return {
        url: current.url,
        repository: current.repository,
        number: current.number,
        head: current.headRefOid,
        base: current.baseRefOid,
        review: { summary: "Clear", findings: [] },
        postedReview: posted,
      };
    },
  };
  try {
    expect(
      (await pollRequested([pr.url], "ryan", config, store, deps)).completed,
    ).toBe(1);
    expect(
      (await pollRequested([pr.url], "ryan", config, store, deps)).skipped,
    ).toBe(1);
    expect(reviewCalls).toBe(1);
    expect(notifications).toEqual([pr.url]);
    expect(store.drafts()).toHaveLength(1);

    current = { ...pr, headRefOid: "c".repeat(40) };
    posted = undefined;
    failReview = true;
    expect(
      (await pollRequested([pr.url], "ryan", config, store, deps)).failed[0]
        ?.error,
    ).toBe("agent failed");
    expect(store.recent()[0]?.status).toBe("failed");
    failReview = false;
    expect(
      (await pollRequested([pr.url], "ryan", config, store, deps)).completed,
    ).toBe(1);
    expect(store.recent()[0]?.review_id).toBe(3);
    expect(store.recent()[0]?.review_state).toBe("PENDING");
    expect(notifications).toHaveLength(2);

    current = { ...pr, headRefOid: "d".repeat(40) };
    posted = {
      id: 99,
      url: `${pr.url}#pullrequestreview-99`,
      state: "PENDING",
      baseSha: current.baseRefOid,
    };
    requested = false;
    expect(
      (await pollRequested([], "ryan", config, store, deps)).completed,
    ).toBe(0);
    const claim = store.claim(
      current.repository,
      current.number,
      current.headRefOid,
      "ryan",
      30,
    );
    if (!claim) throw new Error("Expected claim");
    store.fail(claim, "crash after publish");
    expect(
      (await pollRequested([], "ryan", config, store, deps)).completed,
    ).toBe(1);
    expect(store.recent()[0]?.review_id).toBe(99);
    expect(reviewCalls).toBe(3);
    expect(notifications).toHaveLength(3);
  } finally {
    store.close();
  }
});

test("stale claims can be reclaimed without an old worker completing them", async () => {
  const path = await storePath();
  const store = await ReviewStore.open(path);
  try {
    const old = store.claim("org/repo", 1, "head", "ryan", 30);
    if (!old) throw new Error("Expected claim");
    expect(store.claim("org/repo", 1, "head", "ryan", 30)).toBeUndefined();
    const db = new Database(path);
    db.query("UPDATE reviews SET started_at = ? WHERE id = ?").run(
      "2000-01-01T00:00:00.000Z",
      old.id,
    );
    db.close();
    expect(store.recoverable(30)).toEqual([
      "https://github.com/org/repo/pull/1",
    ]);
    store.recordProgress(old, "first");
    const next = store.claim("org/repo", 1, "head", "ryan", 30);
    if (!next) throw new Error("Expected replacement claim");
    expect(store.recent()[0]?.progress).toBeNull();
    store.recordProgress(next, "new attempt");
    store.recordProgress(old, "late update");
    expect(store.recent()[0]?.progress).toBe("new attempt");
    expect(store.isActive(old)).toBe(false);
    expect(store.isActive(next)).toBe(true);
    expect(() => store.complete(old, 1)).toThrow();
    store.complete(next, 2);
    expect(store.claim("org/repo", 1, "head", "ryan", 30)).toBeUndefined();
  } finally {
    store.close();
  }
});

test("withdrawn requests do not publish", async () => {
  const store = await ReviewStore.open(await storePath());
  let checks = 0;
  const deps = {
    load: async () => pr,
    requested: async () => ++checks === 1,
    existing: async () => undefined,
    review: async (
      _url: string,
      _config: Config,
      _mode?: "draft" | "publish" | "dry-run",
      before?: (pr: PullRequest) => Promise<void>,
    ) => {
      await before?.(pr);
      throw new Error("Should not publish");
    },
  };
  try {
    const result = await pollRequested([pr.url], "ryan", config, store, deps);
    expect(result.failed[0]?.error).toBe("Review request was withdrawn");
    expect(store.recent()[0]?.status).toBe("failed");
  } finally {
    store.close();
  }
});

test("the first poll drafts two existing requests even if desktop notification fails", async () => {
  const store = await ReviewStore.open(await storePath());
  const second = {
    ...pr,
    number: 13,
    url: "https://github.com/org/repo/pull/13",
  };
  const reviewed: string[] = [];
  const deps = {
    load: async (url: string) => (url === second.url ? second : pr),
    requested: async () => true,
    existing: async () => undefined,
    notify: async () => {
      throw new Error("No desktop session");
    },
    review: async (
      url: string,
      _config: Config,
      _mode?: "draft" | "publish" | "dry-run",
      before?: (pr: PullRequest) => Promise<void>,
    ) => {
      const requestedPr = url === second.url ? second : pr;
      await before?.(requestedPr);
      reviewed.push(url);
      return {
        url,
        repository: requestedPr.repository,
        number: requestedPr.number,
        head: requestedPr.headRefOid,
        base: requestedPr.baseRefOid,
        review: { summary: "ready", findings: [] },
        postedReview: {
          id: requestedPr.number,
          url: `${url}#pullrequestreview-${requestedPr.number}`,
          state: "PENDING" as const,
        },
      };
    },
  };
  try {
    const result = await pollRequested(
      [pr.url, second.url],
      "ryan",
      config,
      store,
      deps,
    );
    expect(result).toMatchObject({ discovered: 2, completed: 2, failed: [] });
    expect(reviewed).toEqual([pr.url, second.url]);
    expect(store.drafts()).toHaveLength(2);
  } finally {
    store.close();
  }
});

test("poll skips ignored requests and still retries other failed reviews", async () => {
  const store = await ReviewStore.open(await storePath());
  const ignored = {
    ...pr,
    author: "lonerockpoint-bot",
    url: "https://github.com/org/repo/pull/12",
  };
  const other = {
    ...pr,
    number: 13,
    author: "human",
    url: "https://github.com/org/repo/pull/13",
  };
  const reviewed: string[] = [];
  const deps = {
    load: async (url: string) => (url === other.url ? other : ignored),
    requested: async () => true,
    existing: async () => undefined,
    review: async (url: string) => {
      reviewed.push(url);
      return {
        url,
        repository: other.repository,
        number: other.number,
        head: other.headRefOid,
        base: other.baseRefOid,
        review: { summary: "ready", findings: [] },
        postedReview: {
          id: 13,
          url: `${other.url}#pullrequestreview-13`,
          state: "PENDING" as const,
        },
      };
    },
  };
  const ignoring = {
    ...config,
    github: {
      trigger: "review-request" as const,
      ignoreAuthors: ["lonerockpoint-bot"],
    },
  };
  try {
    const claim = store.claim(
      ignored.repository,
      ignored.number,
      ignored.headRefOid,
      "ryan",
      30,
    );
    if (!claim) throw new Error("Expected claim");
    store.fail(claim, "previous failure");
    const result = await pollRequested(
      [ignored.url, other.url],
      "ryan",
      ignoring,
      store,
      deps,
    );
    expect(result).toMatchObject({
      discovered: 2,
      completed: 1,
      skipped: 1,
      failed: [],
    });
    expect(reviewed).toEqual([other.url]);
    expect(store.drafts()).toHaveLength(1);
  } finally {
    store.close();
  }
});

test("poll replaces stale and legacy drafts but skips withdrawn requests", async () => {
  const store = await ReviewStore.open(await storePath());
  let current = pr;
  let requested = true;
  let reviewCalls = 0;
  let posted: RemoteReview | undefined = {
    id: 7,
    url: `${pr.url}#pullrequestreview-7`,
    state: "PENDING",
    baseSha: pr.baseRefOid,
  };
  const deps = {
    load: async () => current,
    requested: async () => requested,
    existing: async () => posted,
    review: async () => {
      reviewCalls++;
      posted = {
        id: 7 + reviewCalls,
        url: `${pr.url}#pullrequestreview-${7 + reviewCalls}`,
        state: "PENDING" as const,
        baseSha: current.baseRefOid,
      };
      return {
        url: pr.url,
        repository: pr.repository,
        number: pr.number,
        head: pr.headRefOid,
        base: current.baseRefOid,
        review: { summary: "Ready", findings: [] },
        postedReview: posted,
      };
    },
  };
  try {
    expect(
      (await pollRequested([pr.url], "ryan", config, store, deps)).completed,
    ).toBe(1);
    expect(reviewCalls).toBe(0);
    current = { ...pr, baseRefOid: "c".repeat(40) };
    requested = false;
    expect(
      (await pollRequested([pr.url], "ryan", config, store, deps)).skipped,
    ).toBe(1);
    requested = true;
    expect(
      (await pollRequested([pr.url], "ryan", config, store, deps)).completed,
    ).toBe(1);
    expect(reviewCalls).toBe(1);
    posted = {
      id: 9,
      url: `${pr.url}#pullrequestreview-9`,
      state: "COMMENTED",
    };
    current = { ...pr, baseRefOid: "d".repeat(40) };
    expect(
      (await pollRequested([pr.url], "ryan", config, store, deps)).skipped,
    ).toBe(1);
    expect(reviewCalls).toBe(1);
    posted = { id: 9, url: `${pr.url}#pullrequestreview-9`, state: "PENDING" };
    expect(
      (await pollRequested([pr.url], "ryan", config, store, deps)).completed,
    ).toBe(1);
    expect(reviewCalls).toBe(2);
  } finally {
    store.close();
  }
});
