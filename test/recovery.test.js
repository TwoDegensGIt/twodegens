import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {fileURLToPath} from 'node:url';

test('restart restores a confirmed launch, chat and CA exactly once from a legacy ledger', {timeout:15000}, async t=>{
  const dir=mkdtempSync(join(tmpdir(),'td-resume-'));
  process.env.DATA_FILE=join(dir,'none.json');
  process.env.CHATS_DIR=join(dir,'none');
  const {openDb,createStore}=await import('../lib/db.js');
  const {newKeypair}=await import('../scripts/signin.js');
  const path=join(dir,'test.db');
  let proc;
  t.after(async()=>{
    if(proc && proc.exitCode===null && proc.signalCode===null){const stopped=once(proc,'exit');proc.kill();await stopped;}
    rmSync(dir,{recursive:true,force:true,maxRetries:10});
  });
  const db=openDb(path),store=createStore(db);
  const record={id:'legacy01',at:Date.now(),ticker:'TST',name:'Test',mint:newKeypair().address,devs:[newKeypair().address,newKeypair().address],platformFee:{sol:0.0005},cost:{fee:0},pair:'SOL'};
  store.addLaunchTx({id:record.id,room:'room',mint:record.mint,signature:'test',lastValid:1,record});
  store.setLaunchTx(record.id,'confirmed');
  db.close();
  for(let i=0;i<2;i++){
    proc=spawn(process.execPath,[fileURLToPath(new URL('../server.js',import.meta.url))],{
      env:{...process.env,ENV_FILE:'off',DEV_WALLET_SECRET:'',BURN_MINT:'',ESCROW_SECRET:'',MARKET_DATA:'off',DB_FILE:path,PORT:'0',CHAIN:'local'},
      stdio:['ignore','pipe','inherit']});
    const port=await new Promise((resolve,reject)=>{
      proc.once('exit',()=>reject(Error('Server exited before listening')));
      proc.stdout.on('data',b=>{const m=b.toString().match(/localhost:(\d+)/);if(m)resolve(m[1])});
    });
    const feed=await fetch('http://127.0.0.1:'+port+'/api/launches').then(r=>r.json());
    assert.equal(feed.length,1);
    assert.equal(feed[0].platformFee.sol,0);
    const stopped=once(proc,'exit');proc.kill();await stopped;
    const check=openDb(path);
    try{
      const state=createStore(check);
      assert.equal(state.openLaunchTxs().length,0);
      assert.equal(state.chats().length,1);
      assert.equal(state.chats()[0].messages.filter(m=>m.kind==='ca' && m.mint===record.mint).length,1);
    }finally{check.close()}
  }
});
