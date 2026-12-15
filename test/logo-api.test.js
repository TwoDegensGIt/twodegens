import {test} from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {createLogoService} from '../lib/logo-api.js';
import {encodePng} from '../lib/png.js';

const png=encodePng({width:816,height:816,pixels:new Uint8Array(816*816*4)});
function setup(t, options={}) {
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  const calls=[];
  const request=async(url,init)=>{
    const body=JSON.parse(init.body);
    calls.push({url,body});
    assert.equal(init.redirect,'error');
    if(url.endsWith('moderations'))return {ok:true,json:async()=>({results:[{flagged:!!options.flag}]})};
    if(options.timeout)throw Error('internal error');
    return {ok:true,json:async()=>({usage:{input_tokens:115,output_tokens:719},data:[{b64_json:png.toString('base64')}]})};
  };
  const service=createLogoService({db,key:'mock',request});
  return {db,service,calls};
}

test('one low-cost image request, prompt and output checked, usage reconciled',async t=>{
  const {service,calls,db}=setup(t);
  assert.deepEqual(await service.generate('frog','wallet1'),png);
  assert.equal(calls.length,3);
  assert.deepEqual(calls.map(c=>c.url.split('/').pop()),['moderations','generations','moderations']);
  const {body}=calls[1];
  assert.equal(body.n,1);
  assert.equal(body.size,'816x816');
  assert.equal(body.quality,'low');
  assert.ok(body.prompt.includes('frog'));
  assert.ok(!JSON.stringify(calls).includes('wallet1'));
  assert.equal(db.prepare('SELECT micros FROM logo_usage').get().micros,22145);
});
test('moderation or room closure stops billing',async t=>{
  const {service,calls}=setup(t,{flag:true});
  await assert.rejects(service.generate('idea','A'));
  assert.equal(calls.length,1);
  await assert.rejects(service.generate('idea','A',()=>false));
  assert.equal(calls.length,1);
});
test('timeouts are reserved once and a wallet cannot reset usage by rejoining',async t=>{
  const {service,calls,db}=setup(t,{timeout:true});
  for(let i=0;i<3;i++)await assert.rejects(service.generate('cat','A'),/unavailable/);
  const reopened=createLogoService({db,key:'mock',request:async()=>assert.fail('over quota')});
  await assert.rejects(reopened.generate('dog','A'),/24 hours/);
  assert.equal(calls.length,6);
  assert.equal(db.prepare('SELECT SUM(micros) n FROM logo_usage').get().n,180000);
});
test('the last available reservation can only be used by one simultaneous request',async t=>{
  const {service,calls,db}=setup(t);
  db.exec("INSERT INTO logo_usage(wallet,at,micros,state) VALUES ('test',0,4540000,'measured')");
  const results=await Promise.allSettled([service.generate('dog','A'),service.generate('cat','B')]);
  assert.equal(results.filter(x=>x.status==='fulfilled').length,1);
  assert.equal(service.enabled(),false);
  assert.equal(calls.filter(x=>x.url.endsWith('generations')).length,1);
});
