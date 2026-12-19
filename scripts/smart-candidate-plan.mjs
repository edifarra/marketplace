import { git } from './smart-git.mjs';
import { previewCandidate } from './smart-central-release.mjs';

try {
  const args=process.argv.slice(2);
  if(args.length>1||args.some(a=>!a.startsWith('--base=')))throw new Error('Usage: npm run plan:smart:candidate -- [--base=DEVELOPMENT_SHA]');
  const root=process.cwd(), target=git(['rev-parse','HEAD']);
  const main=git(['rev-parse','refs/remotes/origin/main^{commit}']);
  const base=git(['rev-parse',`${args[0]?.slice(7)||main}^{commit}`]);
  console.log(JSON.stringify(previewCandidate(root,{base,main,target}),null,2));
  console.log('Development preview only. Remote state and production approval are not verified.');
} catch(error){console.error(`ERROR: ${error.message}`);process.exitCode=1;}
