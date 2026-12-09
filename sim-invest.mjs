// Simula el invest con paths construidos + V4 FXLon via eth_call (sin firmar)
import { createPublicClient, http, formatUnits, encodeFunctionData } from 'viem';
import { bsc } from 'viem/chains';
import { readFileSync } from 'fs';

const abi = JSON.parse(readFileSync('./src/lib/StockWallet.abi.json', 'utf8'));
const QUOTER = '0x78D78E420Da98ad378D7799bE8f4AF69033EB077';
const WBNB = '0xbb4CdB9CBd36B01bD1cBaEBF2De08d9173bc095c';
const FEE_TIERS = [100, 500, 3000, 10000];
const rpc = 'https://bsc-rpc.publicnode.com';
const client = createPublicClient({ chain: bsc, transport: http(rpc) });
const c = '0xdc4444af1a01b51b251d668c4f9218ed71c9c260';

const agentAddr = await client.readContract({ address: c, abi, functionName: 'owner' });
const account = { address: agentAddr };

const quoterAbi = [
  { name: 'quoteExactInputSingle', type: 'function', stateMutability: 'nonpayable',
    inputs: [{name:'tokenIn',type:'address'},{name:'tokenOut',type:'address'},{name:'amountIn',type:'uint256'},{name:'fee',type:'uint24'},{name:'sqrtPriceLimitX96',type:'uint160'}],
    outputs: [{name:'amountOut',type:'uint256'}, {name:'a',type:'uint160'},{name:'b',type:'uint32'},{name:'gasEstimate',type:'uint256'}] },
  { name: 'quoteExactInput', type: 'function', stateMutability: 'nonpayable',
    inputs: [{name:'path',type:'bytes'},{name:'amountIn',type:'uint256'}],
    outputs: [{name:'amountOut',type:'uint256'}, {name:'a',type:'uint160'},{name:'b',type:'uint32'},{name:'gasEstimate',type:'uint256'}] },
];

const base = await client.readContract({ address: c, abi, functionName: 'usdc' });
const baseBal = await client.readContract({
  address: base, abi: [{name:'balanceOf',type:'function',stateMutability:'view',inputs:[{name:'',type:'address'}],outputs:[{name:'',type:'uint256'}]}],
  functionName: 'balanceOf', args: [c],
});
console.log('base:', base, 'bal:', formatUnits(baseBal, 18));

const assets = [];
for (let i = 0; i < 20; i++) {
  try {
    const t = await client.readContract({ address: c, abi, functionName: 'assets', args: [BigInt(i)] });
    if (t && t !== '0x0000000000000000000000000000000000000000') assets.push(t);
  } catch { break; }
}
console.log('assets:', assets.length);

const feHex = (f) => f.toString(16).padStart(6, '0');
const tkHex = (a) => a.toLowerCase().slice(2);
const encodePath = (addrs, fees) => '0x' + addrs.map(tkHex).reduce((acc, t, i) => (i === 0 ? t : acc + feHex(fees[i-1]) + t), '');

const paths = [];
const v4PoolsArr = [];
for (const token of assets) {
  const cfg = await client.readContract({ address: c, abi, functionName: 'assetConfig', args: [token] });
  const amountEst = (baseBal * BigInt(cfg[0])) / 10000n;
  let path = '0x';
  try {
    const r = await client.readContract({ address: QUOTER, abi: quoterAbi, functionName: 'quoteExactInputSingle', args: [base, token, amountEst, 500, 0n] });
    if (r[0] > 0n) path = 'directo';
  } catch {}
  if (path === '0x') {
    for (const f2 of FEE_TIERS) {
      const p = encodePath([base, WBNB, token], [500, f2]);
      try {
        const r = await client.readContract({ address: QUOTER, abi: quoterAbi, functionName: 'quoteExactInput', args: [p, amountEst] });
        if (r[0] > 0n) { path = p; break; }
      } catch {}
    }
  }
  paths.push(path);
  console.log(`${token.slice(0,8)}: path=${path === '0x' ? 'VACIO(v4)' : (path === 'directo' ? 'auto-detect(directo)' : 'multihop ' + path.slice(0, 30) + '...')}`);
}

// FXLon V4 (si es asset)
const FXLON = '0x9b8e987e6fec8cf1380c4dca7071e2c7853aeea1';
for (let i = 0; i < assets.length; i++) {
  if (assets[i].toLowerCase() === FXLON) {
    v4PoolsArr[i] = [{
      tokenIn: base, tokenOut: assets[i], fee: 2500, tickSpacing: 25,
      hooks: '0x0000000000000000000000000000000000000000',
    }];
  } else {
    v4PoolsArr[i] = v4PoolsArr[i] ?? [];
  }
}
// convertir 'directo' en '0x'
const finalPaths = paths.map((p) => (p === 'directo' ? '0x' : p));
const hasAnyV4 = v4PoolsArr.some((p) => p.length > 0);
const finalV4 = hasAnyV4 ? v4PoolsArr : [];

const data = encodeFunctionData({ abi, functionName: 'invest', args: [finalPaths, finalV4] });
console.log(`\ncalldata invest: paths=${finalPaths.length} (${finalPaths.filter(p=>p.length>2).length} multihop), v4=${finalV4.length}`);

// escalera de gas con eth_call desde el agente
const measureAt = async (gasUnits) => {
  const res = await fetch(rpc, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_call',
      params: [{ from: account.address, to: c, data, gas: '0x' + gasUnits.toString(16) }, 'latest'] }),
    signal: AbortSignal.timeout(30_000),
  }).then((r) => r.json());
  if (res.error) return { ok: false, reason: String(res.error.message ?? '').slice(0, 150) };
  return { ok: true, ret: res.result };
};
for (let m = 4; m <= 40; m += 4) {
  const r = await measureAt(BigInt(m) * 1_000_000n);
  console.log(`gas ${m}M: ${r.ok ? 'OK' : 'FAIL ' + (r.reason ?? '')}`);
  if (r.ok) break;
}
console.log('account (adgent?):', account.address);
const role = await client.readContract({ address: c, abi, functionName: 'ADGENT_ROLE' });
const has = await client.readContract({ address: c, abi, functionName: 'hasRole', args: [role, account.address] });
console.log('hasRole ADGENT:', has);
const paused = await client.readContract({ address: c, abi, functionName: 'paused' });
console.log('paused:', paused);
process.exit(0);
