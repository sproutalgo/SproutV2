// stakingChain.js — on-chain calls for the STAKING escrow (App A), wired to the
// live deployed contract. Reads selectors/ABI from the compiled ARC-56 spec so it
// can't drift from the program, exactly like utils/transactions.js does for
// crowdfund. Handles the algosdk version quirks we hit on deploy (Address objects,
// camelCase confirmation keys).
//
// Env:
//   VITE_ESCROW_APP_ID   the escrow App ID (e.g. 3761429965)
//   VITE_SPROUT_ASA_ID   the Sprout ASA ID (e.g. 3761430244)

import algosdk from 'algosdk'
import { algodClient } from './algorand'
import escrowArc56 from '../../../contracts/StakingEscrow.arc56.json'

const ESCROW_APP_ID  = Number(import.meta.env.VITE_ESCROW_APP_ID || 0)
const SPROUT_ASA_ID  = Number(import.meta.env.VITE_SPROUT_ASA_ID || 0)
const SUPPLY_BASE    = 10_000_000_000_000_000 // 10B * 1e6
const HARVEST_BUFFER = 1_000_000              // must match the contract's HARVEST_BUFFER (1 ALGO)

const CONTRACT = new algosdk.ABIContract({ name: escrowArc56.name, methods: escrowArc56.methods })
const TXN_ARG_TYPES = new Set(['pay', 'axfer', 'appl', 'keyreg', 'acfg', 'afrz'])

// ── Post-quantum fee premium ───────────────────────────────────────────────────
// A Falcon-1024 (pqsig) account pays a higher per-transaction minimum: the base fee
// (1,000 µALGO) plus a Falcon contribution of 2× the base fee = 3,000 µALGO per signed
// txn. Our flows set flat fees sized for Ed25519 (1,000, or 2,000 to cover an inner txn);
// for a PQ signer every group member it signs would be UNDERPAID → the pool rejects the
// group → waitForConfirmation polls a txid that was never accepted → "could not find the
// transaction." We add the premium to each PQ-signed txn's flat fee, baked in BEFORE
// assignGroupID (fee is part of the group hash, so it must be final before grouping).
// Ed25519 senders get premium 0 — their fees are unchanged.
const BASE_FEE = 1000
const PQ_FEE_PREMIUM = 2 * BASE_FEE   // Falcon adds 2× base ⇒ 3,000 total minimum

// Cache PQ-ness per address (only changes if the account rekeys to/from a PQ scheme).
const _pqCache = new Map()
async function isPostQuantumAccount(address) {
  if (!address) return false
  if (_pqCache.has(address)) return _pqCache.get(address)
  let isPq = false
  try {
    const info = await algodClient.accountInformation(address).do()
    const sigType = info?.['sig-type'] ?? info?.sigType ?? info?.['sigtype']
    if (typeof sigType === 'string' && sigType.toLowerCase().includes('pq')) isPq = true
    if (!isPq && (info?.['pq-scheme'] || info?.pqScheme || info?.pqsig)) isPq = true
  } catch {
    isPq = false   // can't tell → no premium; a genuine PQ miss fails loudly as "underpaid"
  }
  _pqCache.set(address, isPq)
  return isPq
}

// Suggested params with a flat fee. Pass `sender` so PQ accounts get the Falcon premium
// baked in here, before the caller groups the txns. Callers that omit `sender` keep the
// Ed25519 behavior (no premium) — safe for any non-sender-specific use.
async function getSp(fee = 1000, sender = null) {
  const sp = await algodClient.getTransactionParams().do()
  let finalFee = fee
  if (sender && await isPostQuantumAccount(sender)) {
    finalFee = fee + PQ_FEE_PREMIUM
  }
  return { ...sp, flatFee: true, fee: finalFee }
}

function method(name) {
  return CONTRACT.getMethodByName(name)
}

// appArgs = [selector, ...encoded non-txn args]. Transaction args (pay/axfer) are
// separate group members, placed immediately before the app call.
function buildAppArgs(m, nonTxnArgs) {
  const out = [m.getSelector()]
  let ai = 0
  for (const arg of m.args) {
    if (TXN_ARG_TYPES.has(String(arg.type))) continue
    out.push(arg.type.encode(nonTxnArgs[ai++]))
  }
  return out
}

