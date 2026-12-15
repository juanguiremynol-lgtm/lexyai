import {strict as assert} from 'node:assert';
import {refuseScheduledScrape, SCRAPING_SKIP, isScrapingSkip} from './scheduledScraping.ts';
import {remediationVerdict} from './ateniaRemediationSecurity.ts';
import {retryOutcome} from './retryOutcome.ts';

const skip={ok:false,status:'SKIPPED',code:SCRAPING_SKIP,result_code:SCRAPING_SKIP,
  source_query_attempted:false,source_complete:false,inserted_count:0,provider_attempts:[],errors:[]};
Deno.test('disabled automatic scraping stops before admission and cannot fall back to a provider',async()=>{
  assert(refuseScheduledScrape(true,false,false,false));
  for(const args of [[true,true,false,false],[false,false,false,false],[true,false,true,false],
      [true,false,false,true]] as const) assert(!refuseScheduledScrape(args[0],args[1],args[2],args[3]));
  const src=await Deno.readTextFile(new URL('../sync-by-work-item/index.ts',import.meta.url));
  const gate=src.indexOf('if (refuseScheduledScrape(');
  assert(gate>src.indexOf('const isContinuation ='));
  for(const token of ['const dailyAdmission =','let delta:ActChanges', 'const orchExec ='])
    assert(gate>0 && gate<src.indexOf(token));
  const queue=await Deno.readTextFile(new URL('../process-retry-queue/index.ts',import.meta.url));
  const pause=queue.indexOf('item?.scraping_enabled === false && initial !== "pp_poll"');
  assert(queue.includes('monitoring_enabled,scraping_enabled,lifecycle_state'));
  assert(pause>0 && pause<queue.indexOf('await dispatchRetry('));
  const branch=queue.slice(pause,queue.indexOf('} else if (task.attempt',pause));
  assert.match(branch,/outcome = "DEFERRED"; code = "MONITORING_PAUSED"; delaySeconds = 86400/);
  assert.match(branch,/reason:"SCRAPING_DISABLED", source_query_attempted:false/);
});
Deno.test('excluded work never certifies empty or success in either consumer',()=>{
  assert.equal(remediationVerdict(skip,'RETRY_ACTS').outcome,'SKIPPED');
  assert.equal(retryOutcome(200,skip).outcome,'INELIGIBLE');
  assert.equal(retryOutcome(500,skip).outcome,'RETRY');
  for(const data of [{pending_upstream:true},{source_query_attempted:null},{commit_uncertain:true},
    {inserted_count:1},{provider_attempts:[{}]},{errors:['x']},{source_complete:true},
    {persistence_unknown:['id']},{code:'OTHER'},{partial:true}]){
    assert(!isScrapingSkip({...skip,...data}));
    assert.equal(remediationVerdict({...skip,...data},'RETRY_ACTS').outcome,'RETRY');
    assert.equal(retryOutcome(200,{...skip,...data}).outcome,'RETRY');
  }
});
