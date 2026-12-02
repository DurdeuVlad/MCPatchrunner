# Decisions, unknowns, and milestones

Status: draft; date 2026-12-02.

## Decisions

| Decision | Status | Rationale and alternatives |
|---|---|---|
| Name: MCPatchrunner | Confirmed by owner | Fits Minecraft origins and release delivery; keep source extensible. |
| MIT open source; homelab production | Confirmed | Owner runs their own instance; no hosted SaaS assumed. |
| GitHub + CurseForge | Confirmed | Existing publishing workflow. Polling proposed over inbound webhooks for a simpler homelab. |
| Basic or Luna report → Terra writer | Confirmed roles | Deterministic baseline remains usable; exact API model names/access still unverified. |
| Post on public release, edit for matching platform | Confirmed | Preserves one community announcement; fall back to another post if editing fails. |
| Discord + CLI + password dashboard | Confirmed | Shared configuration store proposed to avoid diverging state. |
| One server, SQLite, Docker, 5-minute polling | Proposed | Operationally small initial deployment; revisit based on measured needs. |
| No auto-match on normalized version alone | Proposed, evidence-backed | HeapHammer duplicate tags and Gatehouse loader-specific tags create ambiguity. |

## Initial implementation stack

The GitHub baseline slice uses Python 3.10+ standard-library HTTP and SQLite with no third-party runtime dependencies. This is a reversible local choice for a small self-hosted service, not a claim that the broader product or its live integrations are complete. SQLite persists the baseline and release IDs atomically; see the root README for usage and limitations.

## Open decisions

Repository default branch protections, initial channel IDs, actual API credentials/model IDs/usage budgets, later stack changes, first deployment hostname and access layer, inclusion of forks and public but license-uncertain projects, and exact discovery auto-enrollment policy. Public should not be presented as automatically open source.

## Milestones

1. **Evidence and product baseline** — product docs; inventory and historical release samples; identify API/model blockers. Evidence: linked source material and honest status. Status: in progress.
2. **Provider feasibility** — authenticated CurseForge reads, visibility transitions, exact model access and repeatable two-model evaluation. Depends on credentials/access. Evidence: redacted live responses and saved comparisons. Status: blocked until access available.
3. **Reliable release-to-Discord slice** — one public source to one test channel with persisted baseline, restart, retries and verified edit. Evidence: end-to-end deployment test. Status: not started.
4. **Full product** — configured projects, both source types, optional two-stage AI, management surfaces, security and homelab operations. Evidence: acceptance cases and real integration testing. Status: not started.

No implementation, release date, feature-complete claim, or budget is implied by these milestones.

## Dashboard implementation choice (2026-12-03)

The first authentication slice uses Flask with Waitress as its WSGI server, retaining SQLite for local state. The server defaults to loopback and does not terminate TLS; remote access requires HTTPS and a private access proxy. Passwords use salted scrypt and sessions are revocable server-side. This is a local implementation choice, not a claim that the full dashboard or deployment exists.
