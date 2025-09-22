# Multi-Agent Control Surface Front-End Plan

This document translates the orchestrator + message-bus spec into a front-end delivery plan. It keeps the UI framework-agnostic while defining views, data contracts, and interaction patterns that can be implemented with any modern stack (e.g., Vite + vanilla TS, React, Svelte).

## 1. Conceptual Model

- **Projection of the bus**: Every panel reflects state the orchestrator exposes (agents, sensors, incidents, optimizations, customers). No hidden state lives only on the client.
- **Action surface**: Agent capabilities are surfaced as forms that submit first-class tasks with approvals, dry-runs, and audit history.
- **Store-first architecture**: A thin event-processing layer updates a normalized store keyed by domain ids (agents, incidents, tasks, sensors). Views subscribe to derived selectors, keeping the UI reactive to SSE/WebSocket events.

## 2. Core Screens & Responsibilities

| View | Purpose | Key Blocks |
| --- | --- | --- |
| **Overview** | One-glance system status | KPIs, 24h timeline, top incidents, active optimizations, health summary |
| **Live Feed** | Realtime event stream | Virtualized list, filters (type, agent, severity, location), bookmarks/permalinks, pause/resume |
| **Incidents** | Alert triage | Correlation-group list, severity filters, runbook actions (acknowledge, escalate, mute, resolve) |
| **Network** | Spatial context | Zone map, node drill-down, anomaly overlays, leak halos, sensor history |
| **Agents** | Six agent cards leading to detail pages | Status, last heartbeat, quick controls, capability-driven actions |
| **Optimize** | Manage optimization plans | Proposed plans, dry-run diffs, apply/revert lifecycle with approvals |
| **Reports** | Operability reporting | Run now drawer, schedules, inline charts, downloads/shares |
| **Customers** | Customer Agent inbox | Conversations, status widgets, proactive message compose |

## 3. Event Stream → UI Mapping

Incoming bus messages use a shared envelope `{ id, type, timestamp, data, sender, priority }`. The stream client routes each `type` into domain-specific reducers:

| Message Type | Store Update | View Effects |
| --- | --- | --- |
| `data_collected` | Append to sensor history; increment rolling KPI buffer | Live Feed entry, micro sparkline bump on sensor cards |
| `anomaly_detected` | Flag sensor anomaly, create draft incident | Live Feed entry, badge on sensor tile, link to incident detail |
| `leak_detected` | Open incident with probable location | Highlight node in Network, prompt in Incidents |
| `alert_created`/`alert_updated` | Upsert incident row status | Toast on high/critical; update list + detail thread |
| `optimization_completed` | Update optimize store (plan status) | Button state flips Apply→Revert; diff card refreshed |
| `maintenance_needed` | Tag incident as maintenance | Secondary tab pre-filter in Incidents |
| `agent_health_change` | Update agent health metrics | Overview health widget & agent card status dot |
| `task.updated`/`task.completed`/`task.failed` | Update pending action tasks | Action drawer log stream & audit cards |

Events are batched through a queue to keep 60fps rendering under burst load. Consumers request pagination for initial state; the stream only handles deltas.

## 4. Agent Detail Layout & Actions

Every agent page follows a consistent layout:

1. **Header**: status dot, uptime, last heartbeat age, tasks completed. Quick actions (`Ping`, `Restart`) render as low-danger capability buttons.
2. **Capabilities Panel**: Fetched via `GET /agents/{id}/capabilities`. Each capability carries `action_id`, `title`, `danger_level`, `supports_dry_run`, and `params_schema` (JSON Schema). The UI renders forms dynamically.
3. **Recent Activity**: Filtered message bus feed for the agent (last N events).
4. **Guardrails**: Danger badges adjust form UX (see Action Model).

Example capability data:

```json
{
  "action_id": "optimizer.apply_pressure_plan",
  "title": "Apply pressure plan",
  "danger_level": "high",
  "supports_dry_run": true,
  "params_schema": {
    "type": "object",
    "properties": {
      "plan_id": { "type": "string" },
      "notes": { "type": "string" }
    },
    "required": ["plan_id"]
  }
}
```

### Action Submission Lifecycle

1. **Render**: UI auto-generates fields from `params_schema`. Required fields enforce validation.
2. **Guardrails**:
   - `low`: single confirm.
   - `medium`: confirm + require reason text.
   - `high`: forced dry-run; transitions to approval view.
3. **Submit**: `POST /actions` with `{ action_id, agent_id, params, dry_run, idempotency_key }`.
4. **Observe**: Subscribe to `task.*` events; stream logs into live task view.
5. **Audit**: Completed tasks render immutable cards with before/after, actor, timestamps.

Approvals for `high` actions gate progression: dry-run produces diff, then an approver must confirm with explicit phrase before the real run triggers.

## 5. Incidents Experience

