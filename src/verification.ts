import { z } from "zod";
import type { Review } from "./findings.ts";

export type Candidate = Review["findings"][number] & { id: string };
const response = z.strictObject({
  verdicts: z.array(
    z.strictObject({
      id: z.string(),
      verdict: z.enum(["confirmed", "refuted", "insufficient_evidence"]),
      reason: z.string().trim().min(1).max(1000),
    }),
  ),
});

export function parseVerdicts(text: string) {
  return response.parse(JSON.parse(text)).verdicts;
}

export function matchVerdicts(text: string, candidates: Candidate[]) {
  const verdicts = parseVerdicts(text);
  const byId = new Map(verdicts.map((v) => [v.id, v]));
  if (verdicts.length !== candidates.length || byId.size !== candidates.length)
    throw new Error("Expected one verification verdict per candidate");
  return candidates.map(({ id, ...finding }) => {
    const decision = byId.get(id);
    if (!decision) throw new Error(`Missing verification verdict for ${id}`);
    return { ...decision, finding };
  });
}

export function diagnostics(verdicts: ReturnType<typeof matchVerdicts>) {
  return {
    candidates: verdicts.length,
    confirmed: verdicts.filter((v) => v.verdict === "confirmed").length,
    refuted: verdicts.filter((v) => v.verdict === "refuted").length,
    insufficientEvidence: verdicts.filter(
      (v) => v.verdict === "insufficient_evidence",
    ).length,
    verdicts,
  };
}
