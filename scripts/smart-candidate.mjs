import { git } from './smart-git.mjs';
import { PLAN_FILE } from './smart-deploy-metadata.mjs';

export const CANDIDATE_TRAILER = 'Smart-Deploy-Candidate: v2';

export function assertCandidate(root, target) {
  if (!/^[a-f0-9]{40}$/.test(target)) throw new Error('Expected a full candidate SHA.');
  const message = git(['show','-s','--format=%B',target], {cwd:root});
  const trailers = message.split(/\r?\n/).filter(line => /^Smart-Deploy-/i.test(line));
  if (trailers.length !== 1 || trailers[0] !== CANDIDATE_TRAILER)
    throw new Error('Expected a development candidate, not a deployment authorization.');
  return target;
}

// Candidate commits on GMUD branches are not release commits. No local baseline,
// remote credentials, deployment plan or production state is read or written.
export function createCandidateCommit(root, message) {
  const run = args => git(args, {cwd:root});
  if (typeof message !== 'string' || !message.trim() || /Smart-Deploy-/i.test(message))
    throw new Error('Provide a nonempty message without Smart Deploy trailers.');
  const branch = run(['branch','--show-current']);
  if (!/^gmud\/.+/.test(branch)) throw new Error('Candidate commit requires a named gmud/ branch; never main.');
  if (run(['diff','--name-only']) || run(['ls-files','--others','--exclude-standard']))
    throw new Error('Stage only the intended changes; unstaged/untracked files must be resolved.');
  const staged = run(['diff','--cached','--name-only']).split('\n').filter(Boolean);
  if (!staged.length || run(['diff','--cached','--name-only','--no-renames','--',PLAN_FILE]))
    throw new Error('Candidate requires staged source changes and must not edit the release envelope.');
  const parent = run(['rev-parse','HEAD']);
  const tree = run(['write-tree']);
  if (run(['rev-parse','HEAD']) !== parent || run(['write-tree']) !== tree)
    throw new Error('HEAD/index changed during candidate preparation.');
  run(['commit','-m',`${message.trim()}\n\n${CANDIDATE_TRAILER}`]);
  const target = run(['rev-parse','HEAD']);
  assertCandidate(root,target);
  if (run(['rev-parse','HEAD^']) !== parent || run(['rev-parse','HEAD^{tree}']) !== tree)
    throw new Error('Candidate commit does not match the staged tree.');
  return target;
}
