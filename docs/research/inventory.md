# Public Minecraft project inventory

Status: preliminary, 2026-12-02. GitHub connector repository metadata and search were inspected; search is not an exhaustive audit of every owned repository. License values below are GitHub metadata, not legal conclusions. Verify license files and ownership before automatic enrollment. CurseForge links are only shown when corroborated; no link does not establish absence.

Later dated verification sections supersede earlier CurseForge "not yet verified" statements where they provide newer evidence; the original entries remain as the state of knowledge on their dates.

| Repository | GitHub license metadata | CurseForge evidence | Classification |
|---|---|---|---|
| [heaphammer](https://github.com/DurdeuVlad/heaphammer) | Metadata NOASSERTION; [LICENSE contains LGPL v3 and GPL v3](https://github.com/DurdeuVlad/heaphammer/blob/master/LICENSE); exact grant needs checking | [HeapHammer](https://www.curseforge.com/minecraft/mc-mods/heaphammer), project 1687734 | Public mod, license file inspected |
| [GatehouseMC](https://github.com/DurdeuVlad/GatehouseMC) | MIT | [Gatehouse](https://www.curseforge.com/minecraft/mc-mods/gatehouse), project 1689020; page names source repository | Public mod |
| [itemgraph](https://github.com/DurdeuVlad/itemgraph) | MIT | [ItemGraph](https://www.curseforge.com/minecraft/mc-mods/itemgraph), project 1699446; page names source repository | Public mod |
| [straja-mod](https://github.com/DurdeuVlad/straja-mod) | LGPL-3.0 metadata | [Straja](https://www.curseforge.com/minecraft/mc-mods/straja), author dwurdy; repository linkage still needs direct verification | Public mod; proposed match |
| [dawnmine](https://github.com/DurdeuVlad/dawnmine) | Metadata NOASSERTION; [LICENSE says LGPL-3.0-only](https://github.com/DurdeuVlad/dawnmine/blob/main/LICENSE) | Not yet verified | Public mod |
| [create-contour](https://github.com/DurdeuVlad/create-contour) | MIT | Not yet verified | Public mod |
| [dwurdy-sharks](https://github.com/DurdeuVlad/dwurdy-sharks) | LGPL-3.0 metadata | [Project 1693295](https://www.curseforge.com/projects/1693295), linked from its README | Maintained community fork; GitHub metadata does not mark as a fork |
| [lifepath](https://github.com/DurdeuVlad/lifepath) | LGPL-3.0 metadata | Not yet verified | Public mod |
| [dwurdys-storynpcs](https://github.com/DurdeuVlad/dwurdys-storynpcs) | No license returned in metadata | Not yet verified | Public mod, license unverified |
| [dwurdycats](https://github.com/DurdeuVlad/dwurdycats) | NOASSERTION; license unverified | Not yet verified | Maintained fork; GitHub marks as fork |
| [GriefLogger](https://github.com/DurdeuVlad/GriefLogger) | Apache-2.0 metadata | No owned CurseForge association established | Fork; exclude from automatic ownership-based publishing until configured |

Source metadata: [HeapHammer](https://api.github.com/repos/DurdeuVlad/heaphammer), [Gatehouse](https://api.github.com/repos/DurdeuVlad/GatehouseMC), [ItemGraph](https://api.github.com/repos/DurdeuVlad/itemgraph), [Straja](https://api.github.com/repos/DurdeuVlad/straja-mod), [Dawnmine](https://api.github.com/repos/DurdeuVlad/dawnmine), [Create Contour](https://api.github.com/repos/DurdeuVlad/create-contour), [GriefLogger](https://api.github.com/repos/DurdeuVlad/GriefLogger). HeapHammer ID also appears in [Curse Maven snippet](https://www.curseforge.com/minecraft/mc-mods/heaphammer/files/8840097); Gatehouse ID in [file 8874202](https://www.curseforge.com/minecraft/mc-mods/gatehouse/files/8874202).

Completeness gap: the connector uses page offsets 0 and 1, which returned 100 and 99 records respectively; offset 2 returned no records. Searches and descriptions were inspected but not every repository root. Additional Minecraft-related candidates include [rustic-dynamic-economy](https://github.com/DurdeuVlad/rustic-dynamic-economy) (README describes KubeJS proposal), [origins-rustic](https://github.com/DurdeuVlad/origins-rustic) (datapack fork), and [customnpcs-empty-slot-fix](https://github.com/DurdeuVlad/customnpcs-empty-slot-fix) (investigation, not a released mod). Distinguish forks, packs and projects without a verified license before enrollment; investigate unclassified public repositories before calling this complete.

## Verification pass, 2026-12-04

Read-only evidence gathered through the authenticated `gh` CLI (public metadata, license files and READMEs; no writes, no secrets). Enumeration is complete: the owner has **90 public repositories on a single page** (`users/DurdeuVlad/repos`, page 2 empty), closing the earlier completeness gap for the repository list itself.

Resolved facts:

- **heaphammer**: LICENSE is the canonical GNU Lesser GPL v3 text (it incorporates GPL-3.0 terms by design; that is how LGPL-3.0 works, not a dual grant). Whether the grant is "only" or "or-later" is not determinable from the license file alone. Not a fork.
- **GatehouseMC**, **itemgraph**, **create-contour**: LICENSE files exist and match the MIT metadata.
- **dawnmine**, **lifepath**, **straja-mod**: LICENSE files are the canonical LGPL-3.0 text.
- **dwurdy-sharks**: LICENSE detected as LGPL-3.0; README links CurseForge project 1693295 and names the original Ben's Sharks page, corroborating both the project ID and the community-fork status (GitHub does not mark it a fork).
- **dwurdys-storynpcs**: no license file exists (license endpoint 404); all rights reserved, so it is not enrollable as open-source.
- Fork parents confirmed: dwurdycats ← copycats-plus/copycats; GriefLogger ← DAQEM/GriefLogger; BensSharks ← PaoloBen/BensSharks; origins-rustic ← zkamper/origins-rustic.
- **heaphammer-diagnostics-pack** (not previously inventoried): Fabric modpack for server admins bundling HeapHammer; LGPL-3.0 license file; added to the enrollment list as a pack whose enrollment semantics are undecided.
- **straja-mod**: README confirms publication to both Modrinth and CurseForge but names no CurseForge project ID; fetching the public CurseForge page from this environment is blocked (HTTP 403), so the linkage stays unverified rather than guessed.
- rustic-balances, rustic-dungeon-world and rustic-dynamic-economy are SMP datapack/loot-table utilities, two without any license; not enrollment candidates. customnpcs-empty-slot-fix remains an investigation, not a released mod.

Still unknown: every CurseForge correspondence except the three corroborated IDs (1687734, 1689020, 1699446) and 1693295 cannot be re-verified without Core API access (#6) or public page access; and every enrollment decision itself, which only the owner can make. All entries keep `enroll: false`; the `verified` blocks record objective evidence so that an owner decision is the only remaining gate for the owned, licensed, non-fork projects.

## Authenticated CurseForge verification, 2026-12-20

Read-only evidence was gathered through authenticated CurseForge Core API project lookups and searches on 2026-12-20 (`GET /v1/mods/{id}` and `GET /v1/mods/search?gameId=432&searchFilter=...`). No writes were made and no API key or other secret is recorded here.

### Direct project evidence

| CurseForge project | Observed project data | Inventory consequence |
|---|---|---|
| 1693295 | slug `dwurdy-sharks`; name `Dwurdy Sharks`; author `dwurdy`; self-reported source URL `https://github.com/DurdeuVlad/dwurdy-sharks` | Corroborates the GitHub repository `dwurdy-sharks`; link is verified as project evidence, subject to the caveats below |
| 1787774 | slug `dawnmine`; name `Dawnmine`; author `dwurdy`; self-reported source URL `https://github.com/DurdeuVlad/dawnmine` | Newly verifies the previously unverified `dawnmine` correspondence, subject to the caveats below |
| 1693950 | slug `straja`; name `Straja`; author `dwurdy`; source URL absent (`null`) | Author name matches the owner's CurseForge account name, but there is no source link; `straja-mod` remains **author match only, not link-verified** |
| 1716524 | slug `lifepath`; name `Lifepath`; author `dwurdy`; source URL absent (`null`) | Author name matches the owner's CurseForge account name, but there is no source link; `lifepath` remains **author match only, not link-verified** |

### Search evidence and non-matches

- Searches for `create contour`, `dwurdy cats`, and `heaphammer diagnostics` returned no matching owned project.
- The search for `story npcs` returned only projects by unrelated authors.
- The search for `grieflogger` returned project 435029 by author `DAQEM`, which corresponds to the upstream of the owner's fork, not an owned project.

### Caveats

- CurseForge search is fuzzy and not exhaustive; absence from these search results is not proof that a project does not exist.
- An author-name match is not proof of ownership.
- A project `sourceUrl` is self-reported by the project owner; it corroborates a repository link but is not an independent cryptographic proof of control.
- None of this evidence changes any repository or project licensing status.
- No enrollment decision is made here. Every entry remains `enroll: false`; only the owner decides enrollment.

## Ready for owner approval

Current decision-ready inventory synthesis. Blank owner-decision cells are intentionally left for the owner to complete.

| GitHub repo | CurseForge ID | License evidence status | Fork status | Owner decision (enroll yes/no) |
|---|---|---|---|---|
| `DurdeuVlad/heaphammer` | 1687734 — verified | LGPL-3.0 license file inspected; only/or-later unresolved | Not a fork |  |
| `DurdeuVlad/GatehouseMC` | 1689020 — verified | MIT license file verified | Not a fork |  |
| `DurdeuVlad/itemgraph` | 1699446 — verified | MIT license file verified | Not a fork |  |
| `DurdeuVlad/straja-mod` | 1693950 — author-only | LGPL-3.0 license file verified | Not a fork |  |
| `DurdeuVlad/dawnmine` | 1787774 — verified | LGPL-3.0 license file verified | Not a fork |  |
| `DurdeuVlad/create-contour` | none found in fuzzy search | MIT license file verified | Not a fork |  |
| `DurdeuVlad/dwurdy-sharks` | 1693295 — verified | LGPL-3.0 license evidence recorded | Maintained community fork of Ben's Sharks; authorization not recorded |  |
| `DurdeuVlad/lifepath` | 1716524 — author-only | LGPL-3.0 license file verified | Not a fork |  |
| `DurdeuVlad/dwurdys-storynpcs` | none owned; search returned unrelated authors | No license file; all rights reserved | Not a fork |  |
| `DurdeuVlad/dwurdycats` | none found in fuzzy search | License file exists but remains unclassified/NOASSERTION | Fork of `copycats-plus/copycats`; authorization not recorded |  |
| `DurdeuVlad/GriefLogger` | none owned; upstream project 435029 is DAQEM's | Apache-2.0 metadata recorded | Fork of `DAQEM/GriefLogger` |  |
| `DurdeuVlad/heaphammer-diagnostics-pack` | none found in fuzzy search | LGPL-3.0 license file verified | Not a fork; modpack enrollment semantics undecided |  |
