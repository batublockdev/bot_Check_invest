import { createPublicClient, http, formatUnits } from 'viem';
import { bsc } from 'viem/chains';
import { readFileSync } from 'fs';

const abi = JSON.parse(readFileSync('./src/lib/StockWallet.abi.json', 'utf8'));
const QUOTER = '0x78D78E420Da98ad378D7799bE8f4AF69033EB077';
const WBNB = '0xbb4CdB9CBd36B01bD1cBaEBF2De08d9173bc095c';
const FEE_TIERS = [100, 500, 3000, 10000];
const rpc = 'https://bsc-rpc.publicnode.com';
const client = createPublicClient({ chain: bsc, transport: http(rpc) });
const c = '0xdc4444af1a01b51b251d668c4f9218ed71c9c260';
const quoterAbi = [
  { name: 'quoteExactInputSingle', type: 'function', stateMutability: 'nonpayable',
    inputs: [{name:'tokenIn',type:'address'},{name:'tokenOut',type:'address'},{name:'amountIn',type:'uint256'},{name:'fee',type:'uint24'},{name:'sqrtPriceLimitX96',type:'uint160'}],
    outputs: [{name:'amountOut',type:'uint256'},{name:'sqrtPriceX96After',type:'uint160'},{name:'initializedTicksCrossed',type:'uint32'},{name:'gasEstimate',type:'uint256'}] },
  { name: 'quoteExactInput', type: 'function', stateMutability: 'nonpayable',
    inputs: [{name:'path',type:'bytes'},{name:'amountIn',type:'uint256'}],
    outputs: [{name:'amountOut',type:'uint256'},{name:'sqrtPriceX96After',type:'uint160'},{name:'initializedTicksCrossed',type:'uint32'},{name:'gasEstimate',type:'uint256'}] },
];
const base = await client.readContract({ address: c, abi, functionName: 'usdc' });
const assets = [];
for (let i = 0; i < 20; i++) {
  try {
    const t = await client.readContract({ address: c, abi, functionName: 'assets', args: [BigInt(i)] });
    if (t && t !== '0x0000000000000000000000000000000000000000') assets.push(t);
  } catch { break; }
}
const amountIn = 22000000000000000000n / 5n; // ~4.4 USDT

for (const t of assets) {
  console.log(`\n=== ${t} ===`);
  let ok = false;
  for (const fee of FEE_TIERS) {
    try {
      const r = await client.readContract({ address: QUOTER, abi: quoterAbi, functionName: 'quoteExactInputSingle', args: [base, t, amountIn, fee, 0n] });
      console.log(`  DIRECTO fee ${fee}: out=${formatUnits(r[0],18)} gasEst=${Number(r[3])/1e6}M`);
      ok = true;
    } catch { console.log(`  DIRECTO fee ${fee}: FAIL`); }
  }
  if (!ok) {
    for (const f2 of FEE_TIERS) {
      const path = '0x' + base.toLowerCase().slice(2) + (500).toString(16).padStart(6,'0') + WBNB.toLowerCase().slice(2) + f2.toString(16).padStart(6,'0') + t.toLowerCase().slice(2);
      try {
        const r = await client.readContract({ address: QUOTER, abi: quoterAbi, functionName: 'quoteExactInput', args: [path, amountIn] });
        console.log(`  VIA WBNB(500/${f2}): out=${formatUnits(r[0],18)} gasEst=${Number(r[3])/1e6}M`);
      } catch { console.log(`  VIA WBNB(500/${f2}): FAIL`); }
    }
  }
}
process.exit(0);
