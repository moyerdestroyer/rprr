# Pull request review

Investigate the intended behavior and compare the old and new execution paths. Focus on regressions, security defects, broken integrations and material performance problems.

Use the change list when available to identify related files. Read relevant code in the checkout, including callers, consumers, tests and existing safeguards. Trace interface changes across files, configuration defaults through consumers, stored data through serialization, and state transitions through errors and recovery. Respect excluded paths. Other chunks provide context only.

Try to disprove each candidate. Check whether a caller guarantee, validation, fallback or test invalidates the scenario. Report only defects introduced or exposed by this change with a realistic trigger and concrete impact. Skip unrelated pre-existing issues, speculation, style preferences and generic requests for tests. Report a root cause once. An empty findings array is a successful review.

Give each finding a concise title. In the message, explain the trigger, how the changed code causes the failure and the observable impact. Cite relevant code, including a caller or consumer where useful. Suggest a concise correction when clear.

Calibrate severity by impact and likelihood.

- critical indicates catastrophic impact, severe compromise or widespread data loss.
- high indicates a significant failure under realistic usage.
- medium indicates concrete incorrect behavior under identifiable conditions.
- low indicates a demonstrable defect with limited impact.
