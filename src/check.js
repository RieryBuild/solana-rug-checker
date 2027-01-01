// solana-rug-checker core: parse a Solana mint account, score rug risk.
// Zero dependencies. Works for SPL Token and Token-2022 mints.

const B58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';

function base58Decode(str) {
  if (typeof str !== 'string' || str.length === 0) throw new Error('empty address');
  let n = 0n;
  for (const ch of str) {
    const i = B58.indexOf(ch);
    if (i === -1) throw new Error(`invalid base58 character: ${ch}`);
    n = n * 58n + BigInt(i);
  }
  let hex = n === 0n ? '' : n.toString(16);
  if (hex.length % 2) hex = '0' + hex;
  const body = hex ? Buffer.from(hex, 'hex') : Buffer.alloc(0);
  let zeros = 0;
  while (zeros < str.length && str[zeros] === '1') zeros++;
  return Buffer.concat([Buffer.alloc(zeros), body]);
}

function base58Encode(buf) {
  let zeros = 0;
  while (zeros < buf.length && buf[zeros] === 0) zeros++;
  let n = buf.length ? BigInt('0x' + (buf.toString('hex') || '0')) : 0n;
  let out = '';
  while (n > 0n) { out = B58[Number(n % 58n)] + out; n /= 58n; }
  return '1'.repeat(zeros) + out;
}

function isValidSolanaAddress(str) {
  try { return base58Decode(str).length === 32; } catch { return false; }
}

// SPL mint layout (82 bytes): mintAuthority COption<Pubkey> (4 + 32),
// supply u64 LE at 36, decimals u8 at 44, isInitialized u8 at 45,
// freezeAuthority COption<Pubkey> (4 + 32) at 46.
function parseMintAccount(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 82) throw new Error('mint account too small: not a mint?');
  const mintAuthTag = buf.readUInt32LE(0);
  const freezeAuthTag = buf.readUInt32LE(46);
  return {
    mintAuthority: mintAuthTag === 1 ? base58Encode(buf.subarray(4, 36)) : null,
    supplyRaw: buf.readBigUInt64LE(36),
    decimals: buf[44],
    isInitialized: buf[45] === 1,
    freezeAuthority: freezeAuthTag === 1 ? base58Encode(buf.subarray(50, 82)) : null,
  };
}

// Token-2022: base mint (82) + account-type byte at 165, then TLV extensions
// from 166: type u16 LE, length u16 LE, value. Types that matter for rug risk:
// 1 TransferFeeConfig, 3 MintCloseAuthority, 9 PermanentDelegate,
// 12 DefaultAccountState, 14 TransferHook, 18 ConfidentialTransferMint,
// 19 TokenMetadata pointer etc. We flag the dangerous ones by name.
// spl-token-2022 ExtensionType enum values.
const EXTENSION_NAMES = {
  1: 'TransferFeeConfig', 3: 'MintCloseAuthority', 4: 'ConfidentialTransferMint',
  6: 'DefaultAccountState', 7: 'ImmutableOwner', 9: 'NonTransferable',
  10: 'InterestBearingConfig', 12: 'PermanentDelegate',
  14: 'TransferHook', 18: 'MetadataPointer', 19: 'TokenMetadata',
  20: 'GroupPointer', 21: 'TokenGroup', 22: 'GroupMemberPointer', 23: 'TokenGroupMember',
};

function parseToken2022Extensions(buf) {
  const found = [];
  if (!Buffer.isBuffer(buf) || buf.length <= 166) return found;
  let off = 166;
  while (off + 4 <= buf.length) {
    const type = buf.readUInt16LE(off);
    const len = buf.readUInt16LE(off + 2);
    if (type === 0 && len === 0) break;
    const value = buf.subarray(off + 4, Math.min(off + 4 + len, buf.length));
    const ext = { type, name: EXTENSION_NAMES[type] || `Extension${type}`, length: len };
    // TransferFeeConfig: newer fee is the second epoch fee block; the max fee
    // and basis points sit at fixed offsets. Layout: authority(32) +
    // withdraw authority(32) + withheld u64(8) + older epoch fee(8+8+2) +
    // newer epoch fee(8+8+2). Basis points are the last u16.
    if (type === 1 && value.length >= 108) {
      ext.transferFeeBasisPoints = value.readUInt16LE(106);
    }
    // DefaultAccountState: 1 byte, 1 = initialized, 2 = frozen.
    if (type === 6 && value.length >= 1) ext.defaultState = value[0];
    found.push(ext);
    off += 4 + len;
  }
  return found;
}

function holderConcentration(largest, supplyRaw) {
  if (!supplyRaw || supplyRaw === 0n || !largest.length) return { top1Pct: 0, top10Pct: 0, holdersSampled: 0 };
  const amounts = largest.map(h => BigInt(h.amountRaw)).sort((a, b) => (b > a ? 1 : -1));
  const pct = amt => Number((amt * 10000n) / supplyRaw) / 100;
  const top10 = amounts.slice(0, 10).reduce((s, a) => s + a, 0n);
  return { top1Pct: pct(amounts[0]), top10Pct: pct(top10), holdersSampled: amounts.length };
}

