# Polygon Bridge Facet

## How it works

The Polygon Bridge Facet works by forwarding Polygon PoS Bridge specific calls to Root Chain Manager [contract](https://static.matic.network/network/mainnet/v1/index.json). Polygon Bridge provides a scaling solution which is near-instant, low-cost, and quite flexible. There is no change to the circulating supply of your token when it crosses the bridge. Tokens that leave ethereum network are locked and the same number of tokens are minted on Polygon as a pegged token (1:1).

```mermaid
graph LR;
    D{LiFiDiamond}-- DELEGATECALL -->PolygonBridgeFacet;
    PolygonBridgeFacet -- resolve predicate --> M(Root Chain Manager)
    PolygonBridgeFacet -- Approve --> P(Resolved Predicate)
    PolygonBridgeFacet -- depositFor --> M
```

The facet is configured with the Root Chain Manager address only. For ERC20 deposits it resolves the predicate that will pull the tokens from the Root Chain Manager (`typeToPredicate(tokenToType(token))`) in the same transaction as the deposit, so predicate changes made by Polygon bridge governance and tokens of other types (e.g. MintableERC20) need no redeploy. A token that is not mapped on the bridge resolves to no predicate and the call reverts with `NullAddrIsNotAValidSpender`. Native ETH deposits go through `depositEtherFor` and need no approval.

**Trust assumption:** the approval spender is chosen by Polygon bridge governance through the Root Chain Manager. A compromised or malicious governance could map a token to a predicate it controls, and the next deposit of that token would give that contract an unlimited allowance from the LiFiDiamond. Allowances are not revoked, so a predicate that governance later replaces keeps the ones it already has. The diamond holds no funds between transactions, so only stray balances are exposed, and those can already be taken in other ways.

## Public Methods

- `function startBridgeTokensViaPolygonBridge(BridgeData memory _bridgeData)`
  - Simply bridges tokens using Polygon PoS Bridge
- `function swapAndStartBridgeTokensViaPolygonBridge(BridgeData memory _bridgeData, SwapData[] calldata _swapData)`
  - Performs swap(s) before bridging tokens using Polygon PoS Bridge

## Swap Data

Some methods accept a `SwapData _swapData` parameter.

Swapping is performed by a swap specific library that expects an array of calldata to can be run on various DEXs (i.e. Uniswap) to make one or multiple swaps before performing another action.

The swap library can be found [here](../src/Libraries/LibSwap.sol).

## LiFi Data

Some methods accept a `BridgeData _bridgeData` parameter.

This parameter is strictly for analytics purposes. It's used to emit events that we can later track and index in our subgraphs and provide data on how our contracts are being used. `BridgeData` and the events we can emit can be found [here](../src/Interfaces/ILiFi.sol).

## Getting Sample Calls to interact with the Facet

In the following some sample calls are shown that allow you to retrieve a populated transaction that can be sent to our contract via your wallet.

All examples use our [/quote endpoint](https://apidocs.li.fi/reference/get_quote-1) to retrieve a quote which contains a `transactionRequest`. This request can directly be sent to your wallet to trigger the transaction.

The quote result looks like the following:

```javascript
const quoteResult = {
  id: '0x...', // quote id
  type: 'lifi', // the type of the quote (all lifi contract calls have the type "lifi")
  tool: 'polygon', // the bridge tool used for the transaction
  action: {}, // information about what is going to happen
  estimate: {}, // information about the estimated outcome of the call
  includedSteps: [], // steps that are executed by the contract as part of this transaction, e.g. a swap step and a cross step
  transactionRequest: {
    // the transaction that can be sent using a wallet
    data: '0x...',
    to: '0x...',
    value: '0x00',
    from: '{YOUR_WALLET_ADDRESS}',
    chainId: 100,
    gasLimit: '0x...',
    gasPrice: '0x...',
  },
}
```

A detailed explanation on how to use the /quote endpoint and how to trigger the transaction can be found [here](https://apidocs.li.fi/reference/how-to-transfer-tokens).

**Hint**: Don't forget to replace `{YOUR_WALLET_ADDRESS}` with your real wallet address in the examples.

### Cross Only

To get a transaction for a transfer from 20 DAI on Ethereum to DAI on Polygon you can execute the following request:

```shell
curl 'https://li.quest/v1/quote?fromChain=ETH&fromAmount=20000000000000000000&fromToken=DAI&toChain=POL&toToken=DAI&slippage=0.03&allowBridges=polygon&fromAddress={YOUR_WALLET_ADDRESS}'
```

### Swap & Cross

To get a transaction for a transfer from 10 USDT on Ethereum to DAI on Polygon you can execute the following request:

```shell
curl 'https://li.quest/v1/quote?fromChain=ETH&fromAmount=10000000&fromToken=USDT&toChain=POL&toToken=DAI&slippage=0.03&allowBridges=polygon&fromAddress={YOUR_WALLET_ADDRESS}'
```
