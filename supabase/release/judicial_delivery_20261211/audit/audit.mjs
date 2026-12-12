import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const key = r => r.k + r.p;
const hex = (s, size) => typeof s === 'string' && s.length === size && /^[a-f0-9]+$/.test(s);
const query = file => readFileSync(new URL(file, import.meta.url), 'utf8').trim().replace(/;$/, '');
const jsonQuery = sql => 'SELECT json_agg(x) FROM (' + sql + ') AS x;';

export function appSQL(org) {
  if (typeof org !== 'string' || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(org))
    throw Error('INVALID_ORG');
  return jsonQuery(query('app.sql').replace('__ORG__', org));
}

function validate(rows, app) {
  if (!Array.isArray(rows) || !rows.length) throw Error('EMPTY_SCOPE');
  const seen = new Set();
  const fields = ['raw_n','ids','unknown','repeated','missing_date','conflicts',
    ...(app ? ['shared'] : ['matches','withheld'])];
  for (const r of rows) {
    if (!hex(r?.k,24) || !['s','c','p','e'].includes(r.p)) throw Error('BAD_PAIR');
    if (app) {
      if (r.scope_total !== rows.length) throw Error('INCOMPLETE_APP_EXPORT');
      if (!hex(r.wi,16) || typeof r.tutela !== 'boolean') throw Error('BAD_WORK_ITEM');
    } else if (r.p==='c' && r.matches > 0 && typeof r.restricted !== 'boolean') {
      throw Error('MISSING_CPNU_STATUS');
    }
    const token = app ? r.wi+r.p : key(r);
    if (seen.has(token)) throw Error('DUPLICATE_CHANNEL');
    seen.add(token);
    if (fields.some(f=>!Number.isSafeInteger(r[f]) || r[f]<0) ||
        r.ids+r.unknown+r.repeated!==r.raw_n || r.conflicts>r.repeated ||
        r.missing_date>r.raw_n || (app && r.shared>r.unknown)) throw Error('BAD_COUNTS');
    for (const f of ['ih','dh'])
      if (r.ids ? !hex(r[f],64) : r[f] !== null) throw Error('BAD_DIGEST');
  }
}

export function cloudSQL(app) {
  validate(app,true);
  const pairs = [...new Set(app.map(key))].map(k=>"'"+k+"'").join(',');
  return jsonQuery(query('cloud.sql').replace("/*APP_PAIRS*/''", pairs));
}

// Stored identities and dates only. Never use this result as a daily coverage
// certificate or a signal to remove, replace or archive rows.
function classify(a,c) {
  if (c.matches === 0) return 'NO_CLOUD_INVENTORY';
  if (c.matches > 1) return 'MULTIPLE_CLOUD_CASES';
  if (c.restricted) return 'RESTRICTED';
  if (a.p==='c' && c.cpnu_detail!==true) return 'CPNU_INCOMPLETE';
  if (c.withheld) return 'ATTRIBUTION_HELD';
  if (!a.raw_n && !c.raw_n) return 'BOTH_EMPTY_UNVERIFIED';
  if (a.unknown || c.unknown) return 'UNRESOLVED_IDENTITY';
  if (a.conflicts || c.conflicts) return 'AMBIGUOUS_DATE';
  if (a.p!=='p' && (a.repeated || c.repeated)) return 'REPEATED_KEY';
  if (a.ids!==c.ids || a.ih!==c.ih) return 'KEY_DIFFERENCE';
  if (a.missing_date || c.missing_date) return 'DATE_UNVERIFIED';
  if (a.dh!==c.dh) return 'DATE_DIFFERENCE';
  return a.p==='p' ? 'SAME_ARTICLES_AND_PORTAL_DATES' : 'SAME_KEYS_AND_DATES';
}

export function compare(app,cloud) {
  validate(app,true);
  validate(cloud,false);
  const wanted = new Set(app.map(key));
  const sources = new Map(cloud.map(c=>[key(c),c]));
  if (wanted.size!==sources.size || [...wanted].some(k=>!sources.has(k)))
    throw Error('INCOMPLETE_OR_FOREIGN_CLOUD_EXPORT');
  const counts={}, exceptions=[];
  for (const a of app) {
    const c=sources.get(key(a)), code=classify(a,c);
    const scope=a.p+(a.tutela?'-tutela':'');
    counts[scope]??={};
    counts[scope][code]=(counts[scope][code]??0)+1;
    if (!code.startsWith('SAME_')) exceptions.push({
      wi:a.wi, k:a.k, scope, code, ids:[a.ids,c.ids], without_id:[a.unknown,c.unknown],
      repeated:[a.repeated,c.repeated], conflicts:[a.conflicts,c.conflicts],
      missing_date:[a.missing_date,c.missing_date], withheld:c.withheld, shared:a.shared,
    });
  }
  return {work_items:new Set(app.map(a=>a.wi)).size, channels:app.length, counts, exceptions};
}

function readRows(file) {
  const parsed=JSON.parse(readFileSync(file,'utf8').replace(/^\uFEFF/,''));
  if (parsed?.truncated) throw Error('TRUNCATED_EXPORT');
  return parsed?.rows ?? parsed;
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href===import.meta.url) {
  const [mode,a,c]=process.argv.slice(2);
  if (mode==='app') console.log(appSQL(process.env.ORG_ID));
  else if (mode==='cloud') console.log(cloudSQL(readRows(a)));
  else if (mode==='compare') {
    const report=compare(readRows(a),readRows(c));
    console.log(JSON.stringify(report,null,2));
    if (report.exceptions.length) process.exitCode=2;
  } else throw Error('Use app | cloud app.json | compare app.json cloud.json');
}
