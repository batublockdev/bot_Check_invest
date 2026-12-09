import { createPublicClient, http } from 'viem';
import { bsc } from 'viem/chains';

const pc = createPublicClient({ chain: bsc, transport: http('https://bsc-rpc.publicnode.com') });
const tx = '0xcbdd3ff90b3736c2886e7c013c92b0f7e0321f60d5e037b39fb71980786ea720';
const r = await pc.getTransactionReceipt({ hash: tx }).catch(() => null);
if (!r) { console.log('TX no encontrada o no minada'); process.exit(0); }
console.log('status', r.status, 'block', r.blockNumber, 'gasUsed', r.gasUsed.toString());
const SWAP_V3 = '0xc42079f94a6350d7e6235f29174924f928cc2ac818eb64fed8004e115fbcca67';
const SWAP_V2 = '0xd78ad95fa46c994b6551d0da85fc275fe613ce37657fb8d5e3d130840159d822';
const symAbi = [{ name: 'symbol', type: 'function', stateMutability: 'view', inputs: [], outputs: [{ type: 'string' }] }];
const abiV3 = [
  { name: 'token0', type: 'function', stateMutability: 'view', inputs: [], outputs: [{ type: 'address' }] },
  { name: 'token1', type: 'function', stateMutability: 'view', inputs: [], outputs: [{ type: 'address' }] },
  { name: 'fee', type: 'function', stateMutability: 'view', inputs: [], outputs: [{ type: 'uint24' }] },
];
const abiT = [{ name: 'token0', type: 'function', stateMutability: 'view', inputs: [], outputs: [{ type: 'address' }] }, { name: 'token1', type: 'function', stateMutability: 'view', inputs: [], outputs: [{ type: 'address' }] }];
for (const s of r.logs.filter((l) => l.topics[0] === SWAP_V3 || l.topics[0] === SWAP_V2)) {
  const isV3 = s.topics[0] === SWAP_V3;
  let info = '?';
  try {
    if (isV3) {
      const [t0, t1, fee] = await Promise.all([
        pc.readContract({ address: s.address, abi: abiV3, functionName: 'token0' }),
        pc.readContract({ address: s.address, abi: abiV3, functionName: 'token1' }),
        pc.readContract({ address: s.address, abi: abiV3, functionName: 'fee' }),
      ]);
      const [a, b] = await Promise.all([
        pc.readContract({ address: t0, abi: symAbi, functionName: 'symbol' }),
        pc.readContract({ address: t1, abi: symAbi, functionName: 'symbol' }),
      ]);
      info = `${a}/${b} fee=${Number(fee)}`;
    } else {
      const [t0, t1] = await Promise.all([
        pc.readContract({ address: s.address, abi: abiT, functionName: 'token0' }),
        pc.readContract({ address: s.address, abi: abiT, functionName: 'token1' }),
      ]);
      const [a, b] = await Promise.all([
        pc.readContract({ address: t0, abi: symAbi, functionName: 'symbol' }),
        pc.readContract({ address: t1, abi: symAbi, functionName: 'symbol' }),
      ]);
      info = `${a}/${b} (V2)`;
    }
  } catch {}
  console.log(isV3 ? 'V3' : 'V2', '|', s.address, '|', info);
}
const t = await pc.getTransaction({ hash: tx });
console.log('to', t.to, 'input selector', t.input.slice(0, 10));
