import { isDraftPending } from "./github.ts";
import type { ReviewJob, ReviewStore } from "./state.ts";
import { prLabel, prUrl, reviewUrl, terminalText } from "./terminal.ts";

type Verify = typeof isDraftPending;

type DraftCheck = { job: ReviewJob; state: "pending" | "stale" | "unverified" };

export async function checkDraft(
  job: ReviewJob,
  verify: Verify,
): Promise<DraftCheck> {
  if (job.review_id === null) return { job, state: "unverified" };
  try {
    const pending = await verify(job.repository, job.pr_number, job.review_id);
    return { job, state: pending ? "pending" : "stale" };
  } catch {
    // Network or authentication failures must not drop tracked drafts.
    return { job, state: "unverified" };
  }
}

async function checkDrafts(
  jobs: ReviewJob[],
  verify: Verify,
): Promise<DraftCheck[]> {
  return Promise.all(jobs.map((job) => checkDraft(job, verify)));
}

function reconcile(
  store: ReviewStore,
  checks: DraftCheck[],
): { jobs: ReviewJob[]; removed: number; unverified: number } {
  for (const check of checks) {
    if (check.state === "stale" && check.job.review_id !== null)
      store.clearDeletedDraft(
        check.job.repository,
        check.job.pr_number,
        check.job.review_id,
      );
  }
  const jobs = checks
    .filter((check) => check.state !== "stale")
    .map((check) => check.job);
  return {
    jobs,
    removed: checks.length - jobs.length,
    unverified: checks.filter((check) => check.state === "unverified").length,
  };
}

function printJson(jobs: ReviewJob[]): void {
  console.log(
    JSON.stringify(
      jobs.map((job) => ({
        url: prUrl(job),
        reviewUrl: reviewUrl(job),
        reviewId: job.review_id,
        head: job.head_sha,
      })),
      null,
      2,
    ),
  );
}

function printText(jobs: ReviewJob[], removed: number, unverified: number) {
  const cleared =
    removed > 0
      ? `Cleared ${removed} draft${removed === 1 ? "" : "s"} that ${
          removed === 1 ? "was" : "were"
        } submitted, deleted, or left on a closed pull request.\n`
      : "";
  if (!jobs.length) {
    if (cleared) console.log(cleared);
    console.log(
      "No locally tracked drafts.\n\nRun `rprr poll` to check for review requests.",
    );
    return;
  }
  console.log(
    `${jobs.length} draft${jobs.length === 1 ? "" : "s"} to review\n`,
  );
  jobs.forEach((job, index) => {
    console.log(`${index + 1}. ${prLabel(job)}`);
    console.log(`   ${terminalText(reviewUrl(job))}\n`);
  });
  if (cleared) console.log(cleared);
  if (unverified > 0)
    console.log(
      `${unverified} draft${unverified === 1 ? "" : "s"} could not be checked against GitHub.\n`,
    );
  console.log("Open a link to review and submit your draft on GitHub.");
  console.log("Or submit from the CLI: rprr review <PR-URL> --publish");
  console.log("Drafts are rechecked against GitHub each time this runs.");
}

export async function draftsCommand(
  args: string[],
  store: ReviewStore,
  verify: Verify = isDraftPending,
): Promise<void> {
  if (args.length > 1 || (args.length === 1 && args[0] !== "--json"))
    throw new Error("drafts accepts only --json");
  const checks = await checkDrafts(store.drafts(), verify);
  const { jobs, removed, unverified } = reconcile(store, checks);
  if (args[0] === "--json") printJson(jobs);
  else printText(jobs, removed, unverified);
}
