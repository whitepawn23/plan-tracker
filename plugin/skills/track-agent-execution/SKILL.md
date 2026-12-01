---
name: track-agent-execution
description: Use Plan Tracker to create, maintain, and display persistent work plans through MCP when executing tasks with multiple stages, milestones, or verification steps. Includes architecture, audits, data processing, implementations, text deliverables, and resumed work. Skip simple questions, translations, one-off lookups, and proposals for future work.
---

# Track agent execution

Use Plan Tracker with synthetic data only. Write plan content in the user's language unless they explicitly request another language. Preserve the user's wording and Unicode content. In Codex, the primary agent tracks execution with `plan_*` and avoids a duplicate `update_plan` checklist. Use a Plan Mode proposal as input once execution starts.

## Find the plan

- Start tracked work with `plan_get({})`. For a status-only request, report that result and open the panel only if asked. Reuse a matching active plan and its activity IDs. Search with `plan_list` only when an earlier match is plausible. Read a matching inactive plan by ID and use `plan_activate` before editing it. The panel selector only changes the view.
- Create a plan before executing the first new milestone when no matching plan exists. To incorporate a plan already defined in this conversation, preserve its scope, stage boundaries, and verifiable states. Keep completed stages distinct and update only states supported by the conversation. Flag gaps and any difference in calculated progress. Reuse an existing matching Tracker plan.
- Use meaningful root activities and one level of subactivities where needed. Give each new activity a short title and a specific objective and scope, preferably in 100–300 characters. Summarize the plan objective in its description in at most 240 characters without repeating the title.

## Track execution

- When the host supports it, call `plan_panel` once when starting tracking for a new plan unless the panel is already known to be open. During ongoing work, reopen it only on request or when there is reason to believe it closed and needs to be shown. Use existing context to make that decision without probing the panel.
- Mark the current executable activity `in_progress` before starting. Record actual milestones and combine handoffs in one update when practical. Preserve completed work and IDs when adapting scope. Mark work complete when its scope is satisfied. Read history only when a decision depends on earlier revisions.
- Use `blocked` for a real impediment and `deferred` for deliberate postponement. Supply the corresponding reason. Resume deferred work only with justification. Use `cancelled` for work removed from scope. Continue independent work when possible, and leave the plan open while work remains blocked or deferred.
- Never use `set_status` on an activity with children. The server automatically derives its state and progress from its subactivities. Only one executable activity can be in progress. Use `parentActivityId` to add or reorder children. Add a first child only to a root that has never left pending.

## Write and recover

- Use the latest returned revisions. Send `expectedRevision` for activity changes and `expectedSelectionRevision` when switching plans or updating without a plan ID. Switch only after a justified transition of any activity in progress. Never complete, cancel, or defer work merely to switch plans. Set `replaceUnfinished` only after an explicit decision.
- On `derived_status`, identify and remove parent activity status changes from the batch. Reread and reconcile the plan when needed, then resend only valid changes with a new `operationId`.
- On conflicts, temporary storage errors, or uncertain writes, reread the affected plan or active selection and reconcile before retrying. Reuse an operation ID only for the exact original request. Use a fresh ID for changed arguments. When tracking is unavailable or a write is declined, continue the user's work and report the gap. On recovery, record only missing milestones that are authorized.
