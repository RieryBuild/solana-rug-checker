const test = require('node:test');
const assert = require('node:assert');
const { base58Decode, base58Encode, isValidSolanaAddress, parseMintAccount, parseToken2022Extensions, holderConcentration, pickBestPair, scoreToken } = require('../src/check');

test('base58 roundtrip and address validation', () => {
  const bonk = 'DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263';
  assert.strictEqual(base58Encode(base58Decode(bonk)), bonk);
  assert.ok(isValidSolanaAddress(bonk));
  assert.ok(!isValidSolanaAddress('0OIl-not-base58'));
  assert.ok(!isValidSolanaAddress('short'));
});

function mintBuffer({ mintAuth = null, freezeAuth = null, supply = 1000000n, decimals = 6 } = {}) {
  const buf = Buffer.alloc(82);
  if (mintAuth) { buf.writeUInt32LE(1, 0); base58Decode(mintAuth).copy(buf, 4); }
  buf.writeBigUInt64LE(supply, 36);
  buf[44] = decimals; buf[45] = 1;
  if (freezeAuth) { buf.writeUInt32LE(1, 46); base58Decode(freezeAuth).copy(buf, 50); }
  return buf;
}
const SOMEONE = '9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM';

test('parseMintAccount: renounced authorities read as null', () => {
  const m = parseMintAccount(mintBuffer());
  assert.strictEqual(m.mintAuthority, null);
  assert.strictEqual(m.freezeAuthority, null);
  assert.strictEqual(m.decimals, 6);
  assert.strictEqual(m.supplyRaw, 1000000n);
});

test('parseMintAccount: live authorities are decoded', () => {
  const m = parseMintAccount(mintBuffer({ mintAuth: SOMEONE, freezeAuth: SOMEONE }));
  assert.strictEqual(m.mintAuthority, SOMEONE);
  assert.strictEqual(m.freezeAuthority, SOMEONE);
});

test('parseToken2022Extensions: permanent delegate and transfer fee', () => {
  const buf = Buffer.alloc(166 + 4 + 32 + 4 + 108);
  let off = 166;
  buf.writeUInt16LE(12, off); buf.writeUInt16LE(32, off + 2); off += 36;
  buf.writeUInt16LE(1, off); buf.writeUInt16LE(108, off + 2);
  buf.writeUInt16LE(1000, off + 4 + 106); // 10% fee
  const exts = parseToken2022Extensions(buf);
  assert.deepStrictEqual(exts.map(e => e.name), ['PermanentDelegate', 'TransferFeeConfig']);
  assert.strictEqual(exts[1].transferFeeBasisPoints, 1000);
});

test('holderConcentration: top1 and top10 percentages', () => {
  const largest = [{ amountRaw: '600' }, { amountRaw: '300' }, { amountRaw: '100' }];
  const c = holderConcentration(largest, 1000n);
  assert.strictEqual(c.top1Pct, 60);
  assert.strictEqual(c.top10Pct, 100);
});

test('pickBestPair: highest liquidity solana pair for the mint', () => {
  const pairs = [
    { chainId: 'solana', baseToken: { address: 'M' }, liquidity: { usd: 500 } },
    { chainId: 'solana', baseToken: { address: 'M' }, liquidity: { usd: 9000 } },
    { chainId: 'bsc', baseToken: { address: 'M' }, liquidity: { usd: 99999 } },
  ];
  assert.strictEqual(pickBestPair(pairs, 'M').liquidity.usd, 9000);
  assert.strictEqual(pickBestPair([], 'M'), null);
});

const cleanMint = { mintAuthority: null, freezeAuthority: null, isInitialized: true };
const deepPair = { liquidity: { usd: 500000 }, dexId: 'raydium', pairCreatedAt: Date.now() - 86400000 };

test('scoreToken: clean renounced token with deep liquidity is SAFE', () => {
  const r = scoreToken({ mint: cleanMint, program: 'spl-token', concentration: { top1Pct: 5, top10Pct: 30 }, pair: deepPair });
  assert.strictEqual(r.verdict, 'SAFE');
  assert.strictEqual(r.score, 100);
});

test('scoreToken: mint + freeze authority kept is DANGER territory', () => {
  const r = scoreToken({ mint: { ...cleanMint, mintAuthority: SOMEONE, freezeAuthority: SOMEONE }, program: 'spl-token', concentration: { top1Pct: 60, top10Pct: 95 }, pair: null });
  assert.strictEqual(r.verdict, 'DANGER');
  assert.ok(r.findings.some(f => f.text.includes('mint authority NOT renounced')));
});

test('scoreToken: non-transferable token-2022 is flagged', () => {
  const r = scoreToken({ mint: cleanMint, program: 'token-2022', extensions: [{ type: 9, name: 'NonTransferable', length: 0 }], concentration: null, pair: deepPair });
  assert.strictEqual(r.verdict, 'DANGER');
});
