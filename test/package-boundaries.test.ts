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
import * as daemonPkg from '@mlstack/daemon';
import * as workbenchServer from '../apps/workbench/server/index.js';
import * as workflows from '../workflows/index.js';
import * as profiles from '../workflows/profiles.js';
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
import { parseWorkflow, resolveBundledSkillRead, workflowPrompt, workflowRoutes } from '../src/workflows.js';
import { listProfiles, loadProfile } from '../src/profile.js';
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
  '@mlstack/daemon': {
    allowedWorkspaceDeps: ['@mlstack/contracts', '@mlstack/engine', '@mlstack/evaluate', '@mlstack/autonomy', '@mlstack/cli'],
    allowNodeBuiltins: true,
    allowExternalDeps: false,
    forbiddenExternalPrefixes: ['@earendil-works/', 'typebox', 'react', 'vite'],
  },
};

function collectSourceFiles(dir: string, extensions: readonly string[] = ['.ts']): string[] {
  if (!existsSync(dir)) return [];
  const results: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'dist' || entry.name === 'node_modules') continue;
      results.push(...collectSourceFiles(full, extensions));
    } else if (
      entry.isFile() &&
      extensions.some(ext => entry.name.endsWith(ext)) &&
      !entry.name.endsWith('.d.ts')
    ) {
      results.push(full);
    }
  }
  return results;
}

