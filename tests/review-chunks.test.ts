import { afterEach, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Config } from "../src/config.ts";
import type { Review } from "../src/findings.ts";
import type { PullRequest } from "../src/github.ts";
import { reviewChunks } from "../src/review-chunks.ts";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(
    roots.splice(0).map((path) => rm(path, { recursive: true, force: true })),
  );
});
const config: Config = {
  schemaVersion: 1,
  agent: { command: "fixture", args: [] },
  github: { trigger: "review-request" },
  review: { timeoutSeconds: 30, maxFindings: 1 },
};
const pr: PullRequest = {
  url: "https://github.com/org/repo/pull/1",
  repository: "org/repo",
  number: 1,
  title: "Test",
  body: "Test",
  state: "OPEN",
  author: "author",
  headRefOid: "a".repeat(40),
  baseRefOid: "b".repeat(40),
};
const diff =
  "diff --git a/code.ts b/code.ts\n--- a/code.ts\n+++ b/code.ts\n@@ -1 +1,2 @@\n-old\n+first\n+second\n";
const finding: Review["findings"][number] = {
  file: "code.ts",
  line: 1,
  severity: "low",
  title: "Issue",
  message: "Evidence",
};
async function checkout() {
  const path = await mkdtemp(join(tmpdir(), "rprr-chunks-"));
  roots.push(path);
  await writeFile(join(path, "code.ts"), "first\nsecond\n");
  return {
    path,
    changes: [{ path: "code.ts", status: "modified" }],
    changedFiles: ["code.ts", "generated.map"],
    excludedFiles: ["generated.map"],
  };
}

test("chunks share a deadline, validate locations, deduplicate and retain highest severity", async () => {
  let calls = 0;
  let restores = 0;
  const budgets: number[] = [];
  const result = await reviewChunks(
    pr,
    await checkout(),
    [diff, diff, diff],
    config,
    "Review",
    async (_agent, _cwd, prompt, seconds) => {
      expect(restores).toBe(calls);
      calls++;
      budgets.push(seconds);
      if (calls > 3) return confirmed(calls - 3);
      expect(prompt).toContain(`"chunk":${calls}`);
      await Bun.sleep(5);
      return JSON.stringify({
        summary: `Reviewed ${calls}`,
        findings: [
          {
            ...finding,
            ...(calls === 3 ? { line: 2, severity: "critical" } : {}),
          },
        ],
      });
    },
    async () => {
      restores++;
    },
  );
  expect(budgets[4]).toBeLessThan(budgets[0] ?? 0);
  expect(restores).toBe(5);
  expect(result.findings).toMatchObject([{ line: 2, severity: "critical" }]);
  expect(result.summary).toContain("1 additional findings omitted");
  expect(result.summary).toContain("1/2 changed files included in 3 chunk(s)");
  expect(result.summary).toContain("generated.map");
});

test("failed or invalid chunks never return a partial review", async () => {
  const work = await checkout();
  let calls = 0;
  await expect(
    reviewChunks(
      pr,
      work,
      [diff, diff],
      config,
      "Review",
      async () => {
        if (++calls === 2) throw new Error("agent unavailable");
        return JSON.stringify({ summary: "Clear", findings: [] });
      },
      async () => {},
    ),
  ).rejects.toThrow("agent unavailable");
  await expect(
    reviewChunks(
      pr,
      work,
      [diff],
      config,
      "Review",
      async () =>
        JSON.stringify({
          summary: "Issue",
          findings: [{ ...finding, line: 3 }],
        }),
      async () => {},
    ),
  ).rejects.toThrow("not on an added PR line");
});

test("fully excluded changes report zero coverage without launching an agent", async () => {
  const work = await checkout();
  work.excludedFiles = work.changedFiles;
  const result = await reviewChunks(
    pr,
    work,
    [],
    config,
    "Review",
    async () => {
      throw new Error("Must not launch");
    },
  );
  expect(result.summary).toContain("0/2 changed files included in 0 chunk(s)");
  expect(result.summary).toContain("No included diff to review");
  expect(result.findings).toEqual([]);
});

