import { createPublicClient, http, formatUnits } from 'viem';
import { bsc } from 'viem/chains';
const QUOTER = '0x78D78E420Da98ad378D7799bE8f4AF69033EB077';
const rpc = 'https://bsc-rpc.publicnode.com';
const client = createPublicClient({ chain: bsc, transport: http(rpc) });
const quoterAbi = [
  { name: 'quoteExactInput', type: 'function', stateMutability: 'nonpayable',
    inputs: [{name:'path',type:'bytes'},{name:'amountIn',type:'uint256'}],
    outputs: [{name:'amountOut',type:'uint256'},{name:'a',type:'uint160'},{name:'b',type:'uint32'},{name:'gasEstimate',type:'uint256'}] },
];
const USDT = '0x55d398326f99059fF775485246999027B3197955';
const USDC = '0x8AC76a51cc950d9822D68b83fE1Ad97B32Cd580d';
const WBNB = '0xbb4CdB9CBd36B01bD1cBaEBF2De08d9173bc095c';
const BTCB = '0x7130d2A12B9BCbFAe4f2634d864A1Ee1Ce3Ead9c';
const ETH  = '0x2170Ed0880ac9A755fd29B2688956BD959F933F8';
const TARGET = '0x9b8E987e6fEc8Cf1380C4dcA7071e2C7853AEEA1'; // FXLon
const amountIn = 4400000000000000000n;

const fe = (f) => f.toString(16).padStart(6,'0');
const tk = (a) => a.toLowerCase().slice(2);

// hop1: USDT -> X, hop2: X -> TARGET (y variante con 3 hops por WBNB)
const midlist = [USDC, WBNB, BTCB, ETH];
for (const mid of midlist) {
  for (const f1 of [100,500,3000,10000]) {
    for (const f2 of [100,500,3000,10000]) {
      const path = '0x' + tk(USDT) + fe(f1) + tk(mid) + fe(f2) + tk(TARGET);
      try {
        const r = await client.readContract({ address: QUOTER, abi: quoterAbi, functionName: 'quoteExactInput', args: [path, amountIn] });
        if (r[0] > 0n) console.log(`USDT->${mid.slice(0,6)}->FX (f1=${f1},f2=${f2}): out=${formatUnits(r[0],18)} gas=${Number(r[3])/1e6}M`);
      } catch { /* pool no existe */ }
    }
  }
}
// 3 hops: USDT -> WBNB -> USDC -> FXLon
for (const f1 of [500,3000]) for (const f2 of [100,500]) for (const f3 of [500,3000,10000]) {
  const path = '0x' + tk(USDT) + fe(f1) + tk(WBNB) + fe(f2) + tk(USDC) + fe(f3) + tk(TARGET);
  try {
    const r = await client.readContract({ address: QUOTER, abi: quoterAbi, functionName: 'quoteExactInput', args: [path, amountIn] });
    if (r[0] > 0n) console.log(`USDT->WBNB->USDC->FX (${f1}/${f2}/${f3}): out=${formatUnits(r[0],18)} gas=${Number(r[3])/1e6}M`);
  } catch { }
}
console.log('DONE');
process.exit(0);
