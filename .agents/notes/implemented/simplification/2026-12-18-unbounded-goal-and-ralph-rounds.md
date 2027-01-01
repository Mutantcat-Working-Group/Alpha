# Agent Note: Unbounded goal and Ralph rounds

Status: implemented

English | [中文](2026-12-18-unbounded-goal-and-ralph-rounds.zh.md)

## Problem

Goal rounds and Ralph rounds had independent numeric ceilings: `dsh-goal` defaulted to 256 rounds, callers could choose a lower goal cap, and `dsh-tool-ralph` defaulted to 256 rounds with a call-level override. Those limits made long-running work stop at an arbitrary count even though the reported blocker did not describe a resource failure or an external condition. Ralph also translated its round cap into the workflow engine's total-agent ceiling, which conflated iteration count with the engine's runaway-loop backstop.

The agent loop itself has no general maximum turn or step count. Long-running policy should not reintroduce an arbitrary iteration ceiling without a token, price, time, or external-state definition of exhaustion.

## Decision

Same-session goals are unbounded in round count. `dsh-goal` has no `defaultMaxGoalRounds` configuration, `CreateGoalRequest` and `EditGoalRequest` carry only the objective, and `dsh-tool-goal` exposes no `max_goal_rounds` argument. `dsh-goal-round-driver` continues an active armed goal while the agent is idle and no terminal condition intervenes. It no longer writes a `round-limit` blocker or changes resume authority based on an admitted-round count.

`GoalSnapshot.maxGoalRounds` remains as an optional legacy field. New goals omit it, and replay accepts it when present so existing session logs keep their recorded history; it never limits continuation. The goal projection state version advances for the changed checkpoint semantics.

The `ralph` tool is unbounded in round count. Its configuration and schema no longer expose `maxRounds`, and its fixed workflow loop has no iteration exit. It returns only when a worker reports `complete` or `blocked`, when an ordinary child failure ends the run, or when cancellation stops it. The `budget-limited` terminal status is removed.

Ralph starts its workflow with `WorkflowStartRequest.maxTotalAgents: null`. The ordinary workflow default remains `maxTotalAgents: 1000` as a runaway-loop backstop for model-written scripts; an owning consumer may lower it for a run or pass `null` to transfer total-agent accounting to itself.

## Alternatives considered

- **Keep generous 256-round defaults but expose them as configuration** — rejected because the count still stops an objective that remains healthy and has no resource-based exhaustion signal. The old cap did not bound token, price, or elapsed time, so it provided neither cost control nor meaningful progress evaluation.
- **Remove the workflow total-agent default too** — rejected because ordinary model-written scripts need a runaway-loop backstop. Only the fixed Ralph consumer, whose iteration policy is deployment-owned, opts out and remains subject to cancellation and process limits.
- **Delete legacy `GoalSnapshot.maxGoalRounds` from replay** — rejected because released session logs contain the field. Strict replay must preserve recorded snapshots while current behavior ignores the field for continuation.
- **Replace round counts with token or wall-clock budgets immediately** — rejected because those budgets need explicit provider accounting, admission policy, and blocker semantics. Removing an arbitrary iteration ceiling does not require inventing an incomplete resource-budget model.

## Consequences

- Goal and Ralph work no longer ends solely because an arbitrary number of rounds elapsed.
- Existing capped session logs replay unchanged, and a resumed legacy goal can continue beyond its recorded cap.
- Ralph no longer fails because the workflow engine's total-agent default is lower than the intended number of iterations; cancellation, process limits, and worker reports remain active controls.
- Ordinary scripts retain the 1000-agent default backstop.
- Token, price, elapsed-time, evaluator-backed completion, and no-progress detection remain separate deferred policies.

## Testing

Goal-domain tests cover absence of caps on create, edit, resume, and view, replay acceptance of legacy caps, and continuation beyond a stored cap. Driver tests cover a stored goal with `maxGoalRounds: 2` and two admitted rounds continuing to round three without a `round-limit` blocker. Ralph and workflow-engine tests cover the removed call/config field, the fixed unbounded loop, the `maxTotalAgents: null` request, and an internal caller opting out of the workflow default. Keyless snapshots cover goal tools, goal continuation, and Ralph rounds through the shipped applications.
