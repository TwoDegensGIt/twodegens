import {test} from 'node:test';
import assert from 'node:assert/strict';
import {buildTx,serializeTx,signWire,keypairFromSeed,transfer,decodeTx,verifyTx} from '../lib/tx.js';

test('Wallet Standard adapter passes a v1 transaction through two independent test signers',async()=>{
  let registry;
  globalThis.window={addEventListener(){},dispatchEvent(e){registry=e.detail}};
  globalThis.fetch=async()=>({json:async()=>({id:'solana:localnet'})});
  const {listWallets}=await import('../public/wallet.js');
  const keys=[1,2].map(n=>keypairFromSeed(Buffer.alloc(32,n)));
  for(const [i,key] of keys.entries()){
    registry.register({name:'Test '+i,chains:['solana:localnet'],features:{
      'standard:connect':{connect:async()=>({accounts:[{address:key.address}]})},
      'solana:signMessage':{},
      'solana:signTransaction':{supportedTransactionVersions:[1],signTransaction:async({chain,transaction,account})=>{
        assert.equal(chain,'solana:localnet');
        assert.equal(account.address,key.address);
        return [{signedTransaction:signWire(transaction,key)}];
      }},
    }});
  }
  const [a,b]=keys;
  const tx=buildTx({payer:a.address,version:1,blockhash:keypairFromSeed(Buffer.alloc(32,3)).address,
    instructions:[transfer(b.address,a.address,1000)]});
  let wire=serializeTx(tx);
  for(const wallet of listWallets()){
    const connection=await wallet.connect();
    assert.ok(connection.versions.includes(1));
    wire=await connection.signTransaction(wire);
  }
  assert.ok(verifyTx(decodeTx(wire)));
});
