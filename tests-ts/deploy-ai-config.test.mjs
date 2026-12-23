import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setAiSettings, resolveMode, getAiSettings } from '../dist/ai-settings.js';

const config = JSON.parse(readFileSync(new URL('../deploy/durdy-workshop/sources.json', import.meta.url), 'utf8'));

test('the Durdy Workshop AI block is valid, names the key variable only, and stays basic until the key is set', () => {
  const db = join(mkdtempSync(join(tmpdir(), 'deploy-ai-')), 'state.db');
  const saved = setAiSettings(db, config.ai);
  assert.equal(saved.mode, 'ai');
  assert.equal(saved.terra.credentialEnv, 'OPENAI_API_KEY');
  assert.doesNotMatch(config.ai.instructions, /[\u2013\u2014]/);
  assert.deepEqual(resolveMode(getAiSettings(db), {}).mode, 'basic');
  assert.deepEqual(resolveMode(getAiSettings(db), { OPENAI_API_KEY: 'set' }).mode, 'ai');
  // Every model the deployment uses has a price in the workflow, or the budget check refuses AI.
  const workflow = readFileSync(new URL('../.github/workflows/announce.yml', import.meta.url), 'utf8');
  const prices = JSON.parse(/AI_PRICES_JSON: '(.+)'/.exec(workflow)[1]);
  for (const role of [config.ai.luna, config.ai.terra]) for (const model of [role.model, role.fallbackModel]) assert.ok(prices[model], `${model} has no price`);
  assert.equal(saved.terra.fallbackModel, 'gpt-6-luna');
  assert.match(workflow, /AI_BUDGET_USD: '\d+(\.\d+)?'/);
});
