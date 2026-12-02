# MCPatchrunner: product direction

Status: draft, 2026-12-02. User-confirmed direction is distinguished below from proposed defaults. This is a specification, not a description of a working service. The minimum path is deliberately simple: configure sources, poll GitHub releases and CurseForge files, remember seen IDs, and post new releases. Use conservative link matching where clear; otherwise send separate posts. Do not make discovery, exhaustive matching, grouping, or AI a prerequisite for the basic bot.

## Purpose

Publish your work once; MCPatchrunner notices releases and tells your Discord community what changed and where to get them. Its first user is Durdy Workshop, which will self-host its production installation. The software is intended to be open source and customizable by others.

## Problem and audience

Maintainers release projects on GitHub and CurseForge, wait for files to become public, and then must translate changelogs into useful Discord posts. This extra work is easy to forget, especially when release notes are technical or rushed. Community members need concise, accurate information, compatibility details where available, and correct download links. Administrators need low-maintenance configuration and actionable failure information.

## Product promise

Monitor selected public projects, announce eligible releases automatically, and add availability links to the existing announcement when a corresponding release appears on another platform. Basic mode formats source material; optional AI mode prepares a grounded report and writes for Discord. Discord slash commands, a server CLI, and a password-protected dashboard manage the same installation. Production runs on the owner's homelab.

## Confirmed decisions

- MCPatchrunner is open source; specific license is not yet chosen.
- Initial sources: public GitHub releases and publicly available CurseForge files, initially covering the owner's open-source Minecraft mods.
- Announce automatically once a release is public, subject to polling and delivery latency; no normal approval queue.
- Prefer updating one existing Discord announcement with the matching CurseForge or GitHub link; fall back to a second post if the original cannot be edited.
- Basic formatting and optional AI writing are distinct modes. In AI mode, Luna acts as evidence/report worker, Terra writes the Discord post; cache the report for reuse. Exact API models and access require verification.
- Configuration surfaces: Discord commands, server CLI, passworded dashboard. The dashboard must be secure by default.

## Experience

An owner deploys the service, configures Discord and provider credentials, discovers and selects projects, chooses a channel and filters, previews an example, and activates monitoring. Existing releases become a baseline; they are not posted. Future releases create an announcement without manual action. Later matching public files update that message. The reverse order (CurseForge before GitHub) works similarly; unresolved cross-platform matches remain separate. Existing Discord edits should not be assumed to notify members again.

Each message contains the project, version, source, short changelog or honest fallback, validated link, release type if not stable, and verified compatibility where available. Discord role mentions are opt-in. Output should be concise and preserve critical breaking or upgrade warnings. If source evidence is vague, do not invent facts.

## Value and product boundaries

Owner: less repetitive work and visibility into operational failures. Members: readable, source-linked updates. Non-goals: publishing files, uploading mods, ordinary commit announcements, server moderation, billing, a hosted multi-tenant SaaS, or AI chat. Initial release targets one installation and one Discord server. No claims are made that this alone revives a community; measure outcomes over use.

## Proposed defaults pending implementation validation

Five-minute polling; stable releases only; basic writing; no role ping; no public endpoint; max five changes with link to full notes; 7-day catch-up with five-post burst hold; private admin channel; auto-enrollment only where ownership, mod type and license are established. These are design proposals, not platform guarantees. GitHub public visibility does not prove a repository has an open-source license. Ambiguous discovery or matching must remain reviewable.

## Success and acceptance

- A baseline produces no historical flood; each eligible test release is discovered, and ordinary restarts do not create routine duplicates.
- New public releases reach the configured channel; later verified matches update the original message or use the specified fallback.
- A missing AI provider falls back to basic output. No unsupported features, versions, compatibility claims or unintended pings appear in the curated evaluation set.
- Bot can restart without losing configuration or job history. Operators can diagnose failures from Discord, CLI and dashboard. Permanent failures cause an actionable alert.
- Measured operational targets proposed: normal announcement latency under ten minutes under healthy conditions; at least 90% of historical AI previews judged useful by the owner without substantive edits. These are targets, not verified outcomes.

See [behavior](behavior.md), [decisions](decisions.md), and [research](research/README.md).
