const test=require('node:test');
const assert=require('node:assert/strict');
const {createCounts,summarizeRecord,collectPendingIssues,finalizeAccountResult,isCoverageComplete,
  hasBlockingGap,hasRetryableGap,assessTimelineBoundary}=require('../src/main/sns/backupResult');
const {listingCoverage}=require('../src/main/sns/coverage');
const accountId='123456789123456789',sinceMs=Date.parse('2026-04-01');
const post=(id,day)=>({id,accountId,date:new Date(sinceMs+day*86400000).toISOString()});
const boundary=rows=>assessTimelineBoundary(rows,{sinceMs,expectedAccountId:accountId});

test('one old X post, a duplicate tail, foreign, pinned or out-of-order posts do not prove coverage',()=>{
  const newer=post('1',4),old=post('2',-1),older=post('3',-3);
  for(const rows of [[old],[newer,old],[newer,old,old],[newer,old,{...older,pinned:true}],
    [newer,old,{...older,accountId:'999'}],[newer,old,{...older,date:'bad'}],[older,newer,old]]){
    assert.equal(boundary(rows).verified,false);
    assert.equal(finalizeAccountResult({coverageComplete:boundary(rows).verified}).phase,'failed');
  }
  assert.ok(boundary([old,newer,older]).hasOrderingIssue);
  assert.ok(boundary([newer,old,older]).verified);
});

const image={id:'1',type:'image',file:'file',quality:'best',altState:'unknown'};
const record={platform:'X',accountId,id:'5',date:'2026-04-01',media:[image]};
test('missing X ALT is a non-blocking read-only retry, other platforms ignore it',()=>{
  assert.equal(summarizeRecord(record).limited,0);
  assert.equal(hasBlockingGap(image),false);
  assert.equal(hasRetryableGap(image,'X'),true);
  for(const platform of ['IG','TikTok'])assert.equal(hasRetryableGap(image,platform),false);
  assert.equal(summarizeRecord(record,new Map([['1',false]])).failed,1);
});

test('pending issues deduplicate across retries and survive omission until verified',()=>{
  const bad={...record,media:[{...image,error:'rate-limit'}]};
  const pending=collectPendingIssues([bad,bad]);
  assert.equal(pending.length,1);
  assert.deepEqual(collectPendingIssues([],pending),pending);
  assert.deepEqual(collectPendingIssues([record],pending),[]);
});

test('only verified results advance success and account reasons do not inflate media counts',()=>{
  const status={success:'earlier'},coverage=listingCoverage('posts'),counts=createCounts();
  const finish=opts=>finalizeAccountResult({coverage,counts,status,now:'now',...opts});
  assert.equal(finish({}).phase,'complete');
  assert.equal(finish({}).success,'now');
  assert.equal(finish({retry:true}).success,'earlier');
  assert.equal(finish({coverage:null}).phase,'failed');
  assert.equal(finish({fatalError:true}).phase,'failed');
  const partial=finish({reasons:['network','network'],savedContent:true});
  assert.equal(partial.phase,'partial');
  assert.equal(partial.success,'earlier');
  assert.equal(partial.counts.limited,0);
  assert.deepEqual(partial.reasons,['network']);
  assert.equal(finish({stopped:true,fatalError:true}).phase,'stopped');
  assert.equal(isCoverageComplete({scopes:{posts:coverage,reels:listingCoverage('reels',{failed:1})}}),false);
});

test('a strict empty listing requires all four proofs and a full operation',()=>{
  const proof={requireEmptyEvidence:true,pages:1,identityVerified:true,operationVerified:true,
    paginationVerified:true,emptyVerified:true};
  const empty=listingCoverage('posts',proof);
  assert.ok(isCoverageComplete(empty));
  assert.equal(isCoverageComplete(listingCoverage('posts'),{requireEmptyEvidence:true}),false);
  for(const change of [{identityVerified:false},{operationVerified:false},{paginationVerified:false},{emptyVerified:false},
    {pages:0},{stop:'probe'},{stop:'cutoff'},{stop:'target'},{reachedEnd:false}]){
    assert.equal(listingCoverage('posts',{...proof,...change}).state,'unverified');
    assert.equal(isCoverageComplete({...empty,...change}),false);
  }
  for(const key of ['rateLimited','stderrTruncated'])assert.equal(isCoverageComplete({...empty,[key]:true}),false);
});
