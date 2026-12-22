import type { Config } from "./config.ts";
import type { Review } from "./findings.ts";
import {
  checkoutPullRequest,
  loadPullRequest,
  type PullRequest,
  type RemoteReview,
} from "./github.ts";
import { reviewInstructions } from "./prompt.ts";
import { postReview } from "./publish.ts";
import { reviewChunks } from "./review-chunks.ts";
import { planReview } from "./review-plan.ts";
import { ReviewProgress } from "./review-progress.ts";

async function checkoutForReview(pr: PullRequest, config: Config) {
  return checkoutPullRequest(
    pr,
    config.review.excludePaths,
    config.review.maxDiffBytes ?? 500_000,
    config.review.timeoutSeconds * 1000,
  );
}

export type ReviewMode = "draft" | "publish" | "dry-run";

export async function reviewPullRequest(
  selector: string,
  config: Config,
  mode: ReviewMode = "draft",
  beforePost?: (pr: PullRequest) => Promise<void>,
  onDraftDeleted?: (pr: PullRequest, reviewId: number) => Promise<void>,
  onProgress?: (line: string) => void,
): Promise<{
  url: string;
  repository: string;
  number: number;
  head: string;
  base: string;
  review: Review;
  metrics: ReturnType<ReviewProgress["finish"]>;
  verification?: Awaited<ReturnType<typeof reviewChunks>>["verification"];
  coverage: {
    changedFiles: string[];
    excludedFiles: string[];
    omittedFiles: string[];
    chunks: number;
  };
  postedReview?: RemoteReview;
}> {
  const pr = await loadPullRequest(selector);
  const progress = new ReviewProgress((line) => {
    console.error(`[rprr ${pr.repository}#${pr.number}] ${line}`);
    onProgress?.(line);
  });
  let checkout: Awaited<ReturnType<typeof checkoutForReview>> | undefined;
  try {
    checkout = await checkoutForReview(pr, config);
    const plan = planReview(checkout.diff, config.review);
    progress.checkoutDone(checkout.changedFiles.length);
    const omittedFiles = [...checkout.omittedFiles, ...plan.omittedFiles];
    const instructions = await reviewInstructions(config);
    const { verification, ...review } = await reviewChunks(
      pr,
      { ...checkout, omittedFiles, progress },
      plan.chunks,
      config,
      instructions.text,
    );
    if (mode !== "dry-run") {
      progress.publishing();
      await beforePost?.(pr);
    }
    const postedReview =
      mode !== "dry-run"
        ? await postReview(
            pr,
            review,
            checkout.diff,
            mode === "publish",
            (reviewId) => onDraftDeleted?.(pr, reviewId) ?? Promise.resolve(),
          )
        : undefined;
    return {
      metrics: progress.finish(verification),
      url: pr.url,
      repository: pr.repository,
      number: pr.number,
      head: pr.headRefOid,
      base: pr.baseRefOid,
      review,
      ...(mode === "dry-run" ? { verification } : {}),
      coverage: {
        changedFiles: checkout.changedFiles,
        excludedFiles: checkout.excludedFiles,
        omittedFiles,
        chunks: plan.chunks.length,
      },
      ...(postedReview ? { postedReview } : {}),
    };
  } catch (error) {
    progress.finish();
    throw error;
  } finally {
    await checkout?.cleanup();
  }
}
