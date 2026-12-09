import { keccak256, stringToBytes } from 'viem';
const errs = [
 'BadRoute(uint256,uint256)','StockWallet_Invalid()','Address_Zero()','AmountInZero()',
 'PoolNoExiste(address,address)','NoQuoteAvailable(address,address)','NoViablePool(address,address)',
 'Permit2AllowanceInsufficient(address)','SwapReturnedNoTokens(address)','TokensEqual(address,address)',
 'InsufficientTokenBalance(address,uint256,uint256)','TokenNotReadytoSell(address)',
 'AddressToReceiveNotCorrect(address)','ErrorStopLossBps_notCorrect(address,uint256)',
 'ErrortakeProfitBps_notCorrect(address,uint256)','SafeERC20FailedOperation(address)',
 'ErrorDeposit_NotEnoughtAllowance(address,uint256)','TokenApprovalFailed(address,address)',
];
for (const e of errs) console.log(keccak256(stringToBytes(e)).slice(0,10), e);
