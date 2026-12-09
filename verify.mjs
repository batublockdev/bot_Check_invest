import { createPublicClient, http, getAddress, encodeFunctionData, formatUnits } from 'viem';
import { bsc } from 'viem/chains';
const C = '0x0e6BFc5F5bE3c13e85804E80B9794D44ec2f27f7';
const BOT = '0xf43ea1700E117e9c456690514Db9C5b1405EC5E5';
const USDT = getAddress('0x55d398326f99059fF775485246999027B3197955');
// paths computed in the previous step (fee tier low-gas per asset)
const paths = [
  '0x55d398326f99059ff775485246999027b31979550001f47130d2a12b9bcbfae4f2634d864a1ee1ce3ead9c',
  '0x55d398326f99059ff775485246999027b3197955000bb81fa4a73a3f0133f0025378af00236f3abdee5d63',
  '0x55d398326f99059ff775485246999027b3197955000bb81ba42e5193dfa8b03d15dd1b86a3113bbbef8eeb',
  '0x55d398326f99059ff775485246999027b31979550001f49b8e987e6fec8cf1380c4dca7071e2c7853aeea1',
  '0x55d398326f99059ff775485246999027b31979550001f402fca66c1d1afb4e2a7884261eb00f63598a7436',
  '0x55d398326f99059ff775485246999027b31979550001f4be9d156892e55e7154bcd3cb0fea677f9d3103e1',
];
const callData = encodeFunctionData({
  abi: [{type:'function',name:'invest',stateMutability:'nonpayable',inputs:[{name:'_path',type:'bytes[]'},{name:'_v4Pools',type:'tuple[][]',components:[{type:'address'},{type:'address'},{type:'uint24'},{type:'int24'},{type:'address'}]}],outputs:[]}],
  functionName: 'invest', args: [paths, []],
});
const pc = createPublicClient({ chain: bsc, transport: http('https://bsc-dataseed.binance.org') });
try {
  const gas = await pc.transport.request({ method: 'eth_estimateGas', params: [{ from: BOT, to: C, data: callData }, 'latest'] });
  const g = BigInt(gas);
  console.log('estimateGas con paths explícitos:', g.toString(), g < 16777216n ? '✅ bajo el cap' : '❌ sigue alto');
  // eth_call sanity
  await pc.call({ account: BOT, to: C, data: callData });
  console.log('eth_call: OK, no revert');
} catch (e) {
  console.log('FAIL:', String(e?.details ?? e?.message).slice(0, 200), 'data:', String(e?.data).slice(0, 100));
}
