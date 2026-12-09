// Re-sim: invest con SOLO paths multihop no vacios + V4 FXLon
import { createPublicClient, http, formatUnits, encodeFunctionData, keccak256, toHex } from 'viem';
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
const quoterAbi = [
  { name: 'quoteExactInput', type: 'function', stateMutability: 'nonpayable',
    inputs: [{name:'path',type:'bytes'},{name:'amountIn',type:'uint256'}],
    outputs: [{name:'amountOut',type:'uint256'},{name:'a',type:'uint160'},{name:'b',type:'uint32'},{name:'g',type:'uint256'}] },
];
const feHex = (f) => f.toString(16).padStart(6, '0');
const tkHex = (a) => a.toLowerCase().slice(2);
const enc = (addrs, fees) => '0x' + addrs.map(tkHex).reduce((acc, t, i) => (i === 0 ? t : acc + feHex(fees[i-1]) + t), '');

// construir paths por asset (como el executor)
const builtPaths = [];
for (const token of assets) {
  const cfg = await client.readContract({ address: c, abi, functionName: 'assetConfig', args: [token] });
  const amt = (baseBal * BigInt(cfg[0])) / 10000n;
  let p = null;
  for (const fee of FEE_TIERS) { // directo
    try {
      const r = await client.readContract({ address: QUOTER, abi: quoterAbi, functionName: 'quoteExactInputSingle',
        args: [{ tokenIn: base, tokenOut: token, amountIn: amt, fee, sqrtPriceLimitX96: 0n }], });
      if (r[0] > 0n) { p = '0x'; break; } // directo → auto-detect
    } catch {}
  }
  if (p === null) {
    for (const f2 of FEE_TIERS) {
      const tryP = enc([base, WBNB, token], [500, f2]);
      try {
        const r = await client.readContract({ address: QUOTER, abi: quoterAbi, functionName: 'quoteExactInput', args: [tryP, amt] });
        if (r[0] > 0n) { p = tryP; break; }
      } catch {}
    }
  }
  builtPaths.push(p ?? '0x');
  console.log(`${token.slice(0,8)}: ${p === '0x' ? 'directo/auto' : p === null ? 'SIN RUTA' : 'multihop'}`);
}

// finalPaths = solo multihop no vacios && no '0x'
const finalPaths = builtPaths.filter((p) => p.length > 10);
const FXLON = '0x9b8e987e6fec8cf1380c4dca7071e2c7853aeea1';
const v4Full = assets.map((t) => t.toLowerCase() === FXLON
  ? [{ tokenIn: base, tokenOut: t, fee: 2500, tickSpacing: 25, hooks: '0x0000000000000000000000000000000000000000' }]
  : []);

console.log(`\nfinalPaths: ${finalPaths.length} (multihops), v4 arrays: ${v4Full.length}`);
const data = encodeFunctionData({ abi, functionName: 'invest', args: [finalPaths, v4Full] });

const measureAt = async (gasUnits) => {
  const res = await fetch(rpc, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_call',
      params: [{ from: agent, to: c, data, gas: '0x' + gasUnits.toString(16) }, 'latest'] }),
    signal: AbortSignal.timeout(30_000),
  }).then((r) => r.json());
  return res;
};
for (let m = 1; m <= 40; m += 4) {
  const res = await measureAt(BigInt(m) * 1_000_000n);
  if (!res.error) { console.log(`gas ${m}M: OK`); break; }
  const errData = String(res.error.data ?? '');
  let errName = errData.slice(0, 10) || '(no data)';
  for (const e of abi.filter((x) => x.type === 'error')) {
    try {
      const types = (e.inputs ?? []).map((i) => i.type).join(',');
      if (keccak256(toHex(`${e.name}(${types})`)).slice(2, 10) === errData.slice(2, 10)) errName = `${e.name}()`;
    } catch {}
  }
  console.log(`gas ${m}M: REVERT ${errName} raw=${errData.slice(0, 80)}`);
}
console.log('agent:', agent);
process.exit(0);
