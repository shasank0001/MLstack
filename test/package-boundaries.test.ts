import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import ts from 'typescript';
import * as contracts from '@mlstack/contracts';
import * as engine from '@mlstack/engine';
import * as evaluate from '@mlstack/evaluate';
import * as autonomy from '@mlstack/autonomy';
import * as cliPkg from '@mlstack/cli';
import * as workflows from '../workflows/index.js';
import * as profiles from '../workflows/profiles.js';
import * as piIntegration from '../integrations/pi/index.js';
import * as mlflowIntegration from '../integrations/mlflow/index.js';
import * as trackioIntegration from '../integrations/trackio/index.js';
import * as datasetInspectIntegration from '../integrations/dataset-inspect/index.js';
import * as memoryIntegration from '../integrations/memory/index.js';
import * as helperPythonIntegration from '../integrations/helper-python.js';
import { approve, createStudy, inferSplitRole, parseMetricsJsonl, validateMetrics } from '../src/core.js';
import { buildRunTree, buildRunTreeFromResults, compareExperimentGroups, compareRunPair, compareRunsStatistical, runMutableDiffVsParent } from '../src/compare.js';
import { computeRunDiagnostics, linearSlope, parseAndRankErrorSlices } from '../src/diagnostics.js';
import { executionDigest, validateProtocol, validateSpec } from '../src/provenance.js';
import { buildReportData, renderStudyReportHtml, renderStudyReportHtmlFromData, writeStudyReportHtml } from '../src/report.js';
import { buildStudyStatePacket, defaultSearchStrategy, formatUnlockReviewPrompt, nullSearchStrategy, renderFreshTurnPrompt, runAutonomousStudyLoop, runAutonomousStudyWithAdapter } from '../src/study-driver.js';
import { runMlctl } from '../mlctl.js';
import { Store } from '../src/store.js';
import { evaluatePromotionEligibility, evaluatePromotionGate, findPromotableCandidateGroups } from '../src/study.js';
import { launch } from '../src/supervisor.js';
import { captureRunArtifacts } from '../src/artifacts.js';
import { evaluateTier1Watchdogs } from '../src/watchdogs.js';
import { artifactLimits } from '../src/types.js';
import { parseWorkflow, workflowCompletions, workflowPrompt, workflowRoutes } from '../src/workflows.js';
import { listProfiles, loadProfile } from '../src/profile.js';
import { formatWakeupNotification } from '../src/wakeups.js';
import { agentTools, resolveBundledSkillRead } from '../src/agent.js';
import { createWorkbenchExtension } from '../src/terminal-ui.js';
import { importMlflow, syncMlflow } from '../src/mlflow.js';
import { MlflowTelemetrySink, TrackioTelemetrySink } from '../src/telemetry-sink.js';
import { inspectDataset } from '../src/dataset-inspect.js';
import { ContextMemory, getContextMemory } from '../src/memory.js';
import { exportLegacyResearch, researchIndex } from '../src/research.js';
import { helperPython } from '../src/helper-python.js';

const REPO_ROOT = resolve('.');
const PACKAGES_DIR = join(REPO_ROOT, 'packages');

interface PackagePolicy {
  allowedWorkspaceDeps: string[];
  allowNodeBuiltins: boolean;
  allowExternalDeps: boolean;
  forbiddenExternalPrefixes: string[];
}

const PACKAGE_POLICIES: Record<string, PackagePolicy> = {
  '@mlstack/contracts': {
    allowedWorkspaceDeps: [],
    allowNodeBuiltins: false,
    allowExternalDeps: false,
    forbiddenExternalPrefixes: ['@earendil-works/', 'typebox'],
  },
  '@mlstack/engine': {
    allowedWorkspaceDeps: ['@mlstack/contracts'],
    allowNodeBuiltins: true,
    allowExternalDeps: false,
    forbiddenExternalPrefixes: ['@earendil-works/', 'typebox'],
  },
  '@mlstack/evaluate': {
    allowedWorkspaceDeps: ['@mlstack/contracts'],
    allowNodeBuiltins: true,
    allowExternalDeps: false,
    forbiddenExternalPrefixes: ['@earendil-works/', 'typebox'],
  },
  '@mlstack/autonomy': {
    allowedWorkspaceDeps: ['@mlstack/contracts', '@mlstack/engine', '@mlstack/evaluate'],
    allowNodeBuiltins: true,
    allowExternalDeps: false,
    forbiddenExternalPrefixes: ['@earendil-works/', 'typebox'],
  },
  '@mlstack/cli': {
    allowedWorkspaceDeps: ['@mlstack/contracts', '@mlstack/engine', '@mlstack/evaluate', '@mlstack/autonomy'],
    allowNodeBuiltins: true,
    allowExternalDeps: false,
    forbiddenExternalPrefixes: ['@earendil-works/', 'typebox'],
  },
};

