import { realpathSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { listProfiles, profileFiles } from './profiles.js';

export {
  BUNDLED_PROFILE_NAMES,
  listProfiles,
  loadProfile,
  loadResearcherProfile,
  profileDirectory,
  profileFiles,
  profilesRoot,
  researcherProfileDirectory,
  type ProfileBundle,
  type ProfileName,
} from './profiles.js';

export type WorkflowMode = 'discuss' | 'plan' | 'act';
/** Mutable host-owned policy; tool calls never choose or widen their own mode. */
export interface WorkflowAccess { mode: WorkflowMode; documentPaths?: readonly string[]; }
export const skillsRoot = fileURLToPath(new URL('../../skills/', import.meta.url));
export const bundledSkillDirectory = join(skillsRoot, 'ml-research/');
export const bundledSkillPath = join(bundledSkillDirectory, 'SKILL.md');
export const planningDocuments = ['plan.md', 'docs/ml-project.md', 'docs/ml-report.md', '.mlstack/project.md', '.mlstack/research.md'] as const;
export const PORTABLE_SKILL_NAMES = [
  'ml-onboard',
  'ml-design',
  'ml-debug',
  'ml-evaluate',
  'ml-review',
  'ml-visualization',
] as const;
export type PortableSkillName = typeof PORTABLE_SKILL_NAMES[number];
const PORTABLE_SKILL_META: Record<PortableSkillName, { references: readonly string[]; extraFiles: readonly string[] }> = {
  'ml-onboard': { references: [], extraFiles: [] },
  'ml-design': { references: [], extraFiles: [] },
  'ml-debug': { references: [], extraFiles: [] },
  'ml-evaluate': { references: [], extraFiles: [] },
  'ml-review': { references: [], extraFiles: [] },
  'ml-visualization': {
    references: [
      'chart-selection.md',
      'scientific-reporting.md',
      'visual-design.md',
      'statistical-communication.md',
    ],
    extraFiles: [
      'examples/comparison.html',
      'examples/training-curves.html',
      'examples/research-report.html',
    ],
  },
};
export const portableSkills = PORTABLE_SKILL_NAMES.map(name => ({
  name,
  path: join(skillsRoot, name, 'SKILL.md'),
  references: PORTABLE_SKILL_META[name].references,
  extraFiles: PORTABLE_SKILL_META[name].extraFiles,
} as const));
export const bundledSkills = [
  { name: 'ml-research', path: join(skillsRoot, 'ml-research', 'SKILL.md'), references: ['define.md', 'onboard.md', 'experiment.md', 'review.md', 'resume.md', 'debugging.md'], extraFiles: [] as readonly string[] },
  { name: 'mlstack-workflows', path: join(skillsRoot, 'mlstack-workflows', 'SKILL.md'), references: [], extraFiles: [] as readonly string[] },
  ...portableSkills,
  ...listProfiles().map(({ name, directory }) => ({
    name,
    path: join(directory, profileFiles.skill),
    references: [] as readonly string[],
    extraFiles: [profileFiles.profile, profileFiles.agents] as readonly string[],
  } as const)),
] as const;

/** Narrow read exception for the installed, reviewed skill and its named Markdown playbooks. */
export function resolveBundledSkillRead(file: string, directory?: string): string | undefined {
  if (!isAbsolute(file) || file.split(/[\\/]/).includes('..')) return undefined;
  const path = resolve(file);
  const sources = directory ? [{
    directory,
    references: bundledSkills.find(skill => skill.name === basename(resolve(directory)))?.references ?? bundledSkills[0].references,
    extraFiles: bundledSkills.find(skill => skill.name === basename(resolve(directory)))?.extraFiles ?? [],
  }]
    : bundledSkills.map(skill => ({ directory: dirname(skill.path), references: skill.references, extraFiles: skill.extraFiles }));
  for (const source of sources) {
    const entry = relative(resolve(source.directory), path);
    const allowed = new Set<string>(['SKILL.md', ...source.extraFiles, ...source.references.map(name => `references/${name}`)]);
    if (!allowed.has(entry)) continue;
    try {
      const root = realpathSync(source.directory);
      if (root !== resolve(source.directory)) return undefined;
      const actual = realpathSync(path);
      // Exact canonical identity rejects escaping symlinks, including symlinked ancestors.
      if (actual !== resolve(root, entry) || !statSync(actual).isFile()) return undefined;
      return actual;
    } catch { return undefined; }
  }
  return undefined;
}

export const workflowRoutes = [
  { name: 'define', skill: 'ml-research', portableSkill: 'ml-design', reference: 'define.md', mode: 'discuss', description: 'Define study goal, invariant metric, budget, mutable/immutable paths and keep/discard rules.' },
  { name: 'onboard', skill: 'ml-research', portableSkill: 'ml-onboard', reference: 'onboard.md', mode: 'discuss', description: 'Map repo entrypoint, connect metrics capture and run ordered baseline sanity checks.' },
  { name: 'experiment', skill: 'ml-research', portableSkill: 'ml-design', reference: 'experiment.md', mode: 'plan', description: 'Propose or run a single controlled experiment; launch only in act mode after host approval.' },
  { name: 'review', skill: 'ml-research', portableSkill: 'ml-review', reference: 'review.md', mode: 'discuss', description: 'Audit leakage, comparison fairness, multi-seed statistical validity and evidence-linked reports.' },
  { name: 'resume', skill: 'ml-research', portableSkill: 'ml-research', reference: 'resume.md', mode: 'discuss', description: 'Recover current research state, active runs and the next unresolved decision.' },
] as const;

export type WorkflowName = typeof workflowRoutes[number]['name'];

export interface WorkflowRequest { route: WorkflowName | 'auto'; mode: WorkflowMode; request: string; explicitMode: boolean; help: boolean; modeOnly: boolean; }

/** Shell-style words for command metadata only. Nothing is executed by this parser. */
export function tokenize(line: string): string[] {
  return words(line).map(word => word.value);
}
function words(line: string) {
  const result: { value: string; start: number; end: number }[] = [];
  let value = ''; let quote = ''; let escaped = false; let start = -1;
  for (let i = 0; i < line.length; i++) {
    const char = line[i]!;
    if (start < 0 && !/\s/.test(char)) start = i;
    if (escaped) { value += char; escaped = false; }
    else if (char === '\\' && quote !== "'") escaped = true;
    else if (quote) { if (char === quote) quote = ''; else value += char; }
    else if (char === '"' || char === "'") quote = char;
    else if (/\s/.test(char)) { if (start >= 0) { result.push({ value, start, end: i }); value = ''; start = -1; } }
    else value += char;
  }
  if (quote || escaped) throw new Error('Unclosed quote or trailing escape');
  if (start >= 0) result.push({ value, start, end: line.length });
  return result;
}

/** Only leading mode switches are controls; text after the request or -- remains literal. */
export function parseWorkflow(input: string, currentMode: WorkflowMode = 'discuss'): WorkflowRequest {
  const text = input.replace(/^\s*\/ml(?:\s+|$)/, '').trim();
  // Controls are unquoted leading words. The remainder is natural language,
  // not shell syntax: apostrophes and unfinished prose quotes stay literal.
  const tokens = [...text.matchAll(/\S+/g)].map(match => ({ value: match[0], start: match.index }));
  let index = 0; let route: WorkflowName | 'auto' = 'auto'; let selected: WorkflowMode | undefined;
  const choose = (mode: WorkflowMode) => { if (selected && selected !== mode) throw new Error('Choose only one workflow mode'); selected = mode; };
  let pickedRoute = false;
  while (index < tokens.length) {
    const token = tokens[index]!.value;
    if (token === '--') { index++; break; }
    if (['--help', '-h'].includes(token) || token === 'help' && index === tokens.length - 1) return { route, mode: selected ?? currentMode, request: '', explicitMode: !!selected, help: true, modeOnly: false };
    if (['--discuss', '--plan', '--act'].includes(token)) { choose(token.slice(2) as WorkflowMode); index++; continue; }
    if (token === '--mode' || token.startsWith('--mode=')) {
      const mode = token === '--mode' ? tokens[++index]?.value : token.slice(7);
      if (!mode || !['discuss', 'plan', 'act'].includes(mode)) throw new Error('Mode must be discuss, plan, or act');
      choose(mode as WorkflowMode); index++; continue;
    }
    const found = !pickedRoute && workflowRoutes.find(entry => entry.name === token);
    if (found) { route = found.name; pickedRoute = true; index++; continue; }
    if (token.startsWith('--')) throw new Error(`Unknown workflow option ${token}; put -- before literal arguments`);
    break;
  }
  const request = index < tokens.length ? text.slice(tokens[index]!.start) : '';
  const mode = selected ?? workflowRoutes.find(entry => entry.name === route)?.mode ?? currentMode;
  return { route, mode, request, explicitMode: !!selected, help: !tokens.length, modeOnly: !!selected && route === 'auto' && !request };
}

export function workflowPrompt(request: Pick<WorkflowRequest, 'route' | 'mode' | 'request'>): string {
  const route = workflowRoutes.find(entry => entry.name === request.route);
  const source = route ? bundledSkills.find(skill => skill.name === route.skill)! : undefined;
  const portable = route && route.portableSkill !== route.skill
    ? bundledSkills.find(skill => skill.name === route.portableSkill)
    : undefined;
  const guidance = route && source
    ? `Selected workflow: ${route.name}. ${route.description}\nRead ${portable ? `${portable.path} (or router ${source.path})` : source.path} and the relevant reference ${join(skillsRoot, source.name, 'references', route.reference)}. Do not load unrelated playbooks.`
    : `Select the relevant workflow from ${workflowRoutes.map(entry => `${entry.name}: ${entry.description}`).join('\n')}. Use the relevant bundled entrypoint and reference only; ordinary questions may need none.`;
  return `[MLStack workflow · mode: ${request.mode}]\nDo only the requested work. Planning or discussion does not authorize implementation.\n${guidance}\n[User request]\n${request.request || 'Use the project context to begin this workflow. Ask only for missing information that changes the decision.'}`;
}

export const workflowHelp = `MLStack workflows — /ml [workflow] [--discuss|--plan|--act] [request]\n\n${workflowRoutes.map(route => `  /ml ${route.name.padEnd(11)} ${route.description} (default: ${route.mode})`).join('\n')}\n\n  /ml <request>         Let the model select the relevant workflow\n  /ml --discuss         Read-only chat: no commands or project/research changes\n  /ml --plan            Named plans, freeform research Markdown and proposals; no execution\n  /ml --act             Coding and approved execution\n\nModes stay active for subsequent plain text. A named route uses its listed default unless overridden.\nUse leading switches; -- ends command options. /ml and /ml --help make no model request.\nPlanning documents: ${planningDocuments.join(', ')}; also canonical research/**/*.md, organized freely.\nOperational /runs, /inspect, /compare, /cancel, /memory and /research commands remain available.\n`;
