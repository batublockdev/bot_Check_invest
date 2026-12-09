import { createPublicClient, http, encodeFunctionData } from 'viem';
import { bsc } from 'viem/chains';
const C = '0x0e6BFc5F5bE3c13e85804E80B9794D44ec2f27f7';
const BOT = '0xf43ea1700E117e9c456690514Db9C5b1405EC5E5';
const callData = encodeFunctionData({
  abi: [{type:'function',name:'invest',stateMutability:'nonpayable',inputs:[{name:'_path',type:'bytes[]'},{name:'_v4Pools',type:'tuple[][]',components:[{type:'address'},{type:'address'},{type:'uint24'},{type:'int24'},{type:'address'}]}],outputs:[]}],
  functionName: 'invest', args: [[], []],
});
const pc = createPublicClient({ chain: bsc, transport: http('https://bsc-dataseed.binance.org') });
const toHex = (n) => '0x' + n.toString(16);
// eth_call con gas explícito por debajo del cap — si pasa, TX real cabe así
for (const g of [12_000_000n, 10_000_000n, 8_000_000n, 6_000_000n, 5_000_000n, 4_000_000n]) {
  try {
    await pc.transport.request({ method: 'eth_call', params: [{ from: BOT, to: C, data: callData, gas: toHex(g) }, 'latest'] });
    console.log(`eth_call gas=${g}: OK ✅`);
  } catch (e) {
    console.log(`eth_call gas=${g}: REVERT —`, String(e?.details ?? e?.message).slice(0, 100));
  }
}