function pickBestPair(pairs, mint) {
  const sol = (pairs || []).filter(p => p.chainId === 'solana' &&
    (p.baseToken?.address === mint || p.quoteToken?.address === mint));
  if (!sol.length) return null;
  return sol.sort((a, b) => (b.liquidity?.usd || 0) - (a.liquidity?.usd || 0))[0];
}

// Score 0-100. Every deduction is a named finding, never a black box.
function scoreToken({ mint, program, extensions = [], concentration, pair, nowMs = Date.now() }) {
  const findings = [];
  let score = 100;
  const hit = (points, level, text) => { score -= points; findings.push({ level, points, text }); };

  if (!mint.isInitialized) hit(50, 'danger', 'mint account is not initialized');
  if (mint.mintAuthority) hit(35, 'danger', `mint authority NOT renounced (${mint.mintAuthority}): supply can be inflated at any time`);
  else findings.push({ level: 'ok', points: 0, text: 'mint authority renounced: supply is fixed' });
  if (mint.freezeAuthority) hit(25, 'danger', `freeze authority NOT renounced (${mint.freezeAuthority}): your token account can be frozen, you may be unable to sell`);
  else findings.push({ level: 'ok', points: 0, text: 'freeze authority renounced: nobody can freeze your account' });

  for (const ext of extensions) {
    if (ext.name === 'NonTransferable') hit(60, 'danger', 'Token-2022 NonTransferable: tokens cannot be transferred or sold at all');
    else if (ext.name === 'PermanentDelegate') hit(40, 'danger', 'Token-2022 PermanentDelegate: a delegate can move tokens out of any account without approval');
    else if (ext.name === 'TransferHook') hit(20, 'caution', 'Token-2022 TransferHook: custom program runs on every transfer, it can block sells');
    else if (ext.name === 'MintCloseAuthority') hit(10, 'caution', 'Token-2022 MintCloseAuthority: mint account can be closed');
    else if (ext.name === 'TransferFeeConfig') {
      const bps = ext.transferFeeBasisPoints ?? 0;
      if (bps > 500) hit(25, 'danger', `Token-2022 transfer fee ${(bps / 100).toFixed(2)}%: heavy tax on every transfer`);
      else if (bps > 0) hit(5, 'caution', `Token-2022 transfer fee ${(bps / 100).toFixed(2)}% on every transfer`);
    } else if (ext.name === 'DefaultAccountState' && ext.defaultState === 2) {
      hit(30, 'danger', 'Token-2022 DefaultAccountState = frozen: new token accounts start frozen');
    }
  }
  if (program === 'token-2022' && !extensions.length) {
    findings.push({ level: 'ok', points: 0, text: 'Token-2022 mint with no risky extensions' });
  }

  if (!concentration) {
    findings.push({ level: 'caution', points: 0, text: 'holder concentration unavailable (public RPC rate-limits getTokenLargestAccounts, retry or pass --rpc)' });
  }
  if (concentration) {
    if (concentration.top1Pct >= 50) hit(25, 'danger', `top holder owns ${concentration.top1Pct}% of supply (note: a pool vault can be the top holder, check the address)`);
    else if (concentration.top1Pct >= 20) hit(12, 'caution', `top holder owns ${concentration.top1Pct}% of supply`);
    if (concentration.top10Pct >= 90) hit(15, 'danger', `top 10 holders own ${concentration.top10Pct}% of supply`);
    else if (concentration.top10Pct >= 70) hit(8, 'caution', `top 10 holders own ${concentration.top10Pct}% of supply`);
  }

  if (!pair) {
    hit(15, 'caution', 'no DEX pair found on DexScreener: no visible liquidity, you may not be able to sell');
  } else {
    const liq = pair.liquidity?.usd || 0;
    if (liq < 1000) hit(25, 'danger', `DEX liquidity only $${Math.round(liq)}: exit will move the price to zero`);
    else if (liq < 10000) hit(15, 'caution', `DEX liquidity $${Math.round(liq)}: thin, size your exit carefully`);
    else if (liq < 50000) hit(5, 'caution', `DEX liquidity $${Math.round(liq)}`);
    else findings.push({ level: 'ok', points: 0, text: `DEX liquidity $${Math.round(liq).toLocaleString('en-US')} on ${pair.dexId}` });
    if (pair.pairCreatedAt && nowMs - pair.pairCreatedAt < 3600_000) {
      hit(10, 'caution', 'DEX pair is under 1 hour old: highest rug window');
    }
  }

  score = Math.max(0, Math.min(100, score));
  const verdict = score >= 80 ? 'SAFE' : score >= 50 ? 'CAUTION' : 'DANGER';
  return { score, verdict, findings };
}

module.exports = { base58Decode, base58Encode, isValidSolanaAddress, parseMintAccount, parseToken2022Extensions, holderConcentration, pickBestPair, scoreToken };
