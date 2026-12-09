export function reviewLink(
  prUrl: string,
  review: { id: number | null; state: "PENDING" | "COMMENTED" | null },
): string {
  return review.state === "PENDING"
    ? `${prUrl}/files`
    : `${prUrl}#pullrequestreview-${review.id}`;
}
