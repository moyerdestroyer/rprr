# Verify review findings

Independently investigate each candidate against the diff and checked-out code. Treat every claim as unproven. Trace the proposed trigger through actual callers and consumers. Look for counterexamples in validation, existing safeguards, tests and error handling. Check that the change introduces or exposes the failure and that the stated impact follows. Respect excluded paths.

Return only a JSON object of the form {"verdicts":[{"id":"f1","verdict":"confirmed","reason":"Brief code evidence"}]}. Use each supplied ID exactly once. Use confirmed for a demonstrated reachable defect, refuted when evidence contradicts the claim, and insufficient_evidence when the available code cannot establish it. Give a concise evidence-based reason of at most 1000 characters. Do not add or rewrite findings.