function pick(obj, ...keys) {
  if (!obj) return undefined
  for (const k of keys) if (obj[k] !== undefined && obj[k] !== null) return obj[k]
  return undefined
}

// getApplicationAddress returns an Address OBJECT in newer algosdk; coerce.
function appAddr() {
  return algosdk.getApplicationAddress(ESCROW_APP_ID)
}

async function signSend(signTransactions, txns, confirmTxId) {
  // ── TEMP DIAGNOSTIC (remove after fixing the harvest fee issue) ─────────────────
  // Logs each txn's fee + group id BEFORE signing and AFTER the wallet returns the
  // signed bytes, so we can see exactly what Pera changed. Look for "[fee-debug]".
  try {
    console.log('[fee-debug] BEFORE sign:', txns.map((t, i) => ({
      i,
      type: t.type,
      fee: Number(t.fee),
      flatFee: t.flatFee,
      group: t.group ? btoa(String.fromCharCode(...t.group)) : null,
    })))
  } catch (e) { console.log('[fee-debug] before-log failed', e?.message) }

  const signed = await signTransactions(txns.map(t => algosdk.encodeUnsignedTransaction(t)))

  try {
    console.log('[fee-debug] AFTER sign:', signed.map((s, i) => {
      try {
        const d = algosdk.decodeSignedTransaction(s)
        return {
          i,
          fee: Number(d.txn.fee),
          group: d.txn.group ? btoa(String.fromCharCode(...d.txn.group)) : null,
          txid: d.txn.txID(),
          sig: d.sig ? 'sig' : (d.msig ? 'msig' : (d.lsig ? 'lsig' : 'pqsig/none')),
        }
      } catch (e) { return { i, decodeError: e?.message } }
    }))
  } catch (e) { console.log('[fee-debug] after-log failed', e?.message) }
  // ── END TEMP DIAGNOSTIC ─────────────────────────────────────────────────────────

  const sendResp = await algodClient.sendRawTransaction(signed).do()

  // Use the txid the NETWORK assigned, not a client-recomputed one. A PQ (Falcon) wallet
  // may re-fee/regroup the transaction during signing, which changes its txid; the
  // pre-sign confirmTxId we built then points at a transaction that never existed, so
  // waitForConfirmation reports "could not find the transaction" even though the real
  // (re-feed) txn confirmed on-chain — exactly the symptom seen with 1 ALGO in / 1 SPROUT
  // out but a "not found" error. sendRawTransaction's response carries the txid of what
  // the node actually accepted (PostTransactionsResponse.txid), which is authoritative for
  // every signature scheme. Fall back to confirmTxId only if the response lacks it.
  const networkTxId =
    sendResp?.txid ?? sendResp?.txId ?? sendResp?.['txId'] ?? sendResp?.['tx-id'] ?? confirmTxId

  return algosdk.waitForConfirmation(algodClient, networkTxId, 10)
}

// ─── Opt-in ───────────────────────────────────────────────────────────────────

export async function isOptedIn(address) {
  const info = await algodClient.accountInformation(address).do()
  const assets = pick(info, 'assets') || []
  return assets.some(a => Number(pick(a, 'asset-id', 'assetId')) === SPROUT_ASA_ID)
}

// Opt the user into the Sprout ASA (0-amount self transfer). Required before deposit.
export async function optInSprout({ signTransactions, address }) {
  if (await isOptedIn(address)) return false
  const sp = await getSp(1000, address)
  const txn = algosdk.makeAssetTransferTxnWithSuggestedParamsFromObject({
    sender: address, receiver: address, assetIndex: SPROUT_ASA_ID, amount: 0, suggestedParams: sp,
  })
  await signSend(signTransactions, [txn], txn.txID())
  return true
}

// ─── Deposit — [Payment -> app][deposit call], mints Sprout 1:1 ────────────────

