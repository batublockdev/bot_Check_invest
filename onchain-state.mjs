import { createPublicClient, http } from 'viem';
import { bsc } from 'viem/chains';
import { readFileSync } from 'fs';

const abi = JSON.parse(readFileSync('./src/lib/StockWallet.abi.json', 'utf8'));
const pc = createPublicClient({ chain: bsc, transport: http('https://bsc-rpc.publicnode.com') });

const SYM = {
  '0x7130d2A12B9BCbFAe4f2634d864A1Ee1Ce3Ead9c': 'BTCB',
  '0x1Fa4a73a3F0133f0025378af00236f3aBDEE5D63': 'NEAR',
  '0x1Ba42e5193dfA8B03D15dd1B86a3113bbBEF8Eeb': 'ZEC',
  '0x9b8E987e6fEc8Cf1380C4dcA7071e2C7853AEEA1': 'FXIon',
  '0x02Fca66C1D1aFB4E2A7884261eB00F63598a7436': 'NVDAB',
  '0xbe9D156892E55e7154BcD3cB0FEA677F9D3103E1': 'SPCXB',
};

const contracts = [
  ['wallet3', '0x0e6BFc5F5bE3c13e85804E80B9794D44ec2f27f7'],
  ['wallet2', '0x1AAC5985D7eB3D154baC17553e366ECc2B1d66c3'],
];

for (const [label, C] of contracts) {
  console.log(`=== ${label} ${C} ===`);
  // descubrir assets por índice
  const tokens = [];
  for (let i = 0; i < 30; i++) {
    try {
      const t = await pc.readContract({ address: C, abi, functionName: 'assets', args: [i] });
      tokens.push(t);
    } catch { break; }
  }
  for (const t of tokens) {
    const sym = await pc.readContract({ address: t, abi: [{ name: 'symbol', type: 'function', stateMutability: 'view', inputs: [], outputs: [{ type: 'string' }] }], functionName: 'symbol' }).catch(() => SYM[t] ?? '?');
    const cfg = await pc.readContract({ address: C, abi, functionName: 'assetConfig', args: [t] }).catch(() => null);
    const pos = await pc.readContract({ address: C, abi, functionName: 'assetPosition', args: [t] }).catch(() => null);
    const path = await pc.readContract({ address: C, abi, functionName: 'assetPath', args: [t] }).catch(() => '0x');
    const v4buy = await pc.readContract({ address: C, abi, functionName: 'getV4Pools', args: [t] }).catch(() => null);
    const v4sell = await pc.readContract({ address: C, abi, functionName: 'getV4SellPools', args: [t] }).catch(() => null);
    const pathStr = path && path !== '0x' ? `${path.slice(0, 22)}.. len${(path.length - 2) / 2}B` : '0x(auto)';
    const fees = (x) => (x && x.length ? x.map((p) => `fee=${p.fee}(${p.tokenIn.slice(0, 6)}->${p.tokenOut.slice(0, 6)})`).join(' | ') : '[]');
    console.log(`${sym} | alloc=${cfg ? cfg[0].toString() : '-'} SL=${cfg ? cfg[1].toString() : '-'} TP=${cfg ? cfg[2].toString() : '-'} | pos=${pos ? pos.join('/') : '-'} | path=${pathStr} | v4buy: ${fees(v4buy)} | v4sell: ${fees(v4sell)}`);
  }
}
