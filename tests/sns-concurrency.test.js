const test=require('node:test');
const assert=require('node:assert/strict');
const {setTimeout:delay}=require('node:timers/promises');
const {mapLimit,createSemaphore}=require('../src/main/sns/concurrency');

test('first error stops dispatch but rejection waits for all active workers',async()=>{
  const events=[],error=Error('first');
  await assert.rejects(mapLimit([0,1,2],2,async i=>{
    events.push('start'+i);
    await delay(i?30:5);
    if(!i)throw error;
    events.push('done1');
    throw Error('second');
  },{onFirstError:e=>events.push(e.message)}),e=>e===error);
  events.push('rejected');
  assert.deepEqual(events,['start0','start1','first','done1','rejected']);
});

test('successful results follow input order and respect the requested bound',async()=>{
  let active=0,peak=0;
  assert.deepEqual(await mapLimit([],2,()=>assert.fail()),[]);
  assert.deepEqual(await mapLimit([30,10,1,2],2,async ms=>{
    peak=Math.max(++active,peak);
    await delay(ms);
    active--;
    return ms;
  }),[30,10,1,2]);
  assert.equal(peak,2);
});

test('abort rejects after the last active worker and never takes the next index',async()=>{
  const controller=new AbortController(),seen=[];
  const task=mapLimit([1,2,3],2,async n=>{await delay(n*5);seen.push(n);},{signal:controller.signal});
  controller.abort();
  await assert.rejects(task,{name:'AbortError'});
  assert.deepEqual(seen,[1,2]);
});

test('aborted semaphore waiter is removed, remaining waiter acquires once',async()=>{
  const sem=createSemaphore(1),ctl=new AbortController();
  const release=await sem.acquire();
  const cancelled=sem.acquire(ctl.signal);
  const next=sem.acquire();
  ctl.abort();
  await assert.rejects(cancelled,{name:'AbortError'});
  release();release();
  (await next)();
  assert.equal(await sem.run(()=>42),42);
});
