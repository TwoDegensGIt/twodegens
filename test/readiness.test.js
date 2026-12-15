import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { validate, publicConfig } from '../lib/rules.js';
import { launchOutcome, submitOnce } from '../lib/confirmation.js';
import codecs from 'bigint-buffer';

test('purchase input must be a complete decimal amount in increments of 0.01 SOL', () => {
  for (const input of ['-0.5', '1e-2', '1.01', '0.001', '0.099', 'buy 1', '0.2 and 0.3', null, [1], false, NaN])
    assert.equal(validate('buy', input).ok, false, String(input));
  for (const [input, expected] of [['.01 SOL', .01], ['0.5', .5], [1, 1], [0, 0]])
    assert.equal(validate('buy', input).value, expected);
  assert.equal(publicConfig().charities.length, 0);
  assert.ok(publicConfig(true).charities.length > 0);
});

test('lost submission response is reconciled without resubmitting', async () => {
  let sent = 0;
  const rpc = {
    async send() { sent++; throw Error('timeout'); },
    async statuses([sig]) { assert.equal(sig, 'original'); return [{confirmationStatus:'confirmed',err:null}]; },
  };
  assert.deepEqual(await submitOnce(rpc, 'wire'), { uncertain:true });
  assert.deepEqual(await launchOutcome(rpc, 'original', 10), { status:'confirmed' });
  assert.equal(sent, 1);
  const rejected = { code:-32002, data:{err:'invalid'} };
  assert.equal((await submitOnce({send(){throw rejected;}},'wire')).rejected, rejected);
});

test('expiry waits for finalized height and rechecks the last block', async () => {
  const check = (height, last) => {
    const polls = [null, last];
    return launchOutcome({statuses:async()=>[polls.shift()],call:async(m,[opts])=>{
      assert.equal(m,'getBlockHeight'); assert.equal(opts.commitment,'finalized'); return height;
    }},'sig',100);
  };
  assert.equal(await check(100,null), null);
  assert.equal(await check(101,{confirmationStatus:'processed'}), null);
  assert.equal((await check(101,{confirmationStatus:'confirmed'})).status,'confirmed');
  assert.equal((await check(101,{confirmationStatus:'finalized',err:'failed'})).status,'failed');
  assert.equal((await check(101,null)).status,'expired');
});

test('a crash before the chat write rolls back the feed and preserves the restart snapshot', async () => {
  const dir = mkdtempSync(join(tmpdir(),'td-recovery-'));
  process.env.DATA_FILE=join(dir,'missing'); process.env.CHATS_DIR=join(dir,'missing');
  const {openDb,createStore}=await import('../lib/db.js');
  const path=join(dir,'db.sqlite');
  let db=openDb(path);
  try {
    let store=createStore(db);
    const record={id:'launch',at:1}, snapshot={id:'room',lastAt:1,messages:[{text:'hello'}]};
    store.addLaunchTx({id:'launch',room:'room',mint:'mint',signature:'sig',lastValid:12,record,snapshot});
    db.exec("CREATE TEMP TRIGGER stop BEFORE INSERT ON chats BEGIN SELECT RAISE(ABORT, 'disk error'); END");
    assert.throws(()=>store.confirmLaunch(record,snapshot),/disk error/);
    assert.equal(store.countLaunches(),0);
    db.close(); db=openDb(path); store=createStore(db);
    assert.deepEqual(store.openLaunchTxs()[0].snapshot,snapshot);
    const chat={...snapshot,status:'launched',launch:record};
    store.confirmLaunch(record,chat);
    store.confirmLaunch(record,chat);
    assert.equal(store.countLaunches(),1);
    assert.deepEqual(store.chats(),[chat]);
    assert.equal(store.openLaunchTxs().length,0);
    assert.equal(db.prepare('SELECT count(*) n FROM launch_snapshots').get().n,0);
    db.exec('DELETE FROM chats');
    assert.equal(store.openLaunchTxs()[0].status,'confirmed');
  } finally { db.close(); rmSync(dir,{recursive:true,force:true}); }
});

test('fixed-width integer codecs preserve unsigned boundaries and byte order', () => {
  for (const w of [8,16,24,32]) {
    const max=(1n<<BigInt(8*w))-1n;
    for(const n of [0n,1n,0x12345678n,max]){
      const le=codecs.toBufferLE(n,w), be=codecs.toBufferBE(n,w);
      assert.equal(be.toString('hex'),n.toString(16).padStart(2*w,'0'));
      assert.equal(codecs.toBigIntLE(le),n); assert.equal(codecs.toBigIntBE(be),n);
      assert.deepEqual(le.reverse(),be);
    }
    assert.throws(()=>codecs.toBufferLE(max+1n,w));
    assert.throws(()=>codecs.toBufferBE(-1n,w));
  }
});
