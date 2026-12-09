const RPC = 'https://bsc-dataseed.binance.org';
const tx = '0xcbdd3ff90b3736c2886e7c013c92b0f7e0321f60d5e037b39fb71980786ea720';
const raw = async (method, params) => {
  const r = await fetch(RPC, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
  return (await r.json()).result;
};
const rec = await raw('eth_getTransactionReceipt', [tx]);
console.log('status', rec.status, 'block', parseInt(rec.blockNumber), 'gasUsed', parseInt(rec.gasUsed, 16).toLocaleString());
const SWAP_V3 = '0xc42079f94a6350d7e6235f29174924f928cc2ac818eb64fed8004e115fbcca67';
const SWAP_V2 = '0xd78ad95fa46c994b6551d0da85fc275fe613ce37657fb8d5e3d130840159d822';
// USDT y BTCB direcciones
const USDT = '0x55d398326f99059ff775485246999027b3197955';
const BTCB = '0x7130d2a12b9bcbfae4f2634d864a1ee1ce3ead9c';
function ethCall(to, sig) { return raw('eth_call', [{ to, data: sig }, 'latest']); }
const sel = (s) => '0x' + Buffer.from(s).toString('hex').slice(0, 8);
for (const l of rec.logs) {
  const isV3 = l.topics[0] === SWAP_V3, isV2 = l.topics[0] === SWAP_V2;
  if (!isV3 && !isV2) continue;
  const pool = l.address.toLowerCase();
  let t0, t1, info = '?';
  try {
    t0 = (await ethCall(pool, '0x0dfe1681')).slice(-40); // token0()
    t1 = (await ethCall(pool, '0xd21220a7')).slice(-40); // token1()
    let pair = `${t0 === USDT ? 'USDT' : t0 === BTCB ? 'BTCB' : t0.slice(0, 8)}/${t1 === USDT ? 'USDT' : t1 === BTCB ? 'BTCB' : t1.slice(0, 8)}`;
    if (isV3) {
      const fee = parseInt(await ethCall(pool, '0xddca3f43'), 16); // fee()
      info = `${pair} fee=${fee}`;
    } else info = pair + ' (V2)';
  } catch { info = '(no decodificable)'; }
  // decoded amounts V3: data = amount0,amount1,sqrtP,liquidity,tick
  let amt = '';
  if (isV3 && l.data && l.data.length > 2) {
    const d = l.data.slice(2);
    const a0 = BigInt('0x' + d.slice(0, 64));
    const a1 = BigInt('0x' + d.slice(64, 128));
    amt = ` amount0=${a0.toString()} amount1=${a1.toString()}`;
  }
  console.log(isV3 ? 'V3' : 'V2', '| pool', pool, '|', info + amt);
}
