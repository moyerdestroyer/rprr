import type { Config } from "./config.ts";
import type { PullRequest } from "./github.ts";

const pullRequestSelector =
  /^(?:https:\/\/github\.com\/)?([^/\s#]+\/[^/\s#]+)(?:\/pull\/|#)([1-9]\d*)$/;

export function parseIgnoredPullRequest(selector: string): {
  repository: string;
  number: number;
} {
  const match = pullRequestSelector.exec(selector);
  if (!match?.[1] || !match[2])
    throw new Error(
      `Ignored pull request must be OWNER/REPO#NUMBER or a GitHub pull request URL: ${selector}`,
    );
  return { repository: match[1], number: Number(match[2]) };
}

function listed(values: string[] | undefined, candidate: string): boolean {
  const needle = candidate.toLowerCase();
  return (values ?? []).some((value) => value.toLowerCase() === needle);
}

export function ignoredByPoll(
  pr: PullRequest,
  github: Config["github"],
): boolean {
  if (listed(github.ignoreAuthors, pr.author)) return true;
  if (listed(github.ignoreRepositories, pr.repository)) return true;
  return (github.ignorePullRequests ?? []).some((selector) => {
    const ignored = parseIgnoredPullRequest(selector);
    return (
      ignored.repository.toLowerCase() === pr.repository.toLowerCase() &&
      ignored.number === pr.number
    );
  });
}
