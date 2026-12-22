import verifyInstructions from "../prompts/verify.md" with { type: "text" };
import { runAgent } from "./acp.ts";
import { changeManifest } from "./change-manifest.ts";
import type { Config } from "./config.ts";
import { validateInlineLocations } from "./diff.ts";
import { diffDestination } from "./diff-collect.ts";
import type { Change } from "./diff-scope.ts";
import {
  parseReview,
  type Review,
  validateFindingLocations,
} from "./findings.ts";
import { type PullRequest, restoreCheckout } from "./github.ts";
import { composePrompt, composeReviewPrompt } from "./prompt.ts";
import type { ReviewProgress } from "./review-progress.ts";
import { type Candidate, diagnostics, matchVerdicts } from "./verification.ts";

type Checkout = {
  progress?: ReviewProgress;
  path: string;
  changes: Change[];
  changedFiles: string[];
  excludedFiles: string[];
  omittedFiles?: string[];
};

type Agent = typeof runAgent;

function mergedReview(
  findings: Review["findings"],
  maxFindings: number,
  reviewed: boolean,
): Review {
  const priority = { critical: 0, high: 1, medium: 2, low: 3 };
  findings.sort(
    (a, b) =>
      priority[a.severity] - priority[b.severity] ||
      a.file.localeCompare(b.file) ||
      a.line - b.line ||
      a.title.localeCompare(b.title) ||
      a.message.localeCompare(b.message),
  );
  const omitted = Math.max(0, findings.length - maxFindings);
  const kept = findings.slice(0, maxFindings);
  const summary = reviewed
    ? `${kept.length} confirmed finding${kept.length === 1 ? "" : "s"} in the reviewed changes.`
    : "No included diff to review.";
  return {
    summary:
      summary +
      (omitted
        ? ` Finding limit: ${omitted} additional findings omitted; highest severity findings retained.`
        : ""),
    findings: kept,
  };
}

function named(files: string[]): string {
  const listed = files
    .slice(0, 20)
    .map((file) =>
      JSON.stringify(file.length > 200 ? `${file.slice(0, 200)}…` : file),
    )
    .join(", ");
  const more =
    files.length > 20
      ? `, and ${files.length - 20} more (see dry-run coverage)`
      : "";
  return `${listed}${more}.`;
}

function coverage(
  checkout: Checkout,
  chunks: number,
  contextOmitted: string[],
): string {
  const sizeOmitted = checkout.omittedFiles ?? [];
  const included = Math.max(
    0,
    checkout.changedFiles.length -
      checkout.excludedFiles.length -
      sizeOmitted.length -
      contextOmitted.length,
  );
  const excluded = checkout.excludedFiles;
  const size =
    sizeOmitted.length === 0
      ? ""
      : ` ${sizeOmitted.length} file(s) omitted because they exceed the review budget. Omitted paths: ${named(sizeOmitted)}`;
  const context =
    contextOmitted.length === 0
      ? ""
      : ` ${contextOmitted.length} file(s) omitted because the agent rejected the prompt size. Omitted paths: ${named(contextOmitted)}`;
  return `Review coverage: ${included}/${checkout.changedFiles.length} changed files included in ${chunks} chunk(s). ${excluded.length} file(s) excluded by review.excludePaths.${excluded.length ? ` Excluded paths: ${named(excluded)}` : ""}${size}${context}`;
}

class PromptLimitError extends Error {}

function promptLimit(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /context window|prompt exceeds/i.test(message);
}

function sectionsOf(diff: string): string[] {
  return diff.split(/(?=^diff --git )/m).filter(Boolean);
}

type Session = {
  pr: PullRequest;
  checkout: Checkout;
  config: Config;
  instructions: string;
  agent: Agent;
  restore: typeof restoreCheckout;
  deadline: number;
  total: number;
  omitted: Set<string>;
};
type Chunk = { diff: string; index: number };
type Batch = Chunk & { candidates: Candidate[] };

