import { existsSync, readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';

const { version } = JSON.parse(readFileSync('package.json', 'utf8'));
const problems = [];
if (!/^\d+\.\d+\.\d+$/.test(version)) problems.push(`package.json version is not semver: ${version}`);
if (!existsSync(`docs/release-notes/${version}.md`)) problems.push(`docs/release-notes/${version}.md is missing`);
if (!/^MIT License/.test(readFileSync('LICENSE', 'utf8'))) problems.push('LICENSE is not MIT');
const dirty = execFileSync('git', ['status', '--porcelain'], { encoding: 'utf8' }).trim();
if (dirty) problems.push('working tree has uncommitted changes');
if (problems.length) { console.error(`Release check failed:\n- ${problems.join('\n- ')}`); process.exit(1); }
console.log(`Release check passed for ${version} at commit ${execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()} (nothing was published).`);