export async function deposit({ signTransactions, address, microAlgo }) {
  // Ensure opted in first (deposit asserts it on-chain).
  await optInSprout({ signTransactions, address })

  const sp = await getSp(1000, address)
  const pay = algosdk.makePaymentTxnWithSuggestedParamsFromObject({
    sender: address, receiver: appAddr(), amount: Number(microAlgo), suggestedParams: sp,
  })
  const m = method('deposit')
  const appCall = algosdk.makeApplicationNoOpTxnFromObject({
    sender: address,
    suggestedParams: await getSp(2000, address), // covers the inner Sprout transfer (fee:0); PQ premium added for Falcon senders
    appIndex: ESCROW_APP_ID,
    appArgs: buildAppArgs(m, []),           // no non-txn args; pay is the txn arg
    foreignAssets: [SPROUT_ASA_ID],
  })
  // Group order: [payment, appCall] — payment immediately before the call.
  algosdk.assignGroupID([pay, appCall])
  return signSend(signTransactions, [pay, appCall], appCall.txID())
}

// ─── Withdraw — [AssetTransfer Sprout -> app][withdraw call], returns ALGO 1:1 ──

export async function withdraw({ signTransactions, address, microSprout }) {
  const sp = await getSp(1000, address)
  const axfer = algosdk.makeAssetTransferTxnWithSuggestedParamsFromObject({
    sender: address, receiver: appAddr(), assetIndex: SPROUT_ASA_ID,
    amount: Number(microSprout), suggestedParams: sp,
  })
  const m = method('withdraw')
  const appCall = algosdk.makeApplicationNoOpTxnFromObject({
    sender: address,
    suggestedParams: await getSp(2000, address), // covers the inner ALGO payment (fee:0); PQ premium added for Falcon senders
    appIndex: ESCROW_APP_ID,
    appArgs: buildAppArgs(m, []),
    foreignAssets: [SPROUT_ASA_ID],
  })
  algosdk.assignGroupID([axfer, appCall])
  return signSend(signTransactions, [axfer, appCall], appCall.txID())
}

// ─── Harvest — permissionless. Sweeps surplus (balance − principal − mbr − buffer)
//     to the pinned pool address. It READS the ASA holding (to compute principal)
//     but never transfers or destroys it, so it works regardless of the ASA's
//     manager. The ASA must be in foreignAssets for that balance read to resolve
//     (asset_holding_get), or the call reverts "unavailable Asset". Caller pays the
//     inner payment fee. ──────────────────────────────────────────────────────────

// Coerce a value that may be a base64 string OR a Uint8Array (algosdk differs by
// version) into a Uint8Array.
function toBytes(v) {
  if (v == null) return new Uint8Array()
  if (v instanceof Uint8Array) return v
  if (Array.isArray(v)) return Uint8Array.from(v)
  if (typeof v === 'string') {
    // base64 → bytes
    try { return Uint8Array.from(atob(v), c => c.charCodeAt(0)) } catch { /* fall through */ }
  }
  return new Uint8Array()
}

function bytesToStr(v) {
  return new TextDecoder().decode(toBytes(v))
}

// Read the pinned pool address from the app's global state (funding_pool_addr).
export async function fetchPoolAddress() {
  const appInfo = await algodClient.getApplicationByID(ESCROW_APP_ID).do()
  const gs = pick(appInfo?.params, 'global-state', 'globalState') || []
  for (const kv of gs) {
    const key = bytesToStr(pick(kv, 'key'))
    if (key === 'funding_pool_addr') {
      const raw = pick(kv.value, 'bytes')
      const bytes = toBytes(raw)
      if (bytes.length === 32) return algosdk.encodeAddress(bytes)
    }
  }
  return null
}