async function request(
  session: Session,
  chunk: Chunk,
  candidates?: Candidate[],
  withManifest = true,
): Promise<string> {
  const {
    pr,
    checkout,
    config,
    agent,
    instructions,
    restore,
    deadline,
    total,
  } = session;
  const context = JSON.stringify({
    url: pr.url,
    title: pr.title,
    description: pr.body ?? "",
    head: pr.headRefOid,
    chunk: chunk.index + 1,
    chunks: total,
    scope:
      "Review this diff chunk only. Other changes are reviewed separately. Do not claim whole-PR coverage.",
    ...(withManifest
      ? changeManifest(checkout.changes, session.omitted, chunk.diff)
      : {}),
    diff: chunk.diff,
    candidates,
  });
  const prompt = candidates
    ? composePrompt(verifyInstructions, context)
    : composeReviewPrompt(instructions, context, config.review.maxFindings);
  const remaining = (deadline - Date.now()) / 1000;
  if (remaining <= 0)
    throw new Error(
      "Review timed out before all diff chunks could be reviewed and verified",
    );
  try {
    return await agent(
      config.agent,
      checkout.path,
      prompt,
      remaining,
      candidates ? undefined : config.review.skill,
      !!candidates,
      checkout.progress?.session(
        checkout.path,
        chunk.index + 1,
        total,
        candidates?.length,
      ),
    );
  } catch (error) {
    if (!promptLimit(error)) throw error;
    if (!withManifest)
      throw new PromptLimitError(String(error), { cause: error });
  } finally {
    await restore(checkout.path, pr.headRefOid);
  }
  return request(session, chunk, candidates, false);
}

async function discover(
  session: Session,
  chunk: Chunk,
  contextOmitted: string[],
  seen: Set<string>,
): Promise<Batch[]> {
  let output: string;
  try {
    output = await request(session, chunk);
  } catch (error) {
    if (!(error instanceof PromptLimitError)) throw error;
    const sections = sectionsOf(chunk.diff);
    if (sections.length <= 1) {
      contextOmitted.push(
        diffDestination(sections[0]?.split("\n")[0] ?? "") ?? "unknown",
      );
      return [];
    }
    const mid = Math.ceil(sections.length / 2);
    const left = await discover(
      session,
      { ...chunk, diff: sections.slice(0, mid).join("") },
      contextOmitted,
      seen,
    );
    const right = await discover(
      session,
      { ...chunk, diff: sections.slice(mid).join("") },
      contextOmitted,
      seen,
    );
    return [...left, ...right];
  }
  const review = parseReview(output, session.config.review.maxFindings);
  validateInlineLocations(review, chunk.diff);
  await validateFindingLocations(review, session.checkout.path);
  const candidates: Candidate[] = [];
  for (const finding of review.findings) {
    const key = JSON.stringify(finding);
    if (seen.has(key)) continue;
    seen.add(key);
    candidates.push({ ...finding, id: `f${seen.size}` });
  }
  return [{ ...chunk, candidates }];
}

export async function reviewChunks(
  pr: PullRequest,
  checkout: Checkout,
  chunks: string[],
  config: Config,
  instructions: string,
  agent = runAgent,
  restore = restoreCheckout,
) {
  const session: Session = {
    pr,
    checkout,
    config,
    instructions,
    agent,
    restore,
    deadline: Date.now() + config.review.timeoutSeconds * 1000,
    total: chunks.length,
    omitted: new Set(checkout.omittedFiles),
  };
  const batches: Batch[] = [];
  const contextOmitted: string[] = [];
  const seen = new Set<string>();
  for (const [index, diff] of chunks.entries()) {
    batches.push(
      ...(await discover(session, { index, diff }, contextOmitted, seen)),
    );
  }
  const verdicts: ReturnType<typeof matchVerdicts> = [];
  for (const batch of batches) {
    if (!batch.candidates.length) continue;
    const output = await request(session, batch, batch.candidates);
    verdicts.push(...matchVerdicts(output, batch.candidates));
  }
  const result = mergedReview(
    verdicts.filter((v) => v.verdict === "confirmed").map((v) => v.finding),
    config.review.maxFindings,
    batches.length > 0,
  );
  result.summary = `${coverage(checkout, chunks.length, contextOmitted)}\n\n${result.summary}`;
  return { ...result, verification: diagnostics(verdicts) };
}
