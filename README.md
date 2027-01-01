# solana-rug-checker

Solana rug checker and Solana token safety checker CLI. Paste a mint address
before you buy a Solana token or memecoin and get a SAFE / CAUTION / DANGER
verdict with every deduction named: is the mint authority renounced, is the
freeze authority renounced, does the Token-2022 mint hide a permanent
delegate, transfer hook, transfer fee or non-transferable flag, how
concentrated are the largest holders, and is there real DEX liquidity to
exit into. Zero dependencies, no API key, runs on the public Solana RPC.

Most Solana rug checkers are websites you have to trust with a paste, or
sniper bots with a checker bolted on. This one is a small readable CLI: the
mint account parsing, the Token-2022 extension TLV walk and the scoring are
all in one file (`src/check.js`) you can audit in five minutes.

## Run it

```bash
git clone https://github.com/RieryBuild/solana-rug-checker
cd solana-rug-checker
node src/cli.js DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263
```

Node 18 or newer. No install step. Options: `--json` for machine output,
`--rpc <url>` to use your own Solana RPC (recommended for holder data, see
below). Exit code is 1 on a DANGER verdict, so it drops into scripts.

## Real examples (live, 1 Jan 2027)

BONK, the clean case. Both authorities renounced, real liquidity:

```text
Bonk (Bonk)  DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263
program: spl-token  decimals: 5  supply: 87,994,143,551,069.19
price: $0.000001892  liquidity: $204,618 (orca)  FDV: $168,171,748

[OK    ] mint authority renounced: supply is fixed
[OK    ] freeze authority renounced: nobody can freeze your account
[OK    ] DEX liquidity $204,618 on orca

VERDICT: SAFE  score 100/100
```

USDC, the honest case. Circle keeps both authorities by design, and the
checker says so instead of whitelisting famous tokens:

```text
USD Coin (USDC)  EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v
[DANGER] mint authority NOT renounced (BJE5MMbqXjVwjAF7oxwPYXnTXDyspzZyt4vwenNw5ruG): supply can be inflated at any time
[DANGER] freeze authority NOT renounced (7dGbd2QZcCKcTndnHcTL8q7SMVXAkp688NTQYwrRCrar): your token account can be frozen, you may be unable to sell
[OK    ] DEX liquidity $2,155,224 on raydium

VERDICT: DANGER  score 40/100
```

A Token-2022 memecoin with a hidden transfer tax. Authorities renounced,
but every transfer pays 7 percent, which a price chart never shows you:

```text
[OK    ] mint authority renounced: supply is fixed
[OK    ] freeze authority renounced: nobody can freeze your account
[DANGER] Token-2022 transfer fee 7.00%: heavy tax on every transfer

VERDICT: CAUTION  score 70/100
```

## What it checks

- **Mint authority** (35 points): if it is not renounced, supply can be
  inflated and your bag diluted at any time.
- **Freeze authority** (25 points): if it is not renounced, your token
  account can be frozen and you cannot sell. This is the Solana honeypot.
- **Token-2022 extensions**, parsed from the mint account TLV data:
  NonTransferable (cannot sell at all), PermanentDelegate (a delegate can
  move tokens out of any account), TransferHook (custom program on every
  transfer, can block sells), TransferFeeConfig (the real tax, read from
  the extension), DefaultAccountState frozen, MintCloseAuthority.
- **Holder concentration**: top 1 and top 10 holders as a share of supply
  via `getTokenLargestAccounts`. Note a pool vault is often the top
  holder, so check the address before panicking.
- **DEX liquidity** from DexScreener: deepest Solana pair, liquidity in
  USD, pair age. Under $1k of liquidity means your exit is the rug.

## Honest limits

- The public RPC rate-limits `getTokenLargestAccounts` hard. When that
  happens the tool retries, then prints that holder data is unavailable
  instead of guessing. Pass `--rpc` with your own endpoint for full data.
- A SAFE score means the mint cannot be inflated or frozen and liquidity
  exists. It does not mean the price will go up, the team is honest, or
  the liquidity is locked. LP lock and dev wallet history are not checked.
- Established stablecoins keep mint and freeze authority by design. The
  low score is still printed, because the same flags on a memecoin are
  exactly how people get rugged.

## Tests

```bash
npm test
```

9 tests: base58 roundtrip, mint account parsing with live and renounced
authorities, Token-2022 extension TLV parsing including the transfer fee
basis points, holder concentration math, best-pair selection, and the
scoring verdicts.

## License

MIT
