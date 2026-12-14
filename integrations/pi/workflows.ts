import { workflowRoutes } from '../../workflows/index.js';

/** Interactive Pi/REPL tab completions for `/ml` routes and host mode flags. */
export function workflowCompletions(line: string): [string[], string] {
  const choices = ['/ml', ...workflowRoutes.map(route => `/ml ${route.name}`), '/ml --discuss', '/ml --plan', '/ml --act', '/ml --help'];
  if (/^\/ml\s+--(?:discuss|plan|act)\s/.test(line)) {
    const prefix = line.match(/^\/ml\s+--(?:discuss|plan|act)\s+/)![0];
    choices.push(...workflowRoutes.map(route => `${prefix}${route.name}`));
  }
  const route = workflowRoutes.find(route => line.startsWith(`/ml ${route.name} `));
  if (route) choices.push(...['discuss', 'plan', 'act'].map(mode => `/ml ${route.name} --${mode}`));
  return [choices.filter(choice => choice.startsWith(line)), line];
}