test("a context limit splits the chunk and a single rejected file is omitted", async () => {
  const other =
    "diff --git a/other.ts b/other.ts\n--- a/other.ts\n+++ b/other.ts\n@@ -1 +1 @@\n-old\n+kept\n";
  const work = await checkout();
  await writeFile(join(work.path, "other.ts"), "kept\n");
  let calls = 0;
  const split = await reviewChunks(
    pr,
    work,
    [diff + other],
    config,
    "Review",
    async () => {
      calls++;
      if (calls > 4) return confirmed(calls - 4);
      if (calls <= 2)
        throw new Error(
          "The prompt exceeds the context window this endpoint can start from.",
        );
      return JSON.stringify({
        summary: "Clear",
        findings: [
          { ...finding, ...(calls === 4 ? { file: "other.ts" } : {}) },
        ],
      });
    },
    async () => {},
  );
  expect(calls).toBe(6);
  expect(split.findings).toHaveLength(1);
  expect(split.summary).not.toContain("agent rejected");

  const single = await reviewChunks(
    pr,
    work,
    [diff],
    config,
    "Review",
    async () => {
      throw new Error("prompt exceeds the context window");
    },
    async () => {},
  );
  expect(single.findings).toEqual([]);
  expect(single.summary).toContain("code.ts");
  expect(single.summary).toContain("agent rejected the prompt size");
  expect(single.summary).toContain("0/2 changed files included in 1 chunk(s)");
});

test("a depleted deadline stops before another chunk", async () => {
  let calls = 0;
  await expect(
    reviewChunks(
      pr,
      await checkout(),
      [diff, diff],
      { ...config, review: { ...config.review, timeoutSeconds: 0.01 } },
      "Review",
      async () => {
        calls++;
        await Bun.sleep(20);
        return JSON.stringify({ summary: "Clear", findings: [] });
      },
      async () => {},
    ),
  ).rejects.toThrow("before all diff chunks");
  expect(calls).toBe(1);
});

function confirmed(id: number) {
  return JSON.stringify({
    verdicts: [{ id: `f${id}`, verdict: "confirmed", reason: "reachable" }],
  });
}

test("verifies a cross-file regression, filters a guarded call and withholds uncertain findings", async () => {
  const work = await checkout();
  work.changedFiles.push("caller.ts");
  work.changes.push({ path: "caller.ts", status: "added" });
  const code = "export function first(xs: string[]) { return xs[0].trim(); }";
  const caller = 'import {first} from "./code";\nfirst([]);';
  await writeFile(join(work.path, "code.ts"), code);
  const guard = "if (xs.length) first(xs);";
  const chunks = [
    `diff --git a/code.ts b/code.ts\n--- a/code.ts\n+++ b/code.ts\n@@ -1 +1 @@\n-export function first(xs: string[]) { return xs[0]?.trim(); }\n+${code}\n`,
    `diff --git a/caller.ts b/caller.ts\n--- /dev/null\n+++ b/caller.ts\n@@ -0,0 +1,4 @@\n+${caller.replace("\n", "\n+")}\n+const xs: string[] = [];\n+${guard}\n`,
  ];
  await writeFile(
    join(work.path, "caller.ts"),
    `${caller}\nconst xs: string[] = [];\n${guard}`,
  );
  const regression = {
    ...finding,
    title: "Empty input throws",
    message: "caller.ts passes [] so trim runs on undefined",
  };
  const guarded = {
    ...finding,
    file: "caller.ts",
    line: 4,
    title: "Guarded call throws",
    severity: "critical",
  };
  let calls = 0;
  const result = await reviewChunks(
    pr,
    work,
    chunks,
    { ...config, review: { ...config.review, maxFindings: 2, skill: "audit" } },
    "Custom discovery",
    async (_, __, prompt, ___, skill, verify) => {
      calls++;
      expect(prompt).toContain('"path":"caller.ts"');
      expect(prompt).toContain('"path":"code.ts"');
      expect(prompt).not.toContain("generated.map");
      expect(skill).toBe(verify ? undefined : "audit");
      if (!verify)
        return JSON.stringify({
          summary: "Guarded call throws",
          findings:
            calls === 1
              ? [regression]
              : [guarded, { ...guarded, title: "Potential memory leak" }],
        });
      expect(prompt).not.toContain("Custom discovery");
      expect(prompt).toContain('"candidates":[');
      if (calls === 3) return confirmed(1);
      return JSON.stringify({
        verdicts: [
          {
            id: "f3",
            verdict: "insufficient_evidence",
            reason: "No retention seen",
          },
          {
            id: "f2",
            verdict: "refuted",
            reason: "Length guard prevents the call",
          },
        ],
      });
    },
    async () => {},
  );
  expect(calls).toBe(4);
  expect(result.findings).toEqual([regression]);
  expect(result.summary).not.toContain("Guarded");
  expect(result.verification).toMatchObject({
    candidates: 3,
    confirmed: 1,
    refuted: 1,
    insufficientEvidence: 1,
  });
  expect(result.verification.verdicts[1]?.reason).toContain("Length guard");
});

