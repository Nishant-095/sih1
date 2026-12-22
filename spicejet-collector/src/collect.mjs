import { collectRoute } from './session-collector.mjs';
import { planSearches } from './batch.mjs';
const args=process.argv.slice(2), searches=[];
for(let i=0;i<args.length;i++) if(args[i]==='--search') searches.push(args[++i]);
const minAt=args.indexOf('--min-interval-ms');
const controller=new AbortController();
const stop=()=>controller.abort();process.once('SIGTERM',stop);process.once('SIGINT',stop);
try {
  const queries=planSearches(searches);
  const mode=args.includes('--background')?'background':args.includes('--headed')?'headed':'headless';
  const report=await collectRoute(queries,{mode,signal:controller.signal,
    ...(minAt>=0?{minIntervalMs:Number(args[minAt+1])}:{} )});
  const last=report.results.at(-1);
  console.log(JSON.stringify({...report,...(queries.length===1?{run:last?.id,status:last?.status,cause:last?.cause,evidence:last?.runRoot}:{})}));
  process.exitCode=report.results.every(r=>['ok','empty'].includes(r.status))?0:1;
} catch(error) { console.error(error.message);process.exitCode=2; }
finally {process.off('SIGTERM',stop);process.off('SIGINT',stop);}
