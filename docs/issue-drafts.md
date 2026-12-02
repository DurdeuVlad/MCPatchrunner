# Initial issue drafts

Status: historical drafts, superseded by the linked GitHub issues below. Checked 2026-12-02: the [issue tracker](https://github.com/DurdeuVlad/MCPatchrunner/issues) contains 23 open issues; consult each issue for its current scope, dependencies and status. M1 and M2 below are proposed outcomes, not GitHub milestone records. Scope each issue and its PR to at most 1,000 added plus deleted text lines; split before implementation if it will not fit. See [milestones](Milestones.md) and [AGENTS.md](../AGENTS.md).

## 1. [Baseline configured GitHub releases without posting history](https://github.com/DurdeuVlad/MCPatchrunner/issues/1)

**Intent:** Maintainers can begin watching a public repository without spamming old releases. **Milestone:** M1.

**Expected behavior:** Accept a configured public repository, fetch published releases, persist existing release IDs on first successful scan. Reject inaccessible/private sources and leave failed scans retryable.

**Acceptance:** Existing releases cause zero messages; a failed fetch does not mark baseline complete; a restart preserves the baseline; drafts are ineligible and prereleases follow configuration. Public-only check is tested.

**Scope:** source configuration, read-only GitHub fetching, persistent baseline; no Discord post or CurseForge. **Dependencies:** stack and storage choice, no live credentials needed for deterministic tests. **Verification:** fixtures for empty, populated and failed responses plus restart; prove real public API read when available. Status: needs-input for stack.

## 2. [Announce new GitHub releases to a configured Discord channel](https://github.com/DurdeuVlad/MCPatchrunner/issues/2)

**Intent:** Community members see new releases without manual copy-paste. **Milestone:** M1.

**Expected behavior:** On later scans, format the new release title, changelog and verified source link, then send to the configured channel. Persist delivery state; no pings by default.

**Acceptance:** One new release yields a readable message; an empty changelog yields a factual fallback; multiple unseen releases are processed; restart does not normally repost; provider or Discord failures remain recoverable; mentions in source text do not ping anyone. Do not promise exactly-once delivery for ambiguous sends.

**Scope:** basic formatting, Discord send and persisted delivery. **Non-goals:** AI, CurseForge, web dashboard. **Dependencies:** issue 1; bot token and test server for end-to-end verification. **Verification:** meaningful automated tests plus controlled real Discord test when credentials are available. Status: needs-input for stack and test channel.

## 3. [Monitor public CurseForge files](https://github.com/DurdeuVlad/MCPatchrunner/issues/3)

**Intent:** A community sees updates when CurseForge files become public. **Milestone:** M2.

**Expected behavior:** Watch configured project IDs, baseline existing eligible files, fetch new file changelogs and post reliable links using the existing delivery path.

**Acceptance:** File discovery, first-run baseline, new-file delivery, persistent IDs and failure retry work; only publicly available eligible files post; source HTML is made Discord-readable. API visibility and approval semantics are verified rather than guessed.

**Scope:** CurseForge source integration. **Non-goals:** automatic cross-platform matching or AI. **Dependencies:** issue 2 and CurseForge Core read API key; [research](research/curseforge.md). **Verification:** fixtures for pagination and failures plus real redacted API observations. Status: blocked on API access and visibility proof.

## 4. [Update an announcement when the same release reaches a second platform](https://github.com/DurdeuVlad/MCPatchrunner/issues/4)

**Intent:** Keep one announcement when a known release later becomes available on another platform. **Milestone:** M2.

**Expected behavior:** Match only on a verified explicit link or an unambiguous configured rule; edit the bot's original message with the new link. If the match is unclear, post separately. If the original cannot be edited, post a brief fallback when channel permissions permit.

**Acceptance:** Verified matching updates one original post; ambiguous normalized tags remain separate; edit failures are distinguished from unavailable channels; a later file does not create repeated fallback spam. Compare HeapHammer and Gatehouse [cases](research/release-matching.md).

**Scope:** linking and update behavior only. **Non-goals:** AI matching, broad discovery or deletion of prior announcements. **Dependencies:** issues 2 and 3. **Verification:** deterministic examples including duplicate tags and a real Discord message edit where available. Status: draft.

The [issue tracker](https://github.com/DurdeuVlad/MCPatchrunner/issues) also contains separate issues for operator controls, dashboard, CLI, deployment, and Luna/Terra evaluation and integration; these four historical drafts are not the whole product. Each eventual PR must include intent, expected behavior, acceptance evidence, user context, scope, non-goals, verification, risks and unknowns.
