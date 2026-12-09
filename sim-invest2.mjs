// Decodifica el revert del invest con paths multihop + V4 FXLon
import { createPublicClient, http, formatUnits, encodeFunctionData } from 'viem';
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

const paths = [];
const v4 = [];
for (const token of assets) {
  const cfg = await client.readContract({ address: c, abi, functionName: 'assetConfig', args: [token] });
  const amt = (baseBal * BigInt(cfg[0])) / 10000n;
  let p = '0x';
  for (const f2 of FEE_TIERS) {
    const tryP = enc([base, WBNB, token], [500, f2]);
    try {
      const r = await client.readContract({ address: QUOTER, abi: quoterAbi, functionName: 'quoteExactInput', args: [tryP, amt] });
      if (r[0] > 0n) { p = tryP; break; }
    } catch {}
  }
  paths.push(p);
  v4.push(token.toLowerCase() === '0x9b8e987e6fec8cf1380c4dca7071e2c7853aeea1'
    ? [{ tokenIn: base, tokenOut: token, fee: 2500, tickSpacing: 25, hooks: '0x0000000000000000000000000000000000000000' }]
    : []);
}

async function tryCall(label, p, v) {
  const data = encodeFunctionData({ abi, functionName: 'invest', args: [p, v] });
  const res = await fetch(rpc, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_call',
      params: [{ from: agent, to: c, data, gas: '0x' + (40_000_000n).toString(16) }, 'latest'] }),
    signal: AbortSignal.timeout(30_000),
  }).then((r) => r.json());
  if (!res.error) { console.log(label, 'OK', (res.result ?? '').slice(0, 20)); return true; }
  const errData = String(res.error.data ?? res.error.message ?? '');
  // decoode selector
  let sel = null;
  if (/^0x[0-9a-f]{8}/.test(errData)) sel = errData.slice(0, 10);
  else if (errData.includes('0x')) { const m = errData.match(/0x[0-9a-f]{8,}/); if (m) sel = m[0].slice(0, 10); }
  let errName = sel ?? '(sin selector)';
  if (sel) {
    for (const e of abi.filter((x) => x.type === 'error')) {
      try {
        const s = encodeFunctionData({ abi: [e], functionName: e.name, args: (e.inputs ?? []).map((x) => (x.type === 'address' ? '0x0000000000000000000000000000000000000001' : x.type.startsWith('uint') || x.type.startsWith('int') ? 1 : [])) });
        if (s.slice(0, 10) === sel) errName = `${e.name}(${errData.length > 10 ? 'data: ' + errData.slice(10, 74) : ''})`;
      } catch {}
    }
  }
  console.log(label, 'REVERT:', errName, '| raw:', errData.slice(0, 120));
  return false;
}

await tryCall('full(4 multihop + V4 FX)', paths, v4);
// solo primera mitad — prueba incremental por asset
for (let n = 1; n <= assets.length; n++) {
  const p = paths.slice(0, n).map((x, i) => x); // mismas longitudes? no — paths debe cubrir todos los assets
  // el contract mapea paths por indice; para test parcial pasamos todos los assets pero paths '0x' para los demas
  const pFull = assets.map((_, i) => (i < n ? paths[i] : '0x'));
  const vFull = assets.map((_, i) => (i < n ? v4[i] : []));
  await tryCall(`assets[0..${n-1}] con ruta, resto vacio`, pFull, vFull);
}
console.log('agent:', agent, 'baseBal:', formatUnits(baseBal, 18));
process.exit(0);
