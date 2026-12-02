# Business and product scope

Status: draft. Ownership: Vlad Durdeu as initial maintainer; intended visibility: public/open source, license not yet chosen.

## Problem and beneficiaries

Creators publish GitHub releases and CurseForge files, then manually rewrite and post updates to Discord. This is easy to forget and a rushed changelog may be hard for community members to read. Maintainers save time; server members see what changed and where to obtain it. No pricing, revenue model or user-growth claim has been decided.

## First useful outcome

An operator configures a Discord destination and selected public GitHub repositories and CurseForge project IDs. MCPatchrunner baselines existing releases, periodically checks for new public releases, formats the changelog and posts a link. Seen IDs persist across restart. If a later platform file can be reliably associated with an existing announcement, edit that post; otherwise post the file separately. Missed calls retry and errors are visible.

## Broader agreed product

Optional Luna report and Terra writer, both replaceable via configuration and falling back to basic formatting; Discord commands, server CLI and password-protected dashboard; a homelab deployment. These features may arrive in separate small issues. Source text is untrusted; do not invent facts or ping roles without explicit configuration. The bot does not publish releases or upload files.

## Acceptance and unknowns

Demonstrate the basic flow with a real test Discord channel and reachable providers, including no historical flood and persistence across restart. Research notes distinguish website observations from untested API behavior. Target stack, license, project/channel IDs, model access and credentials remain open. No production service has been built. See [product direction](product.md), [behavior](behavior.md), [decisions](decisions.md), and [milestones](Milestones.md).
