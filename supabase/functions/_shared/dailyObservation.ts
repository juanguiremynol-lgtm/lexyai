/** A provisional result carried by the original receipt. Never confirms
 * subscription, resolves competing attempts or authorizes a notification. */
type Input = {
  source:string; providers:string[]; operation:string; started?:string|null;
  finished:string; status:string; error?:string|null; metadata:Record<string,unknown>;
};
const epoch = (s:unknown) => {
  if(typeof s!=="string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(s))return NaN;
  const stamp=Date.parse(s),plain=Date.parse(s.slice(0,10)+"T00:00:00Z");
  return Number.isFinite(plain)&&new Date(plain).toISOString().slice(0,10)===s.slice(0,10)?stamp:NaN;
};
const bogota=(ms:number)=>new Date(ms-18000000).toISOString().slice(0,10);
export function dailyObservation(r:Input) {
  const acts=r.source==="cpnu"||r.source==="samai";
  const pubs=r.source==="publicaciones"||r.source==="samai_estados";
  if(!(acts||pubs)||r.operation!==(acts?"acts":"publicaciones")||r.status==="skipped")return null;
  const start=epoch(r.started),end=epoch(r.finished);
  if(!(start<=end)||bogota(start)!==bogota(end))return null;
  const day=bogota(end),m=r.metadata,observed=epoch(m.source_observed_at);
  const plan=m.pp_window as Record<string,unknown>|undefined;
  const verified=(r.status==="success"||r.status==="empty")&&r.error==null&&
    r.providers.length===1&&r.providers[0]===r.source&&
    (m.source_only==null||m.source_only===r.source)&&
    (m.aggregate_scope_complete!==false||m.source_only===r.source)&&
    m.source_complete===true&&m.persistencia_completa===true&&m.commit_uncertain===false&&
    m.persistence_uncertain===false&&observed<=end&&bogota(observed)===day&&
    (r.source!=="publicaciones"||(plan?.daily_plan_complete===true&&(plan.to==null||plan.to===day)));
  return {day,source:r.source,outcome:verified?(r.status==="empty"?"OBSERVED_EMPTY":"OBSERVED"):"INCOMPLETE"};
}