- **List**: Correlation groups (`group_id`) as primary rows; expand to view constituent alerts.
- **Affordances**: Acknowledge, Assign, Add note, Silence rule (scoped + time-boxed), Resolve.
- **Detail**: Triggering sensor series, network location, causal hints from Analysis Agent, runbook steps with inline action buttons.
- **Noise Control**: Muting a rule sets `silenced_until`; Live Feed honours the suppression by graying items.

## 6. Network Visualization

- Default aggregations at zone level; D3 or WebGL layer for performance.
- Nodes encode pressure/risk via color; tooltips show latest metric, quality score, last anomaly.
- Leak events draw a soft halo using the probable location + confidence. Clicking links to the incident detail and loads historical sensor data.
- Drill-down loads sensor-level chart (use lazy fetch to keep idle cost low).

## 7. Optimize View

- **Plans Table**: Proposed plans with metadata (created_by, scope, energy delta).
- **Dry-Run Drawer**: Show diff (pressures by zone, SLA risk). Required for high danger actions.
- **Apply/Revert**: Buttons map to `optimizer.apply_*` and `optimizer.revert_*` capabilities, carrying snapshot IDs.
- **History**: Timeline of applied plans with result metrics.

## 8. Reports Workflow

- **Run Now Drawer**: Presets (Daily Ops, Weekly Performance, Monthly Compliance) + custom timeframe.
- **Result View**: Inline charts, metrics, and attachments. Provide `Download` (PDF/CSV) and `Share` link (permalink).
- **Scheduler**: Cron-style UI (“every weekday at 06:00”). Back-end returns next run timestamp.

## 9. Customers Surface

- **Inbox**: Conversation threads with filtering per customer.
- **Assistant Sidebar**: Customer Agent prompts; requires explicit confirmation of recipients/channels.
- **Customer Detail**: Online sensors count, active alerts, last communication, quick “Send status” action.

## 10. Action Model Guardrails

| Danger Level | UX Requirements | Defaults |
| --- | --- | --- |
| Low | Simple confirmation | Button submits immediately |
| Medium | Confirmation + textual reason field | Prefill reason suggestions |
| High | Forced dry-run, diff review, two-person approval | Disable until Sandbox or approval obtained |

Reversions always available via stored snapshots (presented as clickable cards).

## 11. Degradation & Health States

- **Agent Card Striping**: If `last_heartbeat` exceeds threshold, render striped background, disable actions, show tooltip reason.
- **Overview Health Heatmap**: Response time, error rate, memory, CPU across agents; click to open raw metrics chart.
- **Sandbox Indicator**: Visible pill toggles real vs sandbox; high-impact actions require sandbox or explicit approval.

## 12. Live Feed UX Details

- Virtualized infinite list (e.g., IntersectionObserver + windowing library).
- Filters: type, severity, agent, location, text search. Save filter sets as named views.
- Pause button halts auto-scroll; new events queue until resumed.
- Bookmark icon copies permalink to the event id.
- Clicking event navigates to contextual detail (incident, agent, report, task).

## 13. Global Interaction Patterns

- **Progressive disclosure**: Summary → detail → raw log.
- **Command palette**: `⌘K` quick actions (Dry-run plan, Acknowledge incident, etc.).
- **Audit-first**: Every action/task writes immutable card with metadata and diff.
- **Keyboard support**: Arrow navigation in lists, shortcuts for acknowledge/resolve.

## 14. Implementation Phasing

1. **Event Stream & Store**: Build SSE/WebSocket client, normalized store, selectors per domain.
2. **Agent Surfaces**: Card grid + shared Action Form renderer + task viewer.
3. **Incidents Module**: Correlation grouping, runbook action wiring.
4. **Optimize Module**: Dry-run diff viewer, Apply/Revert lifecycle.
5. **Reports Module**: Run-now flow, scheduler, chart rendering.
6. **Network Visualization**: Map/schematic with halo overlays, drill-down.
7. **Approvals & Sandbox Layer**: Danger-level UX, approvals, audit log integration.

Each phase ships usable functionality while laying groundwork for the next. Guardrails and audit workflows are layered progressively once actions exist.

## 15. Minimal API Contracts

- **Events**: `{ id, type, timestamp, data, sender, priority }`
- **Tasks**: `{ task_id, action_id, status, created_at, logs, result }`
- **Incident Rows**: `{ incident_id, group_id, severity, title, status }`
- **Capabilities**: Provided per agent with JSON Schema-driven params.

## 16. Tech Notes (if using Vite + TS)

- Event client module exports subscribe/unsubscribe helpers; uses `EventSource` for SSE with reconnect logic.
- Store can be implemented with lightweight signals or Redux Toolkit—keep serialization simple for devtools.
- JSON Schema form renderer built once (leverage Ajv for validation if desired) and reused across all capabilities.
- Virtualized list (e.g., `@tanstack/virtual-core`) keeps Live Feed smooth.
- Map layer can use WebGL (Three.js) or SVG + D3; ensure graceful fallback on no-WebGL.

---

This plan keeps the front end aligned with the orchestrator contract, exposes agent actions safely, and scales from live monitoring to approvals-driven operations without sacrificing clarity.
