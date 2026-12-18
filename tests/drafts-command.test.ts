import { afterEach, expect, test } from "bun:test";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { checkDraft, draftsCommand } from "../src/drafts-command.ts";
import { ReviewStore } from "../src/state.ts";

const directories: string[] = [];
afterEach(async () => {
  await Promise.all(
    directories
      .splice(0)
      .map((path) => rm(path, { recursive: true, force: true })),
  );
});

async function openStore(): Promise<ReviewStore> {
  const path = await mkdtemp(join(tmpdir(), "rprr-drafts-test-"));
  directories.push(path);
  return ReviewStore.open(join(path, "reviews.sqlite"));
}

async function withLog(action: () => Promise<void>): Promise<string> {
  const lines: string[] = [];
  const original = console.log;
  console.log = (...values: unknown[]) => {
    lines.push(values.join(" "));
  };
  try {
    await action();
  } finally {
    console.log = original;
  }
  return lines.join("\n");
}

test("drafts clear entries that were submitted or deleted on GitHub", async () => {
  const store = await openStore();
  try {
    store.recordPosted("org/kept", 1, "a".repeat(40), 43, "PENDING");
    store.recordPosted("org/submitted", 2, "b".repeat(40), 42, "PENDING");
    store.recordPosted("org/deleted", 3, "c".repeat(40), 41, "PENDING");
    const output = await withLog(() =>
      draftsCommand(
        [],
        store,
        async (_repository, _number, reviewId) => reviewId === 43,
      ),
    );
    const remaining = store.drafts();
    expect(remaining).toHaveLength(1);
    expect(remaining[0]?.pr_number).toBe(1);
    expect(output).toContain("1 draft to review");
    expect(output).toContain("https://github.com/org/kept/pull/1");
    expect(output).toContain("https://github.com/org/kept/pull/1/files\n");
    expect(output).not.toContain("#pullrequestreview");
    expect(output).not.toContain("org/submitted");
    expect(output).toContain(
      "Cleared 2 drafts that were submitted, deleted, or left on a closed pull request.",
    );
  } finally {
    store.close();
  }
});

test("drafts survive verification failures and stay listed", async () => {
  const store = await openStore();
  try {
    store.recordPosted("org/repo", 5, "a".repeat(40), 7, "PENDING");
    const output = await withLog(() =>
      draftsCommand([], store, async () => {
        throw new Error("gh failed (exit 1): connection reset");
      }),
    );
    expect(store.drafts()).toHaveLength(1);
    expect(output).toContain("https://github.com/org/repo/pull/5");
    expect(output).toContain("1 draft could not be checked against GitHub.");
  } finally {
    store.close();
  }
});

test("drafts --json reconciles stale entries before printing", async () => {
  const store = await openStore();
  try {
    store.recordPosted("org/repo", 6, "a".repeat(40), 9, "PENDING");
    store.recordPosted("org/repo", 7, "b".repeat(40), 8, "PENDING");
    const output = await withLog(() =>
      draftsCommand(
        ["--json"],
        store,
        async (_r, _n, reviewId) => reviewId === 9,
      ),
    );
    expect(store.drafts()).toHaveLength(1);
    const parsed = JSON.parse(output) as Array<{
      url: string;
      reviewUrl: string;
      reviewId: number;
      head: string;
    }>;
    expect(parsed).toHaveLength(1);
    expect(parsed[0]?.reviewId).toBe(9);
    expect(parsed[0]?.reviewUrl).toBe(
      "https://github.com/org/repo/pull/6/files",
    );
  } finally {
    store.close();
  }
});

test("a tracked draft without a review ID cannot be checked", async () => {
  const store = await openStore();
  try {
    store.recordPosted("org/repo", 10, "a".repeat(40), 11, "PENDING");
    const job = store.drafts()[0];
    if (!job) throw new Error("Missing draft");
    expect(await checkDraft(job, async () => true)).toMatchObject({
      state: "pending",
    });
    expect(
      await checkDraft({ ...job, review_id: null }, async () => true),
    ).toMatchObject({ state: "unverified" });
  } finally {
    store.close();
  }
});

test("drafts report an empty list after clearing every entry", async () => {
  const store = await openStore();
  try {
    store.recordPosted("org/repo", 8, "a".repeat(40), 10, "PENDING");
    const output = await withLog(() =>
      draftsCommand([], store, async () => false),
    );
    expect(store.drafts()).toHaveLength(0);
    expect(output).toContain(
      "Cleared 1 draft that was submitted, deleted, or left on a closed pull request.",
    );
    expect(output).toContain("No locally tracked drafts.");
  } finally {
    store.close();
  }
});

test("isDraftPending treats a 404 as gone but surfaces other failures", async () => {
  const directory = await mkdtemp(join(tmpdir(), "rprr-drafts-gh-"));
  directories.push(directory);
  const executable = join(directory, "gh");
  const script = `#!/bin/sh
if [ "$RPRR_TEST_MODE" = ok ]; then
  case "$2" in
    */reviews/*) printf '%s\\n' "$RPRR_TEST_STATE" ;;
    *) printf '%s\\n' "$RPRR_TEST_PR_STATE" ;;
  esac
else
  printf '%s\\n' "$RPRR_TEST_ERROR" >&2
  exit 1
fi
`;
  await writeFile(executable, script);
  await chmod(executable, 0o755);
  const source = fileURLToPath(new URL("../src/github.ts", import.meta.url));
  const code = `import { isDraftPending } from ${JSON.stringify(source)}; console.log(JSON.stringify(await isDraftPending("org/repo", 12, 42)));`;
  async function call(mode: string, state = "", error = "", prState = "open") {
    const child = Bun.spawn([process.execPath, "-e", code], {
      env: {
        ...process.env,
        PATH: `${directory}:${process.env.PATH}`,
        RPRR_TEST_MODE: mode,
        RPRR_TEST_STATE: state,
        RPRR_TEST_PR_STATE: prState,
        RPRR_TEST_ERROR: error,
      },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    return { stdout, stderr, exitCode };
  }
  try {
    expect(JSON.parse((await call("ok", "PENDING")).stdout)).toBe(true);
    expect(JSON.parse((await call("ok", "APPROVED")).stdout)).toBe(false);
    expect(JSON.parse((await call("ok", "PENDING", "", "closed")).stdout)).toBe(
      false,
    );
    const unexpected = await call("ok", "PENDING", "", "merged");
    expect(unexpected.exitCode).not.toBe(0);
    expect(unexpected.stderr).toContain("Unexpected pull request state");
    const missing = await call("fail", "", "gh: Not Found (HTTP 404)");
    expect(missing.exitCode).toBe(0);
    expect(JSON.parse(missing.stdout)).toBe(false);
    const broken = await call("fail", "", "gh failed: connection reset");
    expect(broken.exitCode).not.toBe(0);
    expect(broken.stderr).toContain("connection reset");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
