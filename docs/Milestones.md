# Outcome milestones

Status: draft. Owner: Vlad Durdeu. No dates promised. M0–M4 below are proposed outcome milestones, not GitHub milestone records.

Progress as of 2026-12-20 (from `main` at `3d9643d` and the issue tracker; tests were not re-run for this update): the implementation slices for M1 and M3 and the mocked parts of M2 and M4 are merged, including the 0.1.0 release materials. Every outcome that needs live access is unproven. Six issues remain open and labelled `blocked`: #6 and #3 (CurseForge Core API key), #16 (owner enrollment decisions), #17 (real model access), #22 (end-to-end validation with live credentials) and #23 (first public release). Nothing here asserts that a real provider, Discord server or model was tested.

Checked 2026-12-02: the [public repository](https://github.com/DurdeuVlad/MCPatchrunner) uses `main` as its default branch and has an [MIT license](../LICENSE). Its [issue tracker](https://github.com/DurdeuVlad/MCPatchrunner/issues) contains 23 open issues; the GitHub milestones API returned no milestone records. These observations describe repository setup, not implemented product behavior.

## M0 — Documented and connected project

Outcome: public repository with the product direction and source-backed research; small reviewable issue/PR policy. Evidence: the remote URL and committed documentation. As checked above, the repository and issue tracker exist; GitHub milestone records have not been created. The M0 outcome remains proposed, and the documentation remains draft.

## M1 — One release reaches Discord

Outcome: configured public GitHub release monitoring posts a new release to a test channel without a historical flood and persists its checkpoint across restart. Dependencies: chosen stack and Discord test credentials. Prove with a controlled release, restart and recorded result. Excludes CurseForge, AI and dashboard from this first slice.

## M2 — CurseForge and cross-platform update

Outcome: public CurseForge files announce, and an unambiguous linked file updates the existing Discord post; uncertain matches remain separate. Dependency: working CurseForge read API access and observed visibility. Prove with a real eligible file or documented accessible test and a controlled matching case.

## M3 — Hands-off operations and controls

Outcome: homelab deployment, usable Discord management, server CLI, passworded dashboard, diagnostics and recovery. Deliver interfaces as individually bounded issues; avoid making every interface a prerequisite for earlier tests. Evidence: restart, credential handling, access and failure recovery demonstrated.

## M4 — Optional grounded AI

Outcome: Luna generates a cached evidence report and Terra writes a source-grounded message, with basic fallback. Dependencies: exact provider/model availability and evaluation access. Evidence: reproducible comparisons on historical releases, failure handling and supported claim review. No entitlement or quality result is assumed.