function collectTsFiles(dir: string): string[] {
  if (!existsSync(dir)) return [];
  const results: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'dist' || entry.name === 'node_modules') continue;
      results.push(...collectTsFiles(full));
    } else if (entry.isFile() && entry.name.endsWith('.ts') && !entry.name.endsWith('.d.ts')) {
      results.push(full);
    }
  }
  return results;
}

function extractModuleSpecifiers(filePath: string): string[] {
  const source = ts.createSourceFile(filePath, readFileSync(filePath, 'utf8'), ts.ScriptTarget.Latest, true);
  const specifiers: string[] = [];
  function visit(node: ts.Node) {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      specifiers.push(node.moduleSpecifier.text);
    } else if (ts.isExportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
      specifiers.push(node.moduleSpecifier.text);
    } else if (
      ts.isCallExpression(node) &&
      node.expression.kind === ts.SyntaxKind.ImportKeyword &&
      node.arguments.length === 1 &&
      ts.isStringLiteral(node.arguments[0]!)
    ) {
      specifiers.push(node.arguments[0]!.text);
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
  return specifiers;
}

function packageNameFromSpecifier(specifier: string): string {
  if (specifier.startsWith('@')) {
    const [scope, name] = specifier.split('/');
    return name ? `${scope}/${name}` : specifier;
  }
  return specifier.split('/')[0]!;
}

test('workspace packages obey dependency boundaries and have zero forbidden imports', () => {
  const pkgDirs = readdirSync(PACKAGES_DIR, { withFileTypes: true })
    .filter(e => e.isDirectory())
    .map(e => join(PACKAGES_DIR, e.name));

  const workspaceGraph = new Map<string, Set<string>>();

  for (const pkgDir of pkgDirs) {
    const manifestPath = join(pkgDir, 'package.json');
    assert.ok(existsSync(manifestPath), `Missing package.json in ${pkgDir}`);
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as {
      name: string;
      dependencies?: Record<string, string>;
    };
    const policy = PACKAGE_POLICIES[manifest.name];
    assert.ok(policy, `No boundary policy registered for workspace package ${manifest.name}`);

    const edges = new Set<string>();
    workspaceGraph.set(manifest.name, edges);

    // Check package.json dependencies
    for (const dep of Object.keys(manifest.dependencies ?? {})) {
      if (dep.startsWith('@mlstack/')) {
        assert.ok(
          policy.allowedWorkspaceDeps.includes(dep),
          `${manifest.name}/package.json declares forbidden workspace dependency ${dep}`,
        );
        edges.add(dep);
      } else {
        assert.ok(policy.allowExternalDeps, `${manifest.name}/package.json declares forbidden runtime dependency ${dep}`);
        for (const forbidden of policy.forbiddenExternalPrefixes) {
          assert.ok(!dep.startsWith(forbidden), `${manifest.name}/package.json declares forbidden dependency ${dep}`);
        }
      }
    }

    // Check every TypeScript source file under packages/<name>/src/
    const srcDir = join(pkgDir, 'src');
    for (const file of collectTsFiles(srcDir)) {
      const relFile = relative(REPO_ROOT, file);
      for (const spec of extractModuleSpecifiers(file)) {
        if (spec.startsWith('.')) {
          const target = resolve(dirname(file), spec);
          const relToSrc = relative(srcDir, target);
          assert.ok(
            !relToSrc.startsWith('..'),
            `${relFile} has relative import "${spec}" escaping ${relative(REPO_ROOT, srcDir)}`,
          );
          continue;
        }
        if (spec.startsWith('node:')) {
          assert.ok(policy.allowNodeBuiltins, `${relFile} imports Node built-in "${spec}" which is forbidden in ${manifest.name}`);
          continue;
        }
        const pkg = packageNameFromSpecifier(spec);
        if (pkg.startsWith('@mlstack/')) {
          assert.ok(
            policy.allowedWorkspaceDeps.includes(pkg),
            `${relFile} imports forbidden workspace package "${spec}" (allowed: ${policy.allowedWorkspaceDeps.join(', ') || 'none'})`,
          );
          assert.ok(
            pkg === manifest.name || Object.prototype.hasOwnProperty.call(manifest.dependencies ?? {}, pkg),
            `${relFile} imports workspace package "${pkg}" which is not declared in ${manifest.name}/package.json dependencies`,
          );
          edges.add(pkg);
          continue;
        }
        for (const forbidden of policy.forbiddenExternalPrefixes) {
          assert.ok(!spec.startsWith(forbidden), `${relFile} imports forbidden external package "${spec}"`);
        }
        assert.ok(policy.allowExternalDeps, `${relFile} imports forbidden external package "${spec}" in ${manifest.name}`);
      }
    }
  }

  // Ensure workspace graph is acyclic
  function hasCycle(start: string, node: string, seen = new Set<string>()): boolean {
    for (const next of workspaceGraph.get(node) ?? []) {
      if (next === start) return true;
      if (!seen.has(next)) {
        seen.add(next);
        if (hasCycle(start, next, seen)) return true;
      }
    }
    return false;
  }
  for (const pkg of workspaceGraph.keys()) {
    assert.equal(hasCycle(pkg, pkg), false, `Circular workspace dependency detected involving ${pkg}`);
  }
});

test('compatibility re-exports match @mlstack/contracts and preserve executionDigest byte for byte', () => {
  assert.equal(validateMetrics, contracts.validateMetrics);
  assert.equal(parseMetricsJsonl, contracts.parseMetricsJsonl);
  assert.equal(inferSplitRole, contracts.inferSplitRole);
  assert.equal(validateSpec, contracts.validateSpec);
  assert.equal(validateProtocol, contracts.validateProtocol);
  assert.equal(artifactLimits, contracts.artifactLimits);
  assert.equal(Store, engine.Store);
  assert.equal(createStudy, engine.createStudy);
  assert.equal(approve, engine.approve);
  assert.equal(launch, engine.launch);
  assert.equal(evaluatePromotionGate, engine.evaluatePromotionGate);
  assert.equal(captureRunArtifacts, engine.captureRunArtifacts);
  assert.equal(evaluateTier1Watchdogs, engine.evaluateTier1Watchdogs);
  assert.equal(compareExperimentGroups, evaluate.compareExperimentGroups);
  assert.equal(compareRunPair, evaluate.compareRunPair);
  assert.equal(buildRunTreeFromResults, evaluate.buildRunTreeFromResults);
  assert.equal(computeRunDiagnostics, evaluate.computeRunDiagnostics);
  assert.equal(linearSlope, evaluate.linearSlope);
  assert.equal(parseAndRankErrorSlices, evaluate.parseAndRankErrorSlices);
  assert.equal(evaluatePromotionEligibility, evaluate.evaluatePromotionEligibility);
  assert.equal(findPromotableCandidateGroups, evaluate.findPromotableCandidateGroups);
  assert.equal(buildReportData, evaluate.buildReportData);
  assert.equal(renderStudyReportHtmlFromData, cliPkg.renderStudyReportHtmlFromData);
  assert.equal(renderStudyReportHtml, cliPkg.renderStudyReportHtml);
  assert.equal(writeStudyReportHtml, cliPkg.writeStudyReportHtml);
  assert.equal(runMlctl, cliPkg.runMlctl);
  assert.equal(buildRunTree, autonomy.buildRunTree);
  assert.equal(compareRunsStatistical, autonomy.compareRunsStatistical);
  assert.equal(runMutableDiffVsParent, autonomy.runMutableDiffVsParent);
  assert.equal(buildStudyStatePacket, autonomy.buildStudyStatePacket);
  assert.equal(renderFreshTurnPrompt, autonomy.renderFreshTurnPrompt);
  assert.equal(formatUnlockReviewPrompt, autonomy.formatUnlockReviewPrompt);
  assert.equal(runAutonomousStudyLoop, autonomy.runAutonomousStudyLoop);
  assert.equal(runAutonomousStudyWithAdapter, autonomy.runAutonomousStudyWithAdapter);
  assert.equal(defaultSearchStrategy, autonomy.defaultSearchStrategy);
  assert.equal(nullSearchStrategy, autonomy.nullSearchStrategy);
  assert.equal(parseWorkflow, workflows.parseWorkflow);
  assert.equal(workflowPrompt, workflows.workflowPrompt);
  assert.equal(workflowRoutes, workflows.workflowRoutes);
  assert.equal(workflowCompletions, piIntegration.workflowCompletions);
  assert.equal(listProfiles, profiles.listProfiles);
  assert.equal(loadProfile, profiles.loadProfile);
  assert.equal(formatWakeupNotification, piIntegration.formatWakeupNotification);
  assert.equal(agentTools, piIntegration.agentTools);
  assert.equal(resolveBundledSkillRead, piIntegration.resolveBundledSkillRead);
  assert.equal(createWorkbenchExtension, piIntegration.createWorkbenchExtension);
  assert.equal(syncMlflow, mlflowIntegration.syncMlflow);
  assert.equal(importMlflow, mlflowIntegration.importMlflow);
  assert.equal(MlflowTelemetrySink, mlflowIntegration.MlflowTelemetrySink);
  assert.equal(TrackioTelemetrySink, trackioIntegration.TrackioTelemetrySink);
  assert.equal(inspectDataset, datasetInspectIntegration.inspectDataset);
  assert.equal(ContextMemory, memoryIntegration.ContextMemory);
  assert.equal(getContextMemory, memoryIntegration.getContextMemory);
  assert.equal(researchIndex, memoryIntegration.researchIndex);
  assert.equal(exportLegacyResearch, memoryIntegration.exportLegacyResearch);
  assert.equal(helperPython, helperPythonIntegration.helperPython);

  // Golden approval digest stability check (must remain byte-identical across refactors)
  const spec = validateSpec({
    name: 'baseline',
    command: ['python3', 'train.py', '--lr', '0.01'],
    metric: 'val_loss',
    direction: 'minimize',
    protocol: { dataset: 'bench-v1', split: 'val', evaluation: 'mse' },
    timeout_seconds: 300,
    metrics_file: 'results/metrics.json',
    artifacts: ['outputs/model.pt'],
    source_files: ['train.py'],
    seed: 7,
  });
  const prov: contracts.Provenance = {
    source_digest: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
    files: ['train.py'],
    git_commit: '103acb2a154ad4a9c6871dbd9e62578b1d30e50e',
    git_dirty: false,
    platform: 'linux',
    captured_at: '2026-12-12T00:00:00.000Z',
  };
  const expectedJson =
    '{"name":"baseline","command":["python3","train.py","--lr","0.01"],"metric":"val_loss","direction":"minimize","protocol":{"dataset":"bench-v1","split":"val","evaluation":"mse"},"timeout_seconds":300,"metrics_file":"results/metrics.json","artifacts":["outputs/model.pt"],"source_files":["train.py"],"seed":7}';
  assert.equal(JSON.stringify(spec), expectedJson);
  const expectedDigest = createHash('sha256').update(expectedJson).update(prov.source_digest).digest('hex');
  assert.equal(expectedDigest, 'd2bf997b7b97d4ca530895f6a07b5574306af53dad9ba200228e13aad5629e98');
  assert.equal(executionDigest(spec, prov), expectedDigest);

  // Packaged @mlstack/engine python helper stays byte-identical to root python/mlstack_log.py
  assert.equal(
    readFileSync(join(REPO_ROOT, 'packages/engine/python/mlstack_log.py'), 'utf8'),
    readFileSync(join(REPO_ROOT, 'python/mlstack_log.py'), 'utf8'),
  );
});

test('workflows/ and integrations/ obey isolation boundaries (Pi/TypeBox isolated to integrations/pi/)', () => {
  const workflowsDir = join(REPO_ROOT, 'workflows');
  for (const file of collectTsFiles(workflowsDir)) {
    const relFile = relative(REPO_ROOT, file);
    for (const spec of extractModuleSpecifiers(file)) {
      if (spec.startsWith('node:')) continue;
      if (spec.startsWith('.')) {
        const target = resolve(dirname(file), spec);
        assert.ok(
          !relative(workflowsDir, target).startsWith('..'),
          `${relFile} must not import outside workflows/: "${spec}"`,
        );
        continue;
      }
      assert.fail(`${relFile} in standalone workflows/ imports external or workspace module "${spec}"`);
    }
  }

  const integrationsDir = join(REPO_ROOT, 'integrations');
  const piDir = join(integrationsDir, 'pi');
  for (const file of collectTsFiles(integrationsDir)) {
    const relFile = relative(REPO_ROOT, file);
    const inPi = !relative(piDir, file).startsWith('..');
    for (const spec of extractModuleSpecifiers(file)) {
      if (!inPi) {
        assert.ok(
          !spec.startsWith('@earendil-works/') && !spec.startsWith('typebox'),
          `${relFile} outside integrations/pi/ imports forbidden Pi/TypeBox package "${spec}"`,
        );
        if (spec.startsWith('.')) {
          const target = resolve(dirname(file), spec);
          assert.ok(
            !relative(integrationsDir, target).startsWith('..'),
            `${relFile} must not use relative imports escaping integrations/: "${spec}"`,
          );
          assert.ok(
            relative(piDir, target).startsWith('..'),
            `${relFile} outside integrations/pi/ must not import from integrations/pi/: "${spec}"`,
          );
        }
      }
    }
  }

  const workbenchServerDir = join(REPO_ROOT, 'apps', 'workbench', 'server');
  for (const file of collectTsFiles(workbenchServerDir)) {
    const relFile = relative(REPO_ROOT, file);
    for (const spec of extractModuleSpecifiers(file)) {
      assert.ok(
        !spec.startsWith('@earendil-works/') && !spec.startsWith('typebox') && !spec.startsWith('react') && !spec.startsWith('vite'),
        `${relFile} in apps/workbench/server/ imports forbidden package "${spec}"`,
      );
      if (spec.startsWith('.')) {
        const target = resolve(dirname(file), spec);
        assert.ok(
          relative(piDir, target).startsWith('..'),
          `${relFile} in apps/workbench/server/ must not import from integrations/pi/: "${spec}"`,
        );
      }
    }
  }
});

test('src/, workflows/, integrations/, and all packages/*/src/ TypeScript module graphs have zero import cycles', () => {
  const dirsToCheck = [
    join(REPO_ROOT, 'src'),
    join(REPO_ROOT, 'workflows'),
    join(REPO_ROOT, 'integrations'),
    join(REPO_ROOT, 'apps', 'workbench', 'server'),
    ...readdirSync(PACKAGES_DIR, { withFileTypes: true })
      .filter(e => e.isDirectory())
      .map(e => join(PACKAGES_DIR, e.name, 'src'))
      .filter(d => existsSync(d)),
  ];
  for (const dir of dirsToCheck) {
    const files = collectTsFiles(dir);
    const graph = new Map<string, Set<string>>();
    for (const file of files) {
      const edges = new Set<string>();
      for (const spec of extractModuleSpecifiers(file)) {
        if (!spec.startsWith('.')) continue;
        const target = resolve(dirname(file), spec.replace(/\.js$/, '.ts'));
        if (files.includes(target)) edges.add(target);
      }
      graph.set(file, edges);
    }
    function hasCycle(start: string, node: string, seen = new Set<string>()): boolean {
      for (const next of graph.get(node) ?? []) {
        if (next === start) return true;
        if (!seen.has(next)) {
          seen.add(next);
          if (hasCycle(start, next, seen)) return true;
        }
      }
      return false;
    }
    for (const file of files) {
      assert.equal(hasCycle(file, file), false, `Circular import detected in ${relative(REPO_ROOT, dir)} involving ${relative(REPO_ROOT, file)}`);
    }
  }
});
