import { encodeFunctionData } from 'viem';
const C = '0x0e6BFc5F5bE3c13e85804E80B9794D44ec2f27f7';
const BOT = '0xf43ea1700E117e9c456690514Db9C5b1405EC5E5';
const callData = encodeFunctionData({
  abi: [{type:'function',name:'invest',stateMutability:'nonpayable',inputs:[{name:'_path',type:'bytes[]'},{name:'_v4Pools',type:'tuple[][]',components:[{type:'address'},{type:'address'},{type:'uint24'},{type:'int24'},{type:'address'}]}],outputs:[]}],
  functionName: 'invest', args: [[], []],
});
const body = (m,p) => JSON.stringify({jsonrpc:'2.0',id:1,method:m,params:p});
for (const rpc of [
  'https://bsc-dataseed.bnbchain.org',
  'https://bsc.meowrpc.com',
  'https://bsc-dryrpc.publicnode.com',
  'https://backend-bsc.mainnet.patchwallet.com',
  'https://bsc.rpc.blxrbdn.com',
]) {
  try {
    const res = await fetch(rpc, { method:'POST', headers:{'content-type':'application/json'},
      body: body('eth_call', [{ from: BOT, to: C, data: callData, gas: '0x1c9c380' }, 'latest']) }); // 30M
    const j = await res.json();
    console.log(rpc.split('//')[1].slice(0,30), j.error ? 'ERR: ' + (j.error.message||'').slice(0,80) : 'OK con 30M ✅');
  } catch (e) { console.log(rpc, 'fail', String(e).slice(0,60)); }
}
