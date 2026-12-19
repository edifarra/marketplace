import { spawnCommand } from "./smart-command-runner.mjs";
import process from "node:process";
import { buildWorkerFileSet, classifyChanges, findRelatedTests } from "./smart-change-classifier.mjs";
import { changedFiles, git, workingTreeDirty } from "./smart-git.mjs";
import { assertDeploymentMetadata, readJson } from './smart-deploy-support.mjs';
import { assertCandidate } from './smart-candidate.mjs';

const rootDir = process.cwd();
const args = new Set(process.argv.slice(2));
let baseArg = process.argv.find((arg) => arg.startsWith("--base="))?.slice(7);
try {
  if (args.has('--candidate')) {
    if (workingTreeDirty()) throw new Error('Clean committed candidate required.');
    const target=assertCandidate(rootDir,git(['rev-parse','HEAD']));
    const main=git(['rev-parse','refs/remotes/origin/main^{commit}']);
    baseArg=git(['rev-parse',`${baseArg || main}^{commit}`]);
    git(['merge-base','--is-ancestor',baseArg,main]);
    git(['merge-base','--is-ancestor',main,target]);
    if (baseArg===target) throw new Error('Candidate must contain changes beyond its development base.');
    console.log('Candidate metadata verified. Development diff only; not a production deployment plan.');
  } else {
    if (workingTreeDirty()) {
      console.log('Working tree validation only: deployment metadata must be checked after committing with npm run commit:smart.');
    } else {
      const base = baseArg || process.env.SMART_DEPLOY_BASE || readJson('.smart-deploy-state.json')?.commit;
      if (!base) throw new Error('Deployment baseline required for committed metadata validation.');
      assertDeploymentMetadata(rootDir, git(['rev-parse', 'HEAD']), git(['rev-parse', `${base}^{commit}`]));
      console.log('Committed deployment metadata verified.');
    }
  }
} catch (error) {
  console.error(`ERROR: ${error.message}`);
  process.exit(1);
}
const files = changedFiles({ base: baseArg, includeWorkingTree: true });
const workerFiles = buildWorkerFileSet(rootDir);
const classification = classifyChanges(files, { workerFiles });
const relatedTests = findRelatedTests(rootDir, files);

console.log(`Changed files: ${files.length}`);
if (args.has("--verbose")) files.forEach((file) => console.log(`  ${file}`));

const commands = [];
if (relatedTests.length) commands.push([process.execPath, ["scripts/smart-test-runner.mjs", ...relatedTests], `Targeted tests (${relatedTests.length})`]);
if (classification.typecheck) commands.push(["npm", ["run", "typecheck"], "Typecheck"]);
if (classification.build) commands.push(["npm", ["run", "build"], "Build (configuration or dependencies changed)"]);

if (!commands.length) {
  console.log("No code validation required for the detected changes.");
  process.exit(0);
}

for (const [command, commandArgs, label] of commands) {
  console.log(`\n> ${label}`);
  const result = spawnCommand(command, commandArgs, { cwd: rootDir, stdio: "inherit" });
  if (result.status !== 0) process.exit(result.status ?? 1);
}

console.log("\nSmart check passed.");
