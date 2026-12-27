// pqFees.js — shared post-quantum (Falcon-1024) fee handling.
//
// Why this exists: a Falcon-1024 (pqsig) account pays a HIGHER minimum fee than an
// Ed25519 account. The minimum fee is a base fee plus a per-scheme contribution, and a
// Falcon-1024 signature contributes an extra 2× the base fee — so with the current
// 1,000 µALGO base fee, a Falcon-signed transaction's minimum is 3,000 µALGO. Our flows
// set flat fees sized for Ed25519 (1,000, or 2,000 to cover a pooled inner txn). For a PQ
// signer every group member it signs would be UNDERPAID, the pool rejects the whole group,
// and waitForConfirmation then reports "could not find the transaction" for a txn that was
// never accepted. Adding the premium for PQ senders (and ONLY for them) fixes that while
// leaving Ed25519 users' fees exactly as they were.
//
// IMPORTANT: apply the premium BEFORE algosdk.assignGroupID(). The fee is part of the group
// hash, so changing a txn's fee after grouping produces a group whose stored id no longer
// matches its members and the network rejects it. Always bake the final fee in first.

import algosdk from 'algosdk'
import { algodClient } from './algorand'

export const BASE_FEE = 1000
// Falcon-1024 adds 2× the base fee on top of the normal minimum.
export const PQ_FEE_PREMIUM = 2 * BASE_FEE

// Per-address cache of PQ-ness. An account's scheme only changes if it rekeys to/from a
// post-quantum authorizer (rare), so caching avoids an algod round-trip on every action.
const _pqCache = new Map()

/**
 * True when `address` is a native post-quantum (Falcon) account, i.e. its transactions
 * must pay the Falcon fee premium. Reads the account's signature scheme from algod and is
 * liberal about the field name across algod/algosdk versions. On any lookup failure it
 * returns false (no premium) — a genuinely-PQ account that slips through still fails
 * loudly as "underpaid" rather than silently overcharging Ed25519 users.
 */
export async function isPostQuantumAccount(address) {
  if (!address) return false
  if (_pqCache.has(address)) return _pqCache.get(address)
  let isPq = false
  try {
    const info = await algodClient.accountInformation(address).do()
    const sigType = info?.['sig-type'] ?? info?.sigType ?? info?.['sigtype']
    if (typeof sigType === 'string' && sigType.toLowerCase().includes('pq')) isPq = true
    if (!isPq && (info?.['pq-scheme'] || info?.pqScheme || info?.pqsig)) isPq = true
  } catch {
    isPq = false
  }
  _pqCache.set(address, isPq)
  return isPq
}

/**
 * Suggested params with a flat fee, adding the Falcon premium when `sender` is a PQ account.
 * Pass the signing address as `sender`. Omitting it keeps the Ed25519 fee (no premium) —
 * safe for any non-sender-specific use. Returns `{ ...sp, flatFee: true, fee }`.
 */
export async function getSpForSender(fee = BASE_FEE, sender = null) {
  const sp = await algodClient.getTransactionParams().do()
  let finalFee = fee
  if (sender && await isPostQuantumAccount(sender)) {
    finalFee = fee + PQ_FEE_PREMIUM
  }
  return { ...sp, flatFee: true, fee: finalFee }
}

/**
 * Add the Falcon premium to an already-built suggested-params object's flat fee when the
 * sender is a PQ account. For call sites that build `{ ...sp, flatFee:true, fee }` inline
 * rather than through getSpForSender. Returns a new params object (never mutates the input).
 */
export async function withPqFee(sp, fee, sender) {
  let finalFee = fee
  if (sender && await isPostQuantumAccount(sender)) {
    finalFee = fee + PQ_FEE_PREMIUM
  }
  return { ...sp, flatFee: true, fee: finalFee }
}