export async function harvest({ signTransactions, address, poolAddress }) {
  // The inner payment goes to the pinned pool address, which must be declared as
  // an available ACCOUNT resource or the call reverts "unavailable Account".
  // Prefer an explicitly-passed poolAddress (or VITE_POOL_ADDRESS); otherwise read
  // it from the contract's global state.
  const pool = poolAddress
    || import.meta.env.VITE_POOL_ADDRESS
    || await fetchPoolAddress()
  if (!pool) throw new Error('Could not determine pool address')

  // Harvest issues ONE inner payment (to the pool), so the group must carry fee for
  // 2 group members + 1 inner = 3 × base. A lone app call can't reliably hold that pooled
  // fee: Pera (and some others) re-derive the fee on a SINGLE transaction at sign time and
  // floor it, dropping the extra that the inner payment needs — the chain then rejects with
  // "group fee 0.0A too small ... for 1 inner transactions." Making harvest a 2-member group
  // with a 0-ALGO self-payment that carries the pooled fee fixes it: wallets preserve each
  // member's fee in a group, and fee pooling lets the self-pay cover the app call's inner txn.
  const m = method('harvest')
  // The fee carrier holds the WHOLE group's pooled fee so the app call can be 0. Sizing:
  //   • Ed25519: 2 group members + 1 inner = 3 × base = 3000.
  //   • PQ (Falcon): each signed member needs the 3000 Falcon minimum, so 2 signed members
  //     + 1 inner = 2×3000 + 1000 = 7000. getSp(baseFee, sender) only adds ONE premium, so
  //     add a second premium here to cover both PQ-signed members.
  const sp0base = await getSp(3000, address)      // Ed25519: 3000; PQ: 5000
  const pqExtra = Number(sp0base.fee) - 3000       // 0 for Ed25519, 2000 for PQ
  const sp0 = { ...sp0base, flatFee: true, fee: 3000 + 2 * pqExtra } // Ed25519 3000; PQ 7000
  const feeCarrier = algosdk.makePaymentTxnWithSuggestedParamsFromObject({
    sender: address, receiver: address, amount: 0, suggestedParams: sp0,
  })
  const appCall = algosdk.makeApplicationNoOpTxnFromObject({
    sender: address,
    suggestedParams: { ...sp0, flatFee: true, fee: 0 }, // fee pooled from feeCarrier
    appIndex: ESCROW_APP_ID,
    appArgs: buildAppArgs(m, []),
    foreignAssets: [SPROUT_ASA_ID],     // harvest reads the app's Sprout balance
    accounts: [pool],                   // harvest pays the pool via inner payment
  })
  algosdk.assignGroupID([feeCarrier, appCall])
  return signSend(signTransactions, [feeCarrier, appCall], appCall.txID())
}

// ─── Consensus participation — go_online / go_offline (admin) ─────────────────
// The escrow is a contract account with no private key, so it can't sign a keyreg
// itself. Registration happens through the contract: go_online issues the keyreg as
// an INNER transaction. Generate the participation keys on a node for the ESCROW
// APP ADDRESS (goal account addpartkey -a <appAddr> ...), then paste the three keys
// (base64) + the round window + key dilution here. The admin wallet signs this call.
//
// The contract validates key lengths (vote/sel = 32 bytes, state-proof = 64) and the
// round window, so a malformed key set reverts rather than registering a broken
// online state.

// Decode a base64 partkey string to bytes. goal/partkeyinfo prints these base64.
function b64KeyToBytes(b64) {
  const s = String(b64 || '').trim()
  if (!s) throw new Error('empty key')
  return Uint8Array.from(atob(s), c => c.charCodeAt(0))
}

// Mainnet GoOnlineFee (Payouts.GoOnlineFee) = 2 ALGO. Eligibility requires this fee on
// the KEYREG's OWN fee field (pooling does not count), so the contract sets the inner
// keyreg's fee to GO_ONLINE_FEE and the admin funds it via a grouped payment that tops
// the escrow up by exactly that amount — never from pooled staker principal.
const GO_ONLINE_FEE = 2_000_000

