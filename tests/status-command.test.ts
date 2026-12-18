import { afterEach, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type ReviewJob, ReviewStore } from "../src/state.ts";
import { draftStatus } from "../src/status-command.ts";

const directories: string[] = [];
afterEach(async () => {
  await Promise.all(
    directories
      .splice(0)
      .map((path) => rm(path, { recursive: true, force: true })),
  );
});

async function trackedDraft(): Promise<{
  store: ReviewStore;
  job: ReviewJob;
}> {
  const directory = await mkdtemp(join(tmpdir(), "rprr-status-test-"));
  directories.push(directory);
  const store = await ReviewStore.open(join(directory, "reviews.sqlite"));
  store.recordPosted("org/repo", 12, "a".repeat(40), 42, "PENDING");
  const job = store.drafts()[0];
  if (!job) throw new Error("Missing tracked draft");
  return { store, job };
}

test("status links a draft that GitHub still holds as pending", async () => {
  const { store, job } = await trackedDraft();
  try {
    expect(await draftStatus(job, store, async () => true)).toBe(
      "Draft: https://github.com/org/repo/pull/12/files",
    );
    expect(store.drafts()).toHaveLength(1);
  } finally {
    store.close();
  }
});

test("status clears a draft that was submitted or deleted on GitHub", async () => {
  const { store, job } = await trackedDraft();
  try {
    expect(await draftStatus(job, store, async () => false)).toBe(
      "Draft: submitted, deleted, or left on a closed pull request; cleared from local tracking.",
    );
    expect(store.drafts()).toHaveLength(0);
  } finally {
    store.close();
  }
});

test("status keeps a draft it cannot check and says so", async () => {
  const { store, job } = await trackedDraft();
  try {
    const status = await draftStatus(job, store, async () => {
      throw new Error("gh failed (exit 1): connection reset");
    });
    expect(status).toBe(
      "Draft: https://github.com/org/repo/pull/12/files\nThe draft could not be checked against GitHub.",
    );
    expect(store.drafts()).toHaveLength(1);
  } finally {
    store.close();
  }
});
