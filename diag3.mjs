import { createPublicClient, http, encodeFunctionData } from 'viem';
import { bsc } from 'viem/chains';
const C = '0x0e6BFc5F5bE3c13e85804E80B9794D44ec2f27f7';
const BOT = '0xf43ea1700E117e9c456690514Db9C5b1405EC5E5';
const mk = (paths, v4=[]) => encodeFunctionData({
  abi: [{type:'function',name:'invest',stateMutability:'nonpayable',inputs:[{name:'_path',type:'bytes[]'},{name:'_v4Pools',type:'tuple[][]',components:[{type:'address'},{type:'address'},{type:'uint24'},{type:'int24'},{type:'address'}]}],outputs:[]}],
  functionName: 'invest', args: [paths, v4],
});
const P = {
  BTCB:  '0x55d398326f99059ff775485246999027b31979550001f47130d2a12b9bcbfae4f2634d864a1ee1ce3ead9c',
  NEAR:  '0x55d398326f99059ff775485246999027b3197955000bb81fa4a73a3f0133f0025378af00236f3abdee5d63',
  ZEC:   '0x55d398326f99059ff775485246999027b3197955000bb81ba42e5193dfa8b03d15dd1b86a3113bbbef8eeb',
  FXIon: '0x55d398326f99059ff775485246999027b31979550001f49b8e987e6fec8cf1380c4dca7071e2c7853aeea1',
  NVDAB: '0x55d398326f99059ff775485246999027b31979550001f402fca66c1d1afb4e2a7884261eb00f63598a7436',
  SPCXB: '0x55d398326f99059ff775485246999027b31979550001f4be9d156892e55e7154bcd3cb0fea677f9d3103e1',
};
const pc = createPublicClient({ chain: bsc, transport: http('https://bsc-dataseed.binance.org') });
const call = (data, gas) => pc.transport.request({ method: 'eth_call', params: [{ from: BOT, to: C, data, ...(gas ? { gas: '0x'+gas.toString(16) } : {}) }, 'latest'] });

// key insight: invest stores paths by LAST ADDRESS, not by index — so we can pass ONLY the explicit paths compacted
// 1) single explicit path alone
for (const [name, path] of Object.entries(P)) {
  try {
    const g = await pc.transport.request({ method: 'eth_estimateGas', params: [{ from: BOT, to: C, data: mk([path]) }, 'latest'] });
    console.log(`${name} single: estimateGas OK ${BigInt(g).toString()}`);
  } catch (e) { console.log(`${name} single: ERR`, String(e?.details ?? e?.message).slice(0,90), String(e?.data ?? '').slice(0,10)); }
}