function collectTsFiles(dir: string): string[] {
  return collectSourceFiles(dir, ['.ts']);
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
  assert.equal(workbenchServer.ApprovalBindingStore, daemonPkg.ApprovalBindingStore);
  assert.equal(workbenchServer.AutoModeController, daemonPkg.AutoModeController);
  assert.equal(workbenchServer.History, daemonPkg.History);
  assert.equal(workbenchServer.MockAntigravityAcpAdapter, daemonPkg.MockAntigravityAcpAdapter);
  assert.equal(workbenchServer.sanitizeInteractiveTurnResult, daemonPkg.sanitizeInteractiveTurnResult);
  assert.equal(workbenchServer.createUiEventStream, daemonPkg.createUiEventStream);
  assert.equal(workbenchServer.streamAutoModeTurn, daemonPkg.streamAutoModeTurn);
  assert.equal(workbenchServer.createDaemonServer, daemonPkg.createDaemonServer);
  assert.equal(workbenchServer.acceptsPrivateNetworkConnection, daemonPkg.acceptsPrivateNetworkConnection);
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
  assert.equal(resolveBundledSkillRead, workflows.resolveBundledSkillRead);
  assert.equal(listProfiles, profiles.listProfiles);
  assert.equal(loadProfile, profiles.loadProfile);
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

test('repo has zero Pi/TypeBox dependencies or imports, and workflows/ and integrations/ obey isolation boundaries', () => {
  assert.equal(existsSync(join(REPO_ROOT, 'integrations', 'pi')), false, 'integrations/pi/ must remain retired');

  // Assert zero @earendil-works/ or typebox dependencies across root, packages/*, and apps/* manifests.
  const manifestPaths = [
    join(REPO_ROOT, 'package.json'),
    ...readdirSync(PACKAGES_DIR, { withFileTypes: true })
      .filter(e => e.isDirectory())
      .map(e => join(PACKAGES_DIR, e.name, 'package.json')),
    ...readdirSync(join(REPO_ROOT, 'apps'), { withFileTypes: true })
      .filter(e => e.isDirectory())
      .map(e => join(REPO_ROOT, 'apps', e.name, 'package.json')),
  ].filter(p => existsSync(p));

  for (const manifestPath of manifestPaths) {
    const relManifest = relative(REPO_ROOT, manifestPath);
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as {
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
      peerDependencies?: Record<string, string>;
      optionalDependencies?: Record<string, string>;
      overrides?: Record<string, unknown>;
    };
    for (const section of ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies'] as const) {
      for (const dep of Object.keys(manifest[section] ?? {})) {
        assert.ok(
          !dep.startsWith('@earendil-works/') && dep !== 'typebox' && !dep.startsWith('typebox/'),
          `${relManifest} ${section} declares forbidden Pi/TypeBox package "${dep}"`,
        );
      }
    }
    for (const key of Object.keys(manifest.overrides ?? {})) {
      assert.ok(
        !key.startsWith('@earendil-works/') && key !== 'typebox' && key !== 'undici' && key !== 'zod',
        `${relManifest} overrides retains retired entry "${key}"`,
      );
    }
  }

  // Assert zero @earendil-works/, typebox, or integrations/pi/ imports across all TS/TSX source and test files.
  const scanFiles = [
    ...['cli.ts', 'mlctl.ts', 'demo.ts'].map(f => join(REPO_ROOT, f)).filter(existsSync),
    ...collectSourceFiles(join(REPO_ROOT, 'src'), ['.ts', '.tsx']),
    ...collectSourceFiles(join(REPO_ROOT, 'workflows'), ['.ts', '.tsx']),
    ...collectSourceFiles(join(REPO_ROOT, 'integrations'), ['.ts', '.tsx']),
    ...collectSourceFiles(join(REPO_ROOT, 'test'), ['.ts', '.tsx']),
    ...collectSourceFiles(join(REPO_ROOT, 'apps', 'workbench', 'src'), ['.ts', '.tsx']),
    ...collectSourceFiles(join(REPO_ROOT, 'apps', 'workbench', 'server'), ['.ts', '.tsx']),
    ...collectSourceFiles(join(REPO_ROOT, 'apps', 'workbench', 'test'), ['.ts', '.tsx']),
    ...collectSourceFiles(join(REPO_ROOT, 'apps', 'desktop', 'src'), ['.ts', '.tsx']),
    ...collectSourceFiles(join(REPO_ROOT, 'apps', 'desktop', 'test'), ['.ts', '.tsx']),
    ...readdirSync(PACKAGES_DIR, { withFileTypes: true })
      .filter(e => e.isDirectory())
      .flatMap(e => collectSourceFiles(join(PACKAGES_DIR, e.name), ['.ts', '.tsx'])),
  ];
  for (const file of scanFiles) {
    const relFile = relative(REPO_ROOT, file);
    for (const spec of extractModuleSpecifiers(file)) {
      assert.ok(
        !spec.startsWith('@earendil-works/') && spec !== 'typebox' && !spec.startsWith('typebox/'),
        `${relFile} imports forbidden Pi/TypeBox package "${spec}"`,
      );
      assert.ok(
        !/(?:^|\/)integrations\/pi(?:\/|$)/.test(spec),
        `${relFile} imports retired integrations/pi/ module "${spec}"`,
      );
    }
  }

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
  for (const file of collectTsFiles(integrationsDir)) {
    const relFile = relative(REPO_ROOT, file);
    for (const spec of extractModuleSpecifiers(file)) {
      if (spec.startsWith('.')) {
        const target = resolve(dirname(file), spec);
        assert.ok(
          !relative(integrationsDir, target).startsWith('..'),
          `${relFile} must not use relative imports escaping integrations/: "${spec}"`,
        );
      }
    }
  }

  const workbenchServerDir = join(REPO_ROOT, 'apps', 'workbench', 'server');
  for (const file of collectTsFiles(workbenchServerDir)) {
    const relFile = relative(REPO_ROOT, file);
    for (const spec of extractModuleSpecifiers(file)) {
      assert.ok(
        !spec.startsWith('react') && !spec.startsWith('vite'),
        `${relFile} in apps/workbench/server/ imports forbidden package "${spec}"`,
      );
    }
  }

  // Electron and electron-builder must live ONLY in apps/desktop/package.json.
  for (const manifestPath of manifestPaths) {
    const relManifest = relative(REPO_ROOT, manifestPath);
    if (relManifest === 'apps/desktop/package.json') continue;
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as {
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
      peerDependencies?: Record<string, string>;
      optionalDependencies?: Record<string, string>;
    };
    for (const section of ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies'] as const) {
      for (const dep of Object.keys(manifest[section] ?? {})) {
        assert.ok(
          dep !== 'electron' && dep !== 'electron-builder' && !dep.startsWith('electron-'),
          `${relManifest} ${section} must not declare Electron dependency "${dep}" (apps/desktop/ only)`,
        );
      }
    }
  }
  const nonDesktopFiles = [
    ...collectSourceFiles(join(REPO_ROOT, 'src'), ['.ts', '.tsx']),
    ...collectSourceFiles(join(REPO_ROOT, 'workflows'), ['.ts', '.tsx']),
    ...collectSourceFiles(join(REPO_ROOT, 'integrations'), ['.ts', '.tsx']),
    ...collectSourceFiles(join(REPO_ROOT, 'apps', 'workbench', 'src'), ['.ts', '.tsx']),
    ...collectSourceFiles(join(REPO_ROOT, 'apps', 'workbench', 'server'), ['.ts', '.tsx']),
    ...readdirSync(PACKAGES_DIR, { withFileTypes: true })
      .filter(e => e.isDirectory())
      .flatMap(e => collectSourceFiles(join(PACKAGES_DIR, e.name, 'src'), ['.ts', '.tsx'])),
  ];
  for (const file of nonDesktopFiles) {
    const relFile = relative(REPO_ROOT, file);
    for (const spec of extractModuleSpecifiers(file)) {
      assert.ok(
        spec !== 'electron' && spec !== 'electron-builder',
        `${relFile} must not import Electron package "${spec}"`,
      );
    }
  }
});

test('src/, workflows/, integrations/, apps/desktop/src/, and all packages/*/src/ TypeScript module graphs have zero import cycles', () => {
  const dirsToCheck = [
    join(REPO_ROOT, 'src'),
    join(REPO_ROOT, 'workflows'),
    join(REPO_ROOT, 'integrations'),
    join(REPO_ROOT, 'apps', 'workbench', 'server'),
    join(REPO_ROOT, 'apps', 'desktop', 'src'),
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

test('daemon chat presets stay synchronized with bundled workflows and profiles', () => {
  assert.deepEqual(
    daemonPkg.CHAT_WORKFLOW_PRESETS.map(w => w.id),
    workflows.workflowRoutes.map(r => r.name),
  );
  assert.deepEqual(
    daemonPkg.CHAT_PROFILE_PRESETS.map(p => p.id),
    [...profiles.BUNDLED_PROFILE_NAMES],
  );
});
