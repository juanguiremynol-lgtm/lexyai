import { test } from 'node:test';
import assert from 'node:assert/strict';
import { appSQL, cloudSQL, compare } from './audit.mjs';

const base = {k:'e'.repeat(24),p:'s',raw_n:2,ids:2,unknown:0,repeated:0,missing_date:0,
  conflicts:0,ih:'a'.repeat(64),dh:'b'.repeat(64)};
const a = {...base,wi:'1'.repeat(16),scope_total:1,tutela:false,shared:0};
const c = {...base,matches:1,restricted:null,withheld:0};
const reason = (app,cloud) => compare([{...a,...app}],[{...c,...cloud}]).exceptions[0]?.code;

test('SQL is scoped to one organization and the enrolled provider pairs',()=>{
  const org=['a'.repeat(8),'aaaa','4aaa','aaaa','a'.repeat(12)].join('-');
  const scope=appSQL(org),source=cloudSQL([a]);
  assert.ok(scope.includes("w.organization_id='"+org+"'::uuid"));
  assert.ok(scope.includes('e.organization_id=w.organization_id'));
  assert.ok(scope.includes('w.monitoring_enabled') && scope.includes('AND e.enabled'));
  assert.ok(source.includes("'"+a.k+a.p+"'"));
  assert.ok(!source.includes(a.wi) && !source.includes(org));
  for(const sql of [scope,source]) {
    assert.match(sql,/^SELECT json_agg/);
    assert.doesNotMatch(sql,/\b(?:insert|update|delete|alter|drop|truncate|copy|execute)\b/i);
  }
  assert.throws(()=>appSQL("__ORG__'"),/INVALID_ORG/);
  assert.throws(()=>cloudSQL([{...a,p:"s'"}]),/BAD_PAIR/);
});

test('scope cannot be silently truncated, repeated or expanded',()=>{
  assert.throws(()=>compare([],[]),/EMPTY_SCOPE/);
  assert.throws(()=>compare([{...a,scope_total:2}],[c]),/INCOMPLETE_APP_EXPORT/);
  assert.throws(()=>compare([a],[c,c]),/DUPLICATE_CHANNEL/);
  assert.throws(()=>compare([a],[{...c,k:'8'.repeat(24)}]),/FOREIGN_CLOUD/);
  assert.throws(()=>compare([a],[{...c,raw_n:0}]),/BAD_COUNTS/);
  assert.throws(()=>compare([a],[{...c,dh:'b'.repeat(12)}]),/BAD_DIGEST/);
});

test('two enrolled work items may share the same case, each checked independently',()=>{
  const first={...a,scope_total:2};
  const second={...first,wi:'2'.repeat(16),tutela:true,dh:'d'.repeat(64)};
  const report=compare([first,second],[c]);
  assert.equal(report.work_items,2);
  assert.equal(report.counts.s.SAME_KEYS_AND_DATES,1);
  assert.equal(report.counts['s-tutela'].DATE_DIFFERENCE,1);
  assert.equal(report.exceptions[0].wi,second.wi);
});

test('matching counts alone cannot prove identical identities or dates',()=>{
  assert.equal(reason({},{ih:'5'.repeat(64)}),'KEY_DIFFERENCE');
  assert.equal(reason({},{dh:'6'.repeat(64)}),'DATE_DIFFERENCE');
  assert.equal(reason({missing_date:1},{}),'DATE_UNVERIFIED');
  assert.equal(reason({raw_n:3,unknown:1,shared:1},{}),'UNRESOLVED_IDENTITY');
});

test('incomplete or restricted data never pass as an empty observation',()=>{
  const empty={raw_n:0,ids:0,ih:null,dh:null};
  assert.equal(reason(empty,empty),'BOTH_EMPTY_UNVERIFIED');
  assert.equal(reason(empty,{...empty,matches:0}),'NO_CLOUD_INVENTORY');
  assert.equal(reason({},{matches:2}),'MULTIPLE_CLOUD_CASES');
  assert.equal(reason({p:'c'},{p:'c',restricted:true}),'RESTRICTED');
  assert.equal(reason({p:'c'},{p:'c',restricted:false,cpnu_detail:false}),'CPNU_INCOMPLETE');
  assert.throws(()=>reason({p:'c'},{p:'c',cpnu_detail:true}),/MISSING_CPNU_STATUS/);
});

test('PP files can share one article but cannot resolve conflicting dates or attribution',()=>{
  const repeated={raw_n:3,repeated:1};
  assert.equal(reason(repeated,{}),'REPEATED_KEY');
  assert.equal(reason({...repeated,p:'p'},{p:'p'}),undefined);
  assert.equal(reason({...repeated,p:'p',conflicts:1},{p:'p'}),'AMBIGUOUS_DATE');
  assert.equal(reason({p:'p'},{p:'p',withheld:1}),'ATTRIBUTION_HELD');
});
