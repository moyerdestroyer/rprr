import type { Review } from "./findings.ts";

function hunkLine(line: string): number {
  const match = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
  if (!match?.[1]) throw new Error("Unsupported PR diff hunk");
  return Number(match[1]);
}

function recordLine(line: string, lineNumber: number, added: Set<number>) {
  if (line.startsWith("+")) {
    added.add(lineNumber);
    return lineNumber + 1;
  }
  return line.startsWith(" ") ? lineNumber + 1 : lineNumber;
}

type DiffTarget =
  | { kind: "file"; path: string }
  | { kind: "deleted" }
  | undefined;

function diffTarget(line: string, files: Map<string, Set<number>>): DiffTarget {
  const raw = line.slice(4).replace(/\t$/, "");
  const target: string = raw.startsWith('"')
    ? JSON.parse(
        raw.replace(
          /\\([0-7]{1,3})/g,
          (_match, octal: string) =>
            `\\u${Number.parseInt(octal, 8).toString(16).padStart(4, "0")}`,
        ),
      )
    : raw;
  if (target === "/dev/null") return { kind: "deleted" };
  if (!target.startsWith("b/")) return undefined;
  const path = target.slice(2);
  if (!files.has(path)) files.set(path, new Set());
  return { kind: "file", path };
}

function targetAdded(
  target: DiffTarget,
  files: Map<string, Set<number>>,
): Set<number> | undefined {
  if (!target) throw new Error("Unsupported PR diff hunk");
  return target.kind === "file" ? files.get(target.path) : undefined;
}

export function addedLines(diff: string): Map<string, Set<number>> {
  const files = new Map<string, Set<number>>();
  let target: DiffTarget;
  let inHunk = false;
  let lineNumber = 0;
  let added: Set<number> | undefined;
  for (const line of diff.split("\n")) {
    if (line.startsWith("diff --git ")) {
      target = undefined;
      inHunk = false;
      added = undefined;
      continue;
    }
    if (!inHunk && line.startsWith("+++ ")) {
      target = diffTarget(line, files);
      continue;
    }
    if (line.startsWith("@@ ")) {
      added = targetAdded(target, files);
      lineNumber = hunkLine(line);
      inHunk = true;
      continue;
    }
    if (added) lineNumber = recordLine(line, lineNumber, added);
  }
  return files;
}

export function validateInlineLocations(review: Review, diff: string): void {
  const files = addedLines(diff);
  for (const finding of review.findings) {
    if (!files.get(finding.file)?.has(finding.line))
      throw new Error(
        `Finding is not on an added PR line: ${finding.file}:${finding.line}`,
      );
  }
}
