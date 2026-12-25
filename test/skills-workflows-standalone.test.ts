import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  bundledSkillDirectory,
  bundledSkillPath,
  bundledSkills,
  BUNDLED_PROFILE_NAMES,
  listProfiles,
  loadProfile,
  parseWorkflow,
  PORTABLE_SKILL_NAMES,
  portableSkills,
  resolveBundledSkillRead,
  skillsRoot,
  workflowHelp,
  workflowPrompt,
  workflowRoutes,
} from '../workflows/index.js';

test('bundled skills (ml-research router + 5 standalone portable skills) and profiles/ validate as standalone plain Markdown', () => {
  assert.ok(existsSync(skillsRoot), 'skillsRoot must exist');
  assert.ok(existsSync(bundledSkillDirectory), 'bundledSkillDirectory must exist');
  assert.ok(existsSync(bundledSkillPath), 'bundledSkillPath must exist');

  const mainSkill = readFileSync(bundledSkillPath, 'utf8');
  assert.ok(mainSkill.startsWith('---\nname: ml-research\n'), 'ml-research SKILL.md frontmatter');
  assert.match(mainSkill, /Standalone ML methodology/i);
  assert.match(mainSkill, /Optional MLStack \/ `mlctl` operational integration/i);

  const mlResearch = bundledSkills[0];
  assert.equal(mlResearch.name, 'ml-research');
  for (const ref of mlResearch.references) {
    const refPath = join(bundledSkillDirectory, 'references', ref);
    assert.ok(existsSync(refPath), `Missing reference ${ref}`);
    const content = readFileSync(refPath, 'utf8');
    assert.match(content, /^#\s+\S+/m, `Reference ${ref} must start with a Markdown heading`);
  }

  // Validate 6 top-level standalone portable skills + router references + allowlist
  assert.deepEqual([...PORTABLE_SKILL_NAMES], ['ml-onboard', 'ml-design', 'ml-debug', 'ml-evaluate', 'ml-review', 'ml-visualization']);
  assert.equal(portableSkills.length, 6);
  for (const skill of portableSkills) {
    assert.ok(existsSync(skill.path), `Missing standalone skill ${skill.name} at ${skill.path}`);
    const content = readFileSync(skill.path, 'utf8');
    assert.ok(content.startsWith(`---\nname: ${skill.name}\n`), `${skill.name} SKILL.md frontmatter`);
    assert.match(content, /## Standalone ML methodology/i, `${skill.name} must have Standalone ML methodology section`);
    assert.match(content, /## Optional MLStack \/ `mlctl` operational integration/i, `${skill.name} must have Optional MLStack section`);
    assert.ok(mainSkill.includes(`../${skill.name}/SKILL.md`), `ml-research router must link to ${skill.name}`);
    assert.ok(bundledSkills.some(entry => entry.name === skill.name && entry.path === skill.path), `bundledSkills must include ${skill.name}`);
    assert.equal(resolveBundledSkillRead(skill.path), skill.path, `Bundled skill allowlist must permit reading ${skill.name}`);
    for (const ref of skill.references) {
      const refPath = join(skillsRoot, skill.name, 'references', ref);
      assert.ok(existsSync(refPath), `Missing reference ${skill.name}/references/${ref}`);
      assert.equal(resolveBundledSkillRead(refPath), refPath, `Allowlist must permit reading ${skill.name}/references/${ref}`);
    }
    for (const extra of skill.extraFiles) {
      const extraPath = join(skillsRoot, skill.name, extra);
      assert.ok(existsSync(extraPath), `Missing extra file ${skill.name}/${extra}`);
      assert.equal(resolveBundledSkillRead(extraPath), extraPath, `Allowlist must permit reading ${skill.name}/${extra}`);
    }
  }

  // ml-onboard must explicitly cover all 3 repo archetypes + imported/reported history + zero-edit adoption + readiness gate
  const onboardSkill = readFileSync(join(skillsRoot, 'ml-onboard', 'SKILL.md'), 'utf8');
  assert.match(onboardSkill, /New repo/i);
  assert.match(onboardSkill, /Organized existing repo/i);
  assert.match(onboardSkill, /Messy existing repo/i);
  assert.match(onboardSkill, /mlctl run import/);
  assert.match(onboardSkill, /reported/i);
  assert.match(onboardSkill, /metrics_regex|metrics-regex/);
  assert.match(onboardSkill, /mlctl study readiness/);

  // Validate mlstack-workflows (Desktop/Workbench) and mlstack-external (T3 Code / Antigravity MCP) + plugin template
  const wfSkillPath = join(skillsRoot, 'mlstack-workflows', 'SKILL.md');
  assert.ok(existsSync(wfSkillPath), 'mlstack-workflows SKILL.md must exist');
  const wfSkill = readFileSync(wfSkillPath, 'utf8');
  assert.ok(wfSkill.startsWith('---\nname: mlstack-workflows\n'));
  assert.match(wfSkill, /Workbench or Desktop chat/i);

  const extSkillDir = join(skillsRoot, 'mlstack-external');
  const extSkill = readFileSync(join(extSkillDir, 'SKILL.md'), 'utf8');
  assert.ok(extSkill.startsWith('---\nname: mlstack-external\n'));
  assert.doesNotMatch(extSkill, /```mlstack-proposal/);
  assert.match(extSkill, /mlstack_run_propose/);
  assert.ok(existsSync(join(extSkillDir, 'references', 'approval-loop.md')));
  assert.ok(existsSync(join(extSkillDir, 'references', 'tools.md')));

  const agyPluginRoot = resolve('integrations/hosts/antigravity/mlstack');
  const pluginJson = JSON.parse(readFileSync(join(agyPluginRoot, 'plugin.json'), 'utf8')) as { name: string };
  assert.equal(pluginJson.name, 'mlstack');
  const agyRules = readFileSync(join(agyPluginRoot, 'rules', 'AGENTS.md'), 'utf8');
  assert.ok(agyRules.trim().split(/\r?\n/).length <= 20, 'Always-on Antigravity AGENTS.md must stay <= 20 lines');

  assert.deepEqual(listProfiles().map(p => p.name), [...BUNDLED_PROFILE_NAMES]);
  for (const name of BUNDLED_PROFILE_NAMES) {
    const bundle = loadProfile(name);
    assert.ok(bundle.skill_md.startsWith(`---\nname: ${name}\n`), `${name} SKILL.md frontmatter`);
    assert.match(bundle.skill_md, /Agent-Agnostic Methodology/i);
    assert.match(bundle.skill_md, /Optional `mlctl --json` Control Plane/i);
    assert.match(bundle.profile_yaml, new RegExp(`^name:\\s*${name}$`, 'm'));
    assert.match(bundle.agents_shim, /mlctl/);
  }
});

test('workflows/ runs completely standalone in a fresh Node process with zero Pi, Engine, or SQLite imports', () => {
  const script = `
    import * as wf from ${JSON.stringify(resolve('dist/workflows/index.js'))};
    const parsed = wf.parseWorkflow('/ml --plan experiment compare lr schedules');
    const prompt = wf.workflowPrompt(parsed);
    const profiles = wf.listProfiles().map(p => p.name);
    console.log(JSON.stringify({
      routes: wf.workflowRoutes.map(r => r.name),
      parsed,
      hasPrompt: prompt.includes('Selected workflow: experiment'),
      hasHelp: wf.workflowHelp.includes('/ml define'),
      profiles,
    }));
  `;
  const out = execFileSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8' });
  const result = JSON.parse(out) as {
    routes: string[];
    parsed: ReturnType<typeof parseWorkflow>;
    hasPrompt: boolean;
    hasHelp: boolean;
    profiles: string[];
  };
  assert.deepEqual(result.routes, workflowRoutes.map(r => r.name));
  assert.equal(result.parsed.route, 'experiment');
  assert.equal(result.parsed.mode, 'plan');
  assert.equal(result.parsed.request, 'compare lr schedules');
  assert.equal(result.hasPrompt, true);
  assert.equal(result.hasHelp, true);
  assert.deepEqual(result.profiles, [...BUNDLED_PROFILE_NAMES]);
  assert.ok(workflowPrompt(result.parsed).includes('references/experiment.md'));
  assert.ok(workflowHelp.includes('/ml --discuss'));
});

test('bundled read allowlist rejects symlink files and ancestors, directories, and traversal', () => {
  const root = mkdtempSync(join(tmpdir(), 'mlstack-skill-allowlist-'));
  try {
    const installed = join(root, 'installed');
    const references = join(installed, 'references');
    mkdirSync(references, { recursive: true });
    const target = join(root, 'target.py');
    writeFileSync(target, '# target\n');
    const onboard = join(references, 'onboard.md');
    writeFileSync(onboard, '# Onboard\n');
    assert.equal(resolveBundledSkillRead(onboard, installed), onboard);
    assert.equal(resolveBundledSkillRead(`${references}/../references/onboard.md`, installed), undefined);
    assert.equal(resolveBundledSkillRead('references/onboard.md', installed), undefined);
    writeFileSync(join(references, 'unreviewed.md'), '# Unreviewed\n');
    assert.equal(resolveBundledSkillRead(join(references, 'unreviewed.md'), installed), undefined);
    mkdirSync(join(references, 'review.md'));
    assert.equal(resolveBundledSkillRead(join(references, 'review.md'), installed), undefined);
    symlinkSync(target, join(references, 'debugging.md'));
    assert.equal(resolveBundledSkillRead(join(references, 'debugging.md'), installed), undefined);
    // Even an allowlisted filename beneath a symlinked references directory must remain contained.
    const other = join(root, 'other-installed');
    mkdirSync(other);
    symlinkSync(references, join(other, 'references'));
    assert.equal(resolveBundledSkillRead(join(other, 'references', 'onboard.md'), other), undefined);
    const alias = join(root, 'installed-alias');
    symlinkSync(installed, alias);
    assert.equal(resolveBundledSkillRead(join(alias, 'references', 'onboard.md'), alias), undefined);
    assert.equal(resolveBundledSkillRead(join(references, 'define.md'), installed), undefined);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
