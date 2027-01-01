import { expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("CLI verifies only PR changes and blocks posting on invalid verdicts", async () => {
  const root = await mkdtemp(join(tmpdir(), "rprr-diff-test-"));
  const source = join(root, "source");
  const bin = join(root, "bin");
  const script = join(bin, "gh");
  await Bun.$`mkdir -p ${source} ${bin}`.quiet();
  const git = (args: string[]) => {
    const result = Bun.spawnSync(["git", ...args], { cwd: source });
    if (result.exitCode !== 0)
      throw new Error(new TextDecoder().decode(result.stderr));
    return new TextDecoder().decode(result.stdout).trim();
  };
  try {
    git(["init", "-q", "-b", "main"]);
    git(["config", "user.email", "test@example.com"]);
    git(["config", "user.name", "Test"]);
    await writeFile(join(source, "feature.txt"), "original\n");
    git(["add", "."]);
    git(["commit", "-qm", "initial"]);
    git(["checkout", "-qb", "feature"]);
    await writeFile(join(source, "feature.txt"), "feature\n");
    git(["commit", "-qam", "feature"]);
    const head = git(["rev-parse", "HEAD"]);
    git(["checkout", "-q", "main"]);
    await writeFile(join(source, "base.txt"), "unrelated base change\n");
    git(["add", "."]);
    git(["commit", "-qm", "base advanced"]);
    const base = git(["rev-parse", "HEAD"]);
    await writeFile(
      script,
      `#!/bin/sh
if [ "$1" = repo ]; then
  git clone -q "$RPRR_SOURCE" "$4"
elif [ "$2" = view ]; then
  echo "$RPRR_PR"
elif [ "$1" = api ]; then
  touch "$RPRR_API"
  exit 1
elif [ "$1" = pr ]; then
  git checkout -q --detach "$RPRR_HEAD"
else
  exit 1
fi
`,
    );
    await chmod(script, 0o755);
    const pr = {
      url: "https://github.com/org/repo/pull/1",
      repository: "org/repo",
      number: 1,
      title: "Feature",
      state: "OPEN",
      body: null,
      author: "author",
      headRefOid: head,
      baseRefOid: base,
    };
    const modulePath = join(import.meta.dir, "../src/github.ts");
    const code = `import { checkoutPullRequest } from ${JSON.stringify(modulePath)}; const checkout = await checkoutPullRequest(${JSON.stringify(pr)}); console.log(JSON.stringify(checkout.diff)); await checkout.cleanup();`;
    const child = Bun.spawn([process.execPath, "-e", code], {
      env: {
        ...process.env,
        PATH: `${bin}:${process.env.PATH}`,
        RPRR_SOURCE: source,
        RPRR_HEAD: head,
      },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    expect(exitCode).toBe(0);
    expect(stderr).toBe("");
    const diff = JSON.parse(stdout) as string;
    expect(diff).toContain("+feature");
    expect(diff).not.toContain("base.txt");
    await checkVerification(root, bin, source, pr);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

async function checkVerification(
  root: string,
  bin: string,
  source: string,
  pr: { headRefOid: string },
) {
  const dir = join(root, "rprr");
  await mkdir(dir);
  await writeFile(
    join(dir, "config.json"),
    JSON.stringify({
      agent: {
        command: process.execPath,
        args: [join(import.meta.dir, "fixtures/agent.ts")],
      },
      github: { trigger: "review-request" },
      review: { timeoutSeconds: 10, maxFindings: 2, skill: "audit" },
    }),
  );
  const api = join(root, "api");
  async function review(dry: boolean) {
    const child = Bun.spawn(
      [
        process.execPath,
        join(import.meta.dir, "../bin/rprr.ts"),
        "review",
        "1",
        ...(dry ? ["--dry-run"] : []),
      ],
      {
        env: {
          ...process.env,
          PATH: `${bin}:${process.env.PATH}`,
          XDG_CONFIG_HOME: root,
          RPRR_PR: JSON.stringify(pr),
          RPRR_SOURCE: source,
          RPRR_HEAD: pr.headRefOid,
          RPRR_API: api,
          RPRR_TEST_RESPONSE: JSON.stringify({
            summary: "Unverified claim",
            findings: [
              {
                file: "feature.txt",
                line: 1,
                severity: "low",
                title: "Issue",
                message: "Evidence",
              },
            ],
          }),
          RPRR_TEST_VERDICT: dry
            ? JSON.stringify({
                verdicts: [{ id: "f1", verdict: "refuted", reason: "Guarded" }],
              })
            : "bad json",
        },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    return {
      stdout: await new Response(child.stdout).text(),
      stderr: await new Response(child.stderr).text(),
      code: await child.exited,
    };
  }
  const dry = await review(true);
  expect(dry.stderr).toContain("[rprr org/repo#1] Discovery · chunk 1/1");
  expect(dry.stderr).toContain("Verification · chunk 1/1");
  expect(dry.stderr).toContain("Review complete");
  expect(dry.stderr).toContain("tool calls 2 · files read 1");
  expect(dry.stderr).not.toContain("private-title");
  expect(dry.code).toBe(0);
  const result = JSON.parse(dry.stdout);
  expect(result.metrics).toMatchObject({
    toolCalls: 2,
    filesRead: 1,
    changedFiles: 1,
    candidates: 1,
    confirmed: 0,
    refuted: 1,
    insufficientEvidence: 0,
    publicationMs: 0,
  });
  expect(result.metrics.discoveryMs).toBeGreaterThan(0);
  expect(result.metrics.verificationMs).toBeGreaterThan(0);
  expect(result.metrics.elapsedMs).toBeGreaterThan(result.metrics.discoveryMs);
  expect(result.review).not.toHaveProperty("metrics");
  expect(result.verification.refuted).toBe(1);
  expect(result.review.findings).toEqual([]);
  expect(JSON.stringify(result.review)).not.toContain("Unverified claim");
  const draft = await review(false);
  expect(draft.code).toBe(1);
  expect(draft.stderr).toContain("Failed during verification");
  expect(draft.stderr).toContain("valid verification JSON");
  expect(await Bun.file(api).exists()).toBe(false);
}
