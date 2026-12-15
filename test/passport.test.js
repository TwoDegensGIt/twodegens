import {test} from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {createPassport} from '../lib/passport.js';
import {regions} from '../lib/regions.js';
import {readFileSync} from 'node:fs';
function setup(t){
  const db=new DatabaseSync(':memory:');t.after(()=>db.close());
  let at=Date.UTC(2026,11,10),id=0;
  const clock=()=>at;
  const passport=createPassport(db,clock);
  function match(){return {devs:{A:'one',B:'two'},id:'room'+(++id),status:'drafting'}}
  function chat(r=match()){for(let i=0;i<5;i++){passport.message(r,'A');passport.message(r,'B')}}
  return {db,passport,clock,match,chat,advance:seconds=>at+=seconds*1000}
}
test('a stamp needs five messages on both sides, and sharing is optional',t=>{
  const {db,passport:p,clock,match,chat}=setup(t);
  assert.equal(p.choose('one','XX'),null);
  assert.equal(p.choose('one','__proto__'),null);
  p.choose('one','MX');
  const r=match();
  for(let i=0;i<10;i++)p.message(r,'A');
  for(let i=0;i<4;i++)p.message(r,'B');
  assert.equal(p.view('one').chats,0);
  p.message(r,'B');
  assert.equal(p.view('one').received,5);
  assert.deepEqual(p.view('two').flags,{MX:clock()});
  assert.deepEqual(p.view('one').flags,{});
  p.choose('two','JP'); p.choose('one','');
  p.message(r,'A');
  assert.equal(p.view('one').sent,11);
  assert.equal(p.view('one').chats,1);
  chat();
  const saved=createPassport(db,clock).view('one');
  assert.deepEqual(saved.flags,{JP:clock()});
  assert.equal(saved.country,'');
  assert.equal(saved.chats,2);
  assert.equal(saved.quests.length,18);
  assert.equal(saved.quests.filter(q=>q.earned).length,2);
  assert.equal(p.guide().chats,0);
});
test('UTC streaks, idle time and repeated stamp dates survive new matches',t=>{
  const {passport:p,match,chat,advance}=setup(t);
  p.choose('two','BR');const r=match();chat(r);
  const earned=p.view('one').quests[0].earned;
  advance(800);p.message(r,'B');
  assert.equal(p.view('one').seconds,90);
  chat();assert.equal(p.view('one').days,1);
  for(let i=0;i<2;i++){advance(86400);chat()}
  assert.equal(p.view('one').streak,3);
  assert.equal(p.view('one').flags.BR,earned);
  advance(172800);assert.equal(p.view('one').streak,0);
  chat();assert.equal(p.view('one').streak,1);
  assert.equal(p.view('one').best,3);
  assert.equal(p.view('one').quests[0].earned,earned);
});
test('only completed, distinct free rounds count, with no payment instructions',t=>{
  const {passport:p,match}=setup(t);const r=match();
  for(const game of ['flip','rps','dice']){
    for(const round of [{id:'paid',stake:1,status:'done'},{id:'late',stake:0,status:'expired'},...Array(2).fill({id:game,status:'done',stake:0})])p.round(r,{...round,game});
  }
  const data=p.view('one');
  assert.equal(data.rounds,3);
  assert.equal(data.games.length,3);
  assert.equal(data.quests.filter(q=>q.earned).length,2);
  assert.equal(data.balance,undefined);
});
test('claims require completion, survive retries and are scoped to one wallet',t=>{
  const {db,passport:p,chat,clock,advance}=setup(t);
  for(const id of ['hello','__proto__','constructor',null,['hello']])assert.equal(p.claim('one',id),null);
  chat();
  const earned=clock();
  assert.equal(p.view('one').quests[0].claimed,null);
  advance(60);
  const claimed=clock();
  assert.equal(p.claim('one','hello').quests[0].claimed,claimed);
  advance(10);
  chat();
  p.choose('one','MX');
  const saved=createPassport(db,clock).claim('one','hello').quests[0];
  assert.equal(saved.claimed,claimed);
  assert.equal(saved.earned,earned);
  assert.equal(p.view('two').quests[0].claimed,null);
  assert.equal(p.claim('one','first'),null);
});
test('atlas, server and sprite indexes agree on all five regions',()=>{
  const atlas=JSON.parse(readFileSync(new URL('../public/atlas.json',import.meta.url)));
  assert.equal(Object.keys(regions).length,193);
  assert.equal(new Set(Object.values(regions)).size,5);
  for(const [code,region] of Object.entries(regions))assert.equal(atlas.data[code][0],region);
  assert.equal(new Set(Object.values(atlas.data).map(a=>a[3])).size,193);
});
