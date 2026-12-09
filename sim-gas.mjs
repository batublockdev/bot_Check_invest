// Mide gas exacto del invest por subsets de assets (binary search con eth_call)
import { createPublicClient, http, encodeFunctionData, keccak256, toHex } from 'viem';
import { bsc } from 'viem/chains';
import { readFileSync } from 'fs';

const abi = JSON.parse(readFileSync('./src/lib/StockWallet.abi.json', 'utf8'));
const WBNB = '0xbb4CdB9CBd36B01bD1cBaEBF2De08d9173bc095c';
const FEE_TIERS = [100, 500, 3000, 10000];
const rpc = 'https://bsc-rpc.publicnode.com';
const client = createPublicClient({ chain: bsc, transport: http(rpc) });
const c = '0xdc4444af1a01b51b251d668c4f9218ed71c9c260';
const agent = await client.readContract({ address: c, abi, functionName: 'owner' });
const base = await client.readContract({ address: c, abi, functionName: 'usdc' });
const baseBal = await client.readContract({
  address: base, abi: [{name:'balanceOf',type:'function',stateMutability:'view',inputs:[{name:'',type:'address'}],outputs:[{name:'',type:'uint256'}]}],
  functionName: 'balanceOf', args: [c],
});
const assets = [];
for (let i = 0; i < 20; i++) {
  try { const t = await client.readContract({ address: c, abi, functionName: 'assets', args: [BigInt(i)] });
    if (t && t !== '0x0000000000000000000000000000000000000000') assets.push(t); } catch { break; }
}
const QUOTER = '0x78D78E420Da98ad378D7799bE8f4AF69033EB077';
const qAbi = [
  { name: 'quoteExactInputSingle', type: 'function', stateMutability: 'nonpayable',
    inputs: [{name:'tokenIn',type:'address'},{name:'tokenOut',type:'address'},{name:'amountIn',type:'uint256'},{name:'fee',type:'uint24'},{name:'sqrtPriceLimitX96',type:'uint160'}],
    outputs: [{name:'amountOut',type:'uint256'},{name:'a',type:'uint160'},{name:'b',type:'uint32'},{name:'g',type:'uint256'}] },
  { name: 'quoteExactInput', type: 'function', stateMutability: 'nonpayable',
    inputs: [{name:'path',type:'bytes'},{name:'amountIn',type:'uint256'}],
    outputs: [{name:'amountOut',type:'uint256'},{name:'a',type:'uint160'},{name:'b',type:'uint32'},{name:'g',type:'uint256'}] },
];
const feHex = (f) => f.toString(16).padStart(6, '0');
const tkHex = (a) => a.toLowerCase().slice(2);
const enc = (addrs, fees) => '0x' + addrs.map(tkHex).reduce((acc, t, i) => (i === 0 ? t : acc + feHex(fees[i-1]) + t), '');

// path por asset
const built = [];
for (const token of assets) {
  const cfg = await client.readContract({ address: c, abi, functionName: 'assetConfig', args: [token] });
  const amt = (baseBal * BigInt(cfg[0])) / 10000n;
  let p = '0x';
  for (const f2 of FEE_TIERS) {
    const tp = enc([base, WBNB, token], [500, f2]);
    try { const r = await client.readContract({ address: QUOTER, abi: qAbi, functionName: 'quoteExactInput', args: [tp, amt] });
      if (r[0] > 0n) { p = tp; break; } } catch {}
  }
  built.push(p);
}
const FXLON = '0x9b8e987e6fec8cf1380c4dca7071e2c7853aeea1';
const v4Full = assets.map((t) => t.toLowerCase() === FXLON
  ? [{ tokenIn: base, tokenOut: t, fee: 2500, tickSpacing: 25, hooks: '0x0000000000000000000000000000000000000000' }]
  : []);

// medir gas exacto: eth_call binario 1M..100M
const measure = async (data, gas) => {
  const res = await fetch(rpc, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_call',
      params: [{ from: agent, to: c, data, gas: '0x' + gas.toString(16) }, 'latest'] }),
    signal: AbortSignal.timeout(60_000),
  }).then((r) => r.json());
  return !res.error;
};
const findGas = async (label, args) => {
  const data = encodeFunctionData({ abi, functionName: 'invest', args });
  let lo = 1, hi = 100;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (await measure(data, BigInt(mid) * 1_000_000n)) hi = mid; else lo = mid;
  }
  console.log(`${label}: ~${lo}M`);
  return lo;
};

// subsets: 1 asset solo, 2, 3, 4 multihop (sin FX), full 4+FX
for (let n = 1; n <= assets.length; n++) {
  const p = built.slice(0, n).filter((x) => x.length > 10);
  const v = v4Full.slice(0, n);
  await findGas(`assets[0..${n - 1}]`, [p, v]);
}
// sin V4 en absoluto (FX no invertiría)
await findGas('4 multihop, V4=[] (todo vacio)', [built.filter((x) => x.length > 10), []]);
// 1 solo asset sin paths (pure auto-detect) — para comparar contra el viejo
await findGas('assets[0..0] sin path sin v4', [['0x'.repeat(1)], []]);
console.log('agent:', agent);
process.exit(0);
