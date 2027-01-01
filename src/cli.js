#!/usr/bin/env node
// solana-rug-checker: is this Solana token a rug? Check before you buy.
// Usage: node src/cli.js <mint-address> [--json] [--rpc <url>]
const { isValidSolanaAddress, parseMintAccount, parseToken2022Extensions, holderConcentration, pickBestPair, scoreToken } = require('./check');

const TOKEN_PROGRAM = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
const TOKEN_2022_PROGRAM = 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb';
const DEFAULT_RPC = 'https://api.mainnet-beta.solana.com';

async function rpc(url, method, params) {
  const res = await fetch(url, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  const data = await res.json();
  if (data.error) throw new Error(`RPC ${method}: ${data.error.message}`);
  return data.result;
}

async function checkToken(mintAddress, rpcUrl = DEFAULT_RPC) {
  if (!isValidSolanaAddress(mintAddress)) throw new Error(`not a valid Solana address: ${mintAddress}`);
  const account = await rpc(rpcUrl, 'getAccountInfo', [mintAddress, { encoding: 'base64' }]);
  if (!account.value) throw new Error('mint account not found on mainnet');
  const owner = account.value.owner;
  const program = owner === TOKEN_PROGRAM ? 'spl-token' : owner === TOKEN_2022_PROGRAM ? 'token-2022' : null;
  if (!program) throw new Error(`account owner is ${owner}, not the SPL Token or Token-2022 program: not a token mint`);
  const buf = Buffer.from(account.value.data[0], 'base64');
  const mint = parseMintAccount(buf);
  const extensions = program === 'token-2022' ? parseToken2022Extensions(buf) : [];

  let concentration = null, largest = [];
  for (let attempt = 0; attempt < 3 && !concentration; attempt++) {
    try {
      const res = await rpc(rpcUrl, 'getTokenLargestAccounts', [mintAddress]);
      largest = res.value.map(v => ({ address: v.address, amountRaw: v.amount, uiAmount: v.uiAmount }));
      concentration = holderConcentration(largest, mint.supplyRaw);
    } catch { await new Promise(r => setTimeout(r, 2000 * (attempt + 1))); }
  }

  let pair = null, symbol = null, name = null;
  try {
    const res = await fetch(`https://api.dexscreener.com/latest/dex/tokens/${mintAddress}`);
    const data = await res.json();
    pair = pickBestPair(data.pairs, mintAddress);
    if (pair) {
      const side = pair.baseToken.address === mintAddress ? pair.baseToken : pair.quoteToken;
      symbol = side.symbol; name = side.name;
    }
  } catch { /* DexScreener is best effort */ }

  const { score, verdict, findings } = scoreToken({ mint, program, extensions, concentration, pair });
  return {
    mint: mintAddress, name, symbol, program,
    decimals: mint.decimals,
    supply: Number(mint.supplyRaw) / 10 ** mint.decimals,
    mintAuthority: mint.mintAuthority, freezeAuthority: mint.freezeAuthority,
    extensions: extensions.map(e => e.name),
    concentration, largestHolders: largest.slice(0, 5),
    liquidityUsd: pair?.liquidity?.usd ?? null, dex: pair?.dexId ?? null,
    priceUsd: pair?.priceUsd ?? null, fdvUsd: pair?.fdv ?? null,
    pairCreatedAt: pair?.pairCreatedAt ? new Date(pair.pairCreatedAt).toISOString() : null,
    score, verdict, findings,
  };
}

async function main() {
  const args = process.argv.slice(2);
  const json = args.includes('--json');
  const rpcIdx = args.indexOf('--rpc');
  const rpcUrl = rpcIdx !== -1 ? args[rpcIdx + 1] : DEFAULT_RPC;
  const mintAddress = args.find(a => !a.startsWith('--') && a !== rpcUrl);
  if (!mintAddress) {
    console.error('Usage: node src/cli.js <mint-address> [--json] [--rpc <url>]');
    console.error('Example: node src/cli.js DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263');
    process.exit(2);
  }
  const r = await checkToken(mintAddress, rpcUrl);
  if (json) { console.log(JSON.stringify(r, null, 2)); return; }
  console.log(`${r.name || 'Unknown token'}${r.symbol ? ` (${r.symbol})` : ''}  ${r.mint}`);
  console.log(`program: ${r.program}  decimals: ${r.decimals}  supply: ${r.supply.toLocaleString('en-US')}`);
  if (r.priceUsd) console.log(`price: $${r.priceUsd}  liquidity: $${Math.round(r.liquidityUsd || 0).toLocaleString('en-US')} (${r.dex})  FDV: $${Math.round(r.fdvUsd || 0).toLocaleString('en-US')}`);
  if (r.concentration) console.log(`holders: top1 ${r.concentration.top1Pct}%  top10 ${r.concentration.top10Pct}% of supply`);
  console.log('');
  for (const f of r.findings) {
    const mark = f.level === 'ok' ? 'OK    ' : f.level === 'caution' ? 'WARN  ' : 'DANGER';
    console.log(`[${mark}] ${f.text}`);
  }
  console.log('');
  console.log(`VERDICT: ${r.verdict}  score ${r.score}/100`);
  if (r.verdict !== 'SAFE') console.log('Note: established stablecoins keep mint/freeze authority by design. A low score on a memecoin is the warning that matters.');
  process.exit(r.verdict === 'DANGER' ? 1 : 0);
}

if (require.main === module) main().catch(e => { console.error('error:', e.message); process.exit(2); });
module.exports = { checkToken };
