// Gas real por asset: eth_estimateGas de invest con UN asset con path cada vez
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

// mejor path por asset
const perAsset = [];
for (const token of assets) {
  const cfg = await client.readContract({ address: c, abi, functionName: 'assetConfig', args: [token] });
  const amt = (baseBal * BigInt(cfg[0])) / 10000n;
  let p = '0x', route = 'directo';
  for (const f2 of FEE_TIERS) {
    const tp = enc([base, WBNB, token], [500, f2]);
    try { const r = await client.readContract({ address: QUOTER, abi: qAbi, functionName: 'quoteExactInput', args: [tp, amt] });
      if (r[0] > 0n) { p = tp; route = `WBNB 500/${f2}`; break; } } catch {}
  }
  perAsset.push({ token, path: p, route, amt });
}

const ethEstimate = async (data) => {
  const res = await fetch(rpc, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_estimateGas',
      params: [{ from: agent, to: c, data }, 'latest'] }),
    signal: AbortSignal.timeout(60_000),
  }).then((r) => r.json());
  if (res.error) return { ok: false, err: String(res.error.message ?? '').slice(0, 100) };
  return { ok: true, gas: BigInt(res.result) };
};

console.log('=== eth_estimateGas: invest con 1 solo path multihop cada vez ===');
for (const a of perAsset) {
  if (a.path === '0x') { console.log(`${a.token.slice(0,8)} (${a.route}): skip (sin ruta V3, via V4)`); continue; }
  const data = encodeFunctionData({ abi, functionName: 'invest', args: [[a.path], []] });
  const r = await ethEstimate(data);
  if (r.ok) console.log(`${a.token.slice(0,8)} (${a.route}): ${Number(r.gas)/1e6}M`);
  else console.log(`${a.token.slice(0,8)} (${a.route}): ${r.err}`);
}
console.log('agent:', agent);
process.exit(0);