test("a clean review retries without the manifest and never calls a verifier", async () => {
  let calls = 0;
  const result = await reviewChunks(
    pr,
    await checkout(),
    [diff],
    config,
    "Review",
    async (_, __, prompt) => {
      calls++;
      if (prompt.includes('"changes":'))
        throw new Error("prompt exceeds limit");
      return JSON.stringify({ summary: "clear", findings: [] });
    },
    async () => {},
  );
  expect(calls).toBe(2);
  expect(result.verification.candidates).toBe(0);
});

test("invalid verdicts or failed verification abort the review and restore the checkout", async () => {
  const v = { id: "f1", verdict: "confirmed", reason: "reachable" };
  const work = await checkout();
  for (const invalid of [
    [],
    [v, v],
    [{ ...v, id: "f2" }],
    [{ ...v, reason: " " }],
    [{ ...v, verdict: "maybe" }],
    [{ ...v, line: 2 }],
    null,
  ]) {
    let restores = 0;
    await expect(
      reviewChunks(
        pr,
        work,
        [diff],
        config,
        "Review",
        async (_, __, ___, ____, _____, verify) => {
          if (!verify)
            return JSON.stringify({ summary: "issue", findings: [finding] });
          if (invalid === null) throw new Error("Verifier timed out");
          return JSON.stringify({ verdicts: invalid });
        },
        async () => {
          restores++;
        },
      ),
    ).rejects.toThrow();
    expect(restores).toBe(2);
  }
});

test("verification retries only the manifest and never omits a rejected batch", async () => {
  let calls = 0;
  await expect(
    reviewChunks(
      pr,
      await checkout(),
      [diff],
      config,
      "Review",
      async (_agent, _cwd, prompt, _seconds, _skill, verify) => {
        if (!verify)
          return JSON.stringify({ summary: "Defect", findings: [finding] });
        calls++;
        expect(prompt.includes('"changes":')).toBe(calls === 1);
        expect(prompt).toContain('"id":"f1"');
        throw new Error("prompt exceeds limit");
      },
      async () => {},
    ),
  ).rejects.toThrow("prompt exceeds limit");
  expect(calls).toBe(2);
});

test("checkout restoration errors cannot be mistaken for context limits", async () => {
  await expect(
    reviewChunks(
      pr,
      await checkout(),
      [diff],
      config,
      "Review",
      async () => JSON.stringify({ summary: "clear", findings: [] }),
      async () => {
        throw new Error("context window reset failed");
      },
    ),
  ).rejects.toThrow("context window reset failed");
});
