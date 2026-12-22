import { diffDestination } from "./diff-collect.ts";
import type { Change } from "./diff-scope.ts";

export function changeManifest(
  changes: Change[],
  omitted: Set<string>,
  diff: string,
) {
  const current = new Set(
    diff
      .split("\n")
      .filter((line) => line.startsWith("diff --git "))
      .map(diffDestination),
  );
  const ordered = [
    ...changes.filter((c) => current.has(c.path)),
    ...changes.filter((c) => !current.has(c.path)),
  ];
  const manifest: {
    changes: (Change & { omitted?: boolean })[];
    omittedEntries: number;
  } = { changes: [], omittedEntries: changes.length };
  let bytes = Buffer.byteLength(JSON.stringify(manifest));
  for (const change of ordered) {
    const entry = omitted.has(change.path)
      ? { ...change, omitted: true }
      : change;
    const size = Buffer.byteLength(JSON.stringify(entry)) + 1;
    if (bytes + size > 16 * 1024) continue;
    bytes += size;
    manifest.changes.push(entry);
    manifest.omittedEntries--;
  }
  return manifest;
}