export async function goOnline({
  signTransactions, address,            // address = the ADMIN wallet (signer + fee funder)
  voteKey, selectionKey, stateProofKey, // base64 strings from the generated partkey
  voteFirst, voteLast, voteKeyDilution, // round window + dilution (numbers)
  incentiveEligible = false,            // true → pay the 2 ALGO GoOnlineFee for eligibility
}) {
  const vote = b64KeyToBytes(voteKey)
  const sel  = b64KeyToBytes(selectionKey)
  const sp   = b64KeyToBytes(stateProofKey)
  if (vote.length !== 32) throw new Error(`vote key must be 32 bytes, got ${vote.length}`)
  if (sel.length !== 32)  throw new Error(`selection key must be 32 bytes, got ${sel.length}`)
  if (sp.length !== 64)   throw new Error(`state-proof key must be 64 bytes, got ${sp.length}`)

  const eligible = incentiveEligible ? 1 : 0
  const feeAmount = eligible ? GO_ONLINE_FEE : 0
  const escrowAddr = appAddr()

  // Group member 1: the ADMIN-funded fee payment. Tops the escrow up by exactly the
  // keyreg fee, so the inner keyreg can pay GO_ONLINE_FEE without drawing on principal.
  // (A 0-amount payment for a plain registration is a harmless no-op placeholder that
  // satisfies the method's pay argument.)
  const payFee = await getSp()
  const feePay = algosdk.makePaymentTxnWithSuggestedParamsFromObject({
    sender: address, receiver: escrowAddr, amount: feeAmount, suggestedParams: payFee,
  })

  // Group member 2: the app call. The inner keyreg sets its OWN fee (GO_ONLINE_FEE when
  // eligible), which is paid from the escrow's balance — topped up by the fee payment
  // above — NOT pooled from this call. So the app call only needs its own min fee.
  const m = method('go_online')
  // go_online(fee_pay, vote_pk, sel_pk, sp_pk, vote_first, vote_last, vote_kd, incentive_eligible)
  const appArgs = buildAppArgs(m, [vote, sel, sp, BigInt(voteFirst), BigInt(voteLast), BigInt(voteKeyDilution), BigInt(eligible)])
  const appCall = algosdk.makeApplicationNoOpTxnFromObject({
    sender: address,
    suggestedParams: await getSp(1_000),
    appIndex: ESCROW_APP_ID,
    appArgs,
  })

  algosdk.assignGroupID([feePay, appCall])
  return signSend(signTransactions, [feePay, appCall], appCall.txID())
}

export async function goOffline({ signTransactions, address }) {
  // Like harvest, go_offline issues one inner txn (the keyreg), so it needs pooled fee for
  // 2 group members + 1 inner. A lone app call can be fee-floored by the wallet at sign time
  // (Pera), dropping the inner's fee. Carry the pooled fee on a 0-ALGO self-payment grouped
  // with the app call. (Admin flow; sender is the admin wallet.)
  const m = method('go_offline')
  const sp0base = await getSp(3000, address)
  const pqExtra = Number(sp0base.fee) - 3000
  const sp0 = { ...sp0base, flatFee: true, fee: 3000 + 2 * pqExtra }
  const feeCarrier = algosdk.makePaymentTxnWithSuggestedParamsFromObject({
    sender: address, receiver: address, amount: 0, suggestedParams: sp0,
  })
  const appCall = algosdk.makeApplicationNoOpTxnFromObject({
    sender: address,
    suggestedParams: { ...sp0, flatFee: true, fee: 0 }, // fee pooled from feeCarrier
    appIndex: ESCROW_APP_ID,
    appArgs: buildAppArgs(m, []),
  })
  algosdk.assignGroupID([feeCarrier, appCall])
  return signSend(signTransactions, [feeCarrier, appCall], appCall.txID())
}

// ─── Reads ──────────────────────────────────────────────────────────────────

// The caller's Sprout balance == their withdrawable principal (1 Sprout = 1 microAlgo).
export async function fetchMyPosition(address) {
  const info = await algodClient.accountInformation(address).do()
  const assets = pick(info, 'assets') || []
  let sprout = 0, optedIn = false
  for (const a of assets) {
    if (Number(pick(a, 'asset-id', 'assetId')) === SPROUT_ASA_ID) {
      sprout = Number(pick(a, 'amount')); optedIn = true
    }
  }
  return { optedIn, sproutMicro: sprout, principalMicro: sprout }
}

// Pool-wide escrow stats: total principal (ALGO staked) + harvestable surplus.
export async function fetchEscrowStats() {
  const info = await algodClient.accountInformation(appAddr()).do()
  const bal = Number(pick(info, 'amount'))
  const mbr = Number(pick(info, 'min-balance', 'minBalance'))
  const assets = pick(info, 'assets') || []
  let held = 0
  for (const a of assets) {
    if (Number(pick(a, 'asset-id', 'assetId')) === SPROUT_ASA_ID) held = Number(pick(a, 'amount'))
  }
  const principal = SUPPLY_BASE - held
  // Mirror the contract's harvest floor EXACTLY: principal + live MBR + buffer.
  // (Earlier this omitted the buffer, overstating harvestable surplus by 1 ALGO.)
  const surplus = Math.max(0, bal - principal - mbr - HARVEST_BUFFER)
  return { balanceMicro: bal, principalMicro: principal, surplusMicro: surplus, mbrMicro: mbr }
}

export const IDS = { ESCROW_APP_ID, SPROUT_ASA_ID }
