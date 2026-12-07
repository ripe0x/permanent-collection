# Economic gate status

## December 7, 2026

The owner chose to leave Patron’s seller allowlist alone and keep signed O4, which requires demonstrated market withdrawal for every current allowlisted seller.

| Check | Evidence | What remains open |
| --- | --- | --- |
| O4 seller withdrawals | At Ethereum block 26,581,197, the original PunkStrategy (`0xc50673EDb3A7b94E8CAD8a7d4E0cD68864E33eDF`) owned zero Punks and had zero active listings. PunkStrategyPatch (`0x1244eaE9fa2c064453b5f605d708c0a0bfba4838`) owned and publicly listed 36 Punks. Both addresses were allowlisted. The patch has a demonstrated market withdrawal. [Listing snapshot block](https://etherscan.io/block/26581197) · [Patch withdrawal transaction](https://etherscan.io/tx/0xfa8f233afa6db63bcfc3a848ef90da423996f1654de464d4d5562ece042f3bed) | The original remains in O4’s scope. Its deployed code cannot withdraw the market credit assigned to its address. It has no listing Patron can buy at the snapshot. |
| O9 keeper operations | The December 6–7 archive covers 4:16:08 p.m. ET to 4:16:08 p.m. ET. It records 2,400 completed passes with no actionable work on the monitored collection routes and no transactions sent. The selected Ethereum event checks found no matching events in the window. [First block](https://etherscan.io/block/26573790) · [Last block](https://etherscan.io/block/26580972) | Identify the treasury-funded operator and substantiate the 0.10 ETH rolling 24-hour subsidy cap. Supply evidence that eligible due actions are attempted within 24 hours under the 30 gwei ceiling, that blocked work is recorded, and that custody and claims take priority. Show how treasury subsidies for empty restarts stop at wind-down. |

The gate remains `INCOMPLETE` with `seller_withdrawals` and `keeper_operations` as the two missing scorecards. The 22.5 ETH refill threshold deviation remains an accepted, non-blocking exception. The listing snapshot and keeper archive are retained locally under `contracts/asset-flow-receipts/`.
