# Luna / Terra historical evaluation

Status: initial manual baseline only, 2026-12-02. Neither Luna nor Terra was invoked for this experiment; no two-model result, API entitlement, model access or cost has been measured. This assistant's example below is not represented as a Luna/Terra run.

## Source case: ItemGraph v0.3.2

The [GitHub release](https://github.com/DurdeuVlad/itemgraph/releases/tag/v0.3.2) reports a Fabric 1.21.1 server build, four loader/provider artifacts including variants for GriefLogger 1.2.10-1.21.1, and artifact naming changes. Corresponding [CurseForge Fabric compatible file](https://www.curseforge.com/minecraft/mc-mods/itemgraph/files/8999439) is publicly visible.

**Basic-mode excerpt, manually constructed:**

> ItemGraph 0.3.2: Fabric 1.21.1 server build; GriefLogger-compatible variants for Fabric and NeoForge; artifact names include loader and provider. See full release notes.

**Two-model output:** NOT RUN. The above is a human/assistant-created baseline and is not benchmark output. Do not assert AI quality or claim a fair comparison yet.

## Additional test cases

- [HeapHammer v1.1.1](https://github.com/DurdeuVlad/heaphammer/releases/tag/v1.1.1): long compatibility matrix and commit-style changes; test user-facing relevance and correct scope.
- [GatehouseMC v1.2.2](https://github.com/DurdeuVlad/GatehouseMC/releases/tag/v1.2.2): cumulative changelog; test that older versions are not represented as new changes.
- [ItemGraph v0.4.0-beta.1](https://github.com/DurdeuVlad/itemgraph/releases/tag/v0.4.0-beta.1): preserve backup/migration warning and beta status.
- [ItemGraph v0.4.1](https://github.com/DurdeuVlad/itemgraph/releases/tag/v0.4.1): security-sensitive duplication fix; prohibit extrapolated exploitability or unsupported claims.

## Protocol

For at least five historical releases, capture immutable release data and hash, manually annotate shipped user-facing claims and critical warnings, run deterministic formatting, Luna evidence report, and Terra copy with exact models, prompts, versions, settings, token counts, costs and timestamps recorded. Run three repetitions per case if budget permits. Independently assess claim support, omissions, compatibility, warning preservation, brevity and readability; preserve output and evidence identifiers. Compare against both basic and a single-model writer before concluding a second model is worth its cost. Test prompt-injection content, absent changelogs, competing release lines, oversized notes, failures and fallback. Never include API keys in artifacts.

## Model availability

The current execution environment offers model identifiers `gpt-6-luna` and `gpt-6.1-terra` as agent runtime choices, but this is not proof they are available through the user's OpenAI API account or equivalent to ChatGPT subscription access. [OpenAI's API pricing page](https://platform.openai.com/pricing) lists those names in retrieved content, but retrieved pricing variants differ; consult the live page and API account before budgeting. Model discovery and real authenticated Responses API calls with structured output remain untested. Do not claim access or quote a firm price based on these notes.

## Capture runner addendum

`npm run ai:eval` captures immutable case evidence and model outputs without scoring them. The runner does not decide whether any output is accurate, complete, readable, or worth its cost; those judgments remain a manual assessment responsibility.

Create or curate `docs/research/ai-eval-cases.json` first. A read-only snapshot helper can copy recent public GitHub releases into that file for curation:

```sh
node --env-file-if-exists=.env scripts/ai-eval-capture.mjs snapshot owner/repo --count 5
```

The snapshot helper never overwrites existing cases. The runner records a SHA-256 hash for every case and writes `docs/research/ai-eval-cases.lock.json`; later content changes make the run refuse to start rather than silently comparing different inputs.

A capture run looks like:

```sh
OPENAI_API_KEY=<key> LUNA_MODEL=<model> TERRA_MODEL=<model> \
AI_BUDGET_USD=2 AI_PRICES_JSON='<price json>' \
npm run ai:eval -- --modes basic,single,two-stage --repeats 1 --max-usd 1
```

Use `--dry-run` first to inspect planned calls and the conservative worst-case estimate; it makes zero provider requests. `--only`, `--cases`, and `--out` select a case, input file, and output directory. Output directories contain one JSON artifact per case/mode/repeat, an unscored `index.json`, and a README with blank human-assessment tables. Until those tables are completed against the original sources, the captured results are evidence inputs only, not a model-access or model-quality conclusion.
