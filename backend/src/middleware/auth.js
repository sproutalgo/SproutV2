import algosdk from 'algosdk'
import nacl from 'tweetnacl'
import crypto from 'crypto'
import { verifyCompressed as falconVerifyCompressed } from 'falcon-1024'
import { ADMIN_ADDRESS, algodClient, getCurrentRound, fetchAccountCached } from '../utils/algorand.js'

// Alias so the verification reads naturally.
const fetchAccount = fetchAccountCached

// ── Post-quantum (Falcon-1024) address derivation ──────────────────────────────
// A native PQ account's address is NOT an Ed25519 key — it is a hash of the scheme,
// a one-byte salt, and the Falcon public key:
//     address = base32( h || checksum ),  h = SHA512-256("PQA" || scheme || salt || pk)
// where `scheme` is the ASCII bytes of the scheme id ("f1" for Falcon-1024) and the
// checksum is the last 4 bytes of SHA512-256(h) — the same checksum/base32 encoding
// every Algorand address uses. We derive it ourselves and require it to equal the
// claimed sender, because verifying the Falcon signature ALONE is not enough: one
// public key can produce up to 256 different addresses (one per salt), so a valid
// keypair must not be allowed to authenticate for an address it doesn't derive. The
// salt therefore MUST come from the pqsig envelope — never assume the canonical salt.
function sha512_256(bytes) {
  return new Uint8Array(crypto.createHash('sha512-256').update(bytes).digest())
}

function pqAddressFromParts(schemeBytes, saltByte, pkBytes) {
  const prefix = new TextEncoder().encode('PQA')
  const buf = new Uint8Array(prefix.length + schemeBytes.length + 1 + pkBytes.length)
  let o = 0
  buf.set(prefix, o); o += prefix.length
  buf.set(schemeBytes, o); o += schemeBytes.length
  buf[o] = saltByte; o += 1
  buf.set(pkBytes, o)
  const pubHash = sha512_256(buf)          // 32-byte address public-hash
  // algosdk.encodeAddress appends the standard 4-byte checksum and base32-encodes,
  // exactly as for an Ed25519 address — the 32-byte input is the only thing that
  // differs between account types.
  return algosdk.encodeAddress(pubHash)
}

// Coerce a msgpack-decoded field (Uint8Array | Buffer | number[]) to a Uint8Array.
function toU8(v) {
  if (v == null) return null
  if (v instanceof Uint8Array) return v
  if (Array.isArray(v)) return Uint8Array.from(v)
  if (v.buffer) return new Uint8Array(v.buffer, v.byteOffset ?? 0, v.byteLength ?? v.length)
  return null
}

// True when the raw signed-txn msgpack carries a top-level `pqsig` (a native
// post-quantum account). Used only to pick the PQ branch when the typed decoder
// (which drops pqsig) has left neither stxn.sig nor stxn.msig. Never throws.
function hasPqsig(signedBytes) {
  try {
    const raw = algosdk.msgpackRawDecode(signedBytes)
    return raw instanceof Map ? raw.has('pqsig') : Object.prototype.hasOwnProperty.call(raw, 'pqsig')
  } catch {
    return false
  }
}

/**
 * Verify a dummy auth transaction signed by an Algorand wallet.
 *
 * The frontend builds a 0-ALGO self-payment with:
 *   note      = "algolaunch-auth:<resource>:<firstValid>"
 *   lastValid = firstValid + 1  (2-round window ~6 seconds)
 *   rekeyTo   = undefined / zero
 *
 * We verify (using algosdk v3 field names):
 *   1. Ed25519 signature via tweetnacl against "TX" + msgpack bytes
 *   2. rekeyTo is absent or zero address
 *   3. sender == receiver (self-payment)
 *   4. amount == 0
 *   5. note matches expected challenge string
 *   6. currentRound <= lastValid (within validity window)
 */
export async function verifyAuthTransaction({ address, signedTxnB64, firstValid, resource }) {
  try {
    // Decode base64 → Uint8Array
    const sigBin  = atob(signedTxnB64)
    const sigBytes = new Uint8Array(sigBin.length)
    for (let i = 0; i < sigBin.length; i++) sigBytes[i] = sigBin.charCodeAt(i)

    const stxn = algosdk.decodeSignedTransaction(sigBytes)
    const txn  = stxn.txn  // algosdk v3 Transaction instance

    // 1. Verify the signature. Algorand signs "TX" || msgpack(txn); txn.toByte() gives
    //    the msgpack bytes. The signing KEY is NOT always the sender's own key:
    //      • plain account  → signed by the sender's key (stxn.sig vs sender.publicKey)
    //      • REKEYED account → signed by the account's auth-addr key, which differs from
    //        the sender. Verifying against sender.publicKey wrongly rejects these — the
    //        cause of "signature invalid" for users who have rekeyed their wallet.
    //      • MULTISIG        → signature lives in stxn.msig, not stxn.sig.
    //    We handle all three, and log the specific reason so failures are diagnosable.
    const TX_TAG   = new TextEncoder().encode('TX')
    const rawTxn   = txn.toByte()
    const toVerify = new Uint8Array(TX_TAG.length + rawTxn.length)
    toVerify.set(TX_TAG, 0)
    toVerify.set(rawTxn, TX_TAG.length)

    const senderAddrEarly = algosdk.encodeAddress(txn.sender.publicKey)

    if (stxn.sig) {
      // Single-signature. The signer's key is the account's auth-addr if rekeyed, else
      // the sender's own key. Fetch the on-chain auth-addr and verify against it.
      const sig = stxn.sig
      if (sig.length !== 64) {
        return { ok: false, reason: 'Malformed signature (wrong length)' }
      }

      let signerPubKey = txn.sender.publicKey
      let authAddr = null
      try {
        const acct = await fetchAccount(senderAddrEarly)
        // The auth-addr (set when an account is rekeyed) comes back under different keys
        // depending on the provider / algosdk version: 'auth-addr' (algod REST JSON),
        // 'authAddr' (camelCase), or 'auth-address'. Normalize across all of them.
        const raw = acct?.['auth-addr'] ?? acct?.authAddr ?? acct?.['auth-address'] ?? null
        // The value may already be a string address, OR an Address instance / byte array
        // (algosdk-decoded). Coerce to a string address.
        if (raw) {
          if (typeof raw === 'string') authAddr = raw
          else if (raw.publicKey) authAddr = algosdk.encodeAddress(raw.publicKey)
          else if (raw instanceof Uint8Array && raw.length === 32) authAddr = algosdk.encodeAddress(raw)
          else authAddr = String(raw)
        }
        if (authAddr) signerPubKey = algosdk.decodeAddress(authAddr).publicKey
      } catch (e) {
        console.warn(`[auth] auth-addr lookup failed for ${senderAddrEarly}: ${e.message}`)
        // Fall back to the sender key — a non-rekeyed account still verifies correctly.
      }

      let valid = nacl.sign.detached.verify(toVerify, sig, signerPubKey)
      // If verification against the auth-addr fails, try the sender's own key too (in case
      // the lookup was stale or the account un-rekeyed since) — belt and suspenders.
      if (!valid && authAddr) {
        valid = nacl.sign.detached.verify(toVerify, sig, txn.sender.publicKey)
      }
      if (!valid) {
        console.warn(`[auth] sig invalid for ${senderAddrEarly} — authAddr=${authAddr || '(none found)'}`)
        return { ok: false, reason: 'Transaction signature invalid' }
      }
    } else if (stxn.msig) {
      // Multisig: verify that a threshold of the listed subsignatures are valid over the
      // transaction bytes. Reconstruct the multisig address and confirm it matches the
      // sender (so the msig actually controls the account), then count valid subsigs.
      const msig = stxn.msig
      const version = Number(msig.v ?? msig.version)
      const threshold = Number(msig.thr ?? msig.threshold)
      const subsigs = msig.subsig ?? msig.subsigs ?? []
      const pks = subsigs.map(s => s.pk ?? s.pubkey)
      try {
        const mparams = { version, threshold, addrs: pks.map(pk => algosdk.encodeAddress(pk)) }
        const msigAddr = algosdk.multisigAddress(mparams)
        // The controlling address is the auth-addr if rekeyed, else the sender.
        let controller = senderAddrEarly
        try {
          const acct = await fetchAccount(senderAddrEarly)
          const authAddr = acct?.['auth-addr'] ?? acct?.authAddr
          if (authAddr) controller = authAddr
        } catch { /* fall back to sender */ }
        if (msigAddr !== controller) {
          return { ok: false, reason: 'Multisig address does not control the account' }
        }
      } catch (e) {
        return { ok: false, reason: `Multisig verification error: ${e.message}` }
      }
      let validCount = 0
      for (const s of subsigs) {
        const subSig = s.s ?? s.sig
        const pk = s.pk ?? s.pubkey
        if (subSig && subSig.length === 64 && nacl.sign.detached.verify(toVerify, subSig, pk)) {
          validCount++
        }
      }
      if (validCount < threshold) {
        console.warn(`[auth] multisig threshold not met for ${senderAddrEarly}: ${validCount}/${threshold}`)
        return { ok: false, reason: 'Multisig signature threshold not met' }
      }
    } else if (hasPqsig(sigBytes)) {
      // ── Post-quantum (native Falcon-1024) account ──────────────────────────────
      // algosdk's typed decodeSignedTransaction (v3.5.2) models only sig/msig/lsig and
      // SILENTLY DROPS the pqsig field, so stxn.sig and stxn.msig are both absent here.
      // We re-decode the RAW signed-txn msgpack to pull out the pqsig envelope ourselves.
      // On the wire pqsig is a map with: sch (scheme id, "f1" = Falcon-1024), slt (1-byte
      // salt), pk (~1793-byte Falcon public key), sig (~1.2 KB compressed signature).
      const raw = algosdk.msgpackRawDecode(sigBytes)
      const pq = raw instanceof Map ? raw.get('pqsig') : raw.pqsig
      const pqGet = (k) => (pq instanceof Map ? pq.get(k) : pq?.[k])

      const schRaw = pqGet('sch')
      const sltRaw = pqGet('slt')
      const pkRaw  = toU8(pqGet('pk'))
      const sigRaw = toU8(pqGet('sig'))

      // Scheme: only Falcon-1024 ("f1") is enabled on mainnet. Reject anything else.
      const schemeBytes = toU8(schRaw) ?? (typeof schRaw === 'string' ? new TextEncoder().encode(schRaw) : null)
      const schemeStr = schemeBytes ? new TextDecoder().decode(schemeBytes) : ''
      if (schemeStr !== 'f1') {
        return { ok: false, reason: `Unsupported post-quantum scheme "${schemeStr}" (only Falcon-1024 "f1" is supported)` }
      }
      if (!pkRaw || !sigRaw) {
        return { ok: false, reason: 'Malformed pqsig (missing public key or signature)' }
      }
      // Salt is a single byte; msgpack may hand it back as a number or a 1-byte buffer.
      let saltByte
      if (typeof sltRaw === 'number') saltByte = sltRaw & 0xff
      else { const s = toU8(sltRaw); saltByte = (s && s.length >= 1) ? s[0] : 0 }

      // 1) The pqsig's public key must actually derive the claimed sender address. One
      //    Falcon key can map to up to 256 addresses (one per salt), so verifying the
      //    signature alone would let any valid keypair impersonate a PQ address — we
      //    recompute address = SHA512-256("PQA" || "f1" || salt || pk) from the pqsig's
      //    OWN salt (never the canonical salt) and require it to equal senderAddrEarly.
      let derivedAddr
      try {
        derivedAddr = pqAddressFromParts(schemeBytes, saltByte, pkRaw)
      } catch (e) {
        return { ok: false, reason: `PQ address derivation failed: ${e.message}` }
      }
      if (derivedAddr !== senderAddrEarly) {
        console.warn(`[auth] pqsig pk/salt does not derive sender: derived=${derivedAddr} sender=${senderAddrEarly}`)
        return { ok: false, reason: 'Post-quantum public key does not match sender address' }
      }

      // 2) Verify the Falcon signature over the SAME bytes every scheme signs:
      //    "TX" || msgpack(txn) (= toVerify, already built above). falcon-1024's
      //    verifyCompressed THROWS on an invalid/malformed signature rather than
      //    returning false, so treat any throw as a failed verification.
      let pqValid = false
      try {
        pqValid = falconVerifyCompressed(pkRaw, sigRaw, toVerify) === true
      } catch (e) {
        console.warn(`[auth] Falcon verify threw for ${senderAddrEarly}: ${e.message}`)
        pqValid = false
      }
      if (!pqValid) {
        return { ok: false, reason: 'Post-quantum (Falcon) signature invalid' }
      }
    } else {
      // Logic-sig or no signature — not supported for wallet auth.
      return { ok: false, reason: 'Unsupported signature type (expected single, multisig, or post-quantum)' }
    }

    // 2. rekeyTo must be absent or zero (prevent rekeying via auth txn)
    if (txn.rekeyTo) {
      const zeroAddr  = algosdk.encodeAddress(new Uint8Array(32))
      const rekeyAddr = algosdk.encodeAddress(txn.rekeyTo.publicKey)
      if (rekeyAddr !== zeroAddr) {
        return { ok: false, reason: 'rekeyTo must be zero address' }
      }
    }

    // 3. sender == receiver and amount == 0
    //    algosdk v3: PaymentTransaction has sender on txn and receiver in txn.payment
    const senderAddr   = algosdk.encodeAddress(txn.sender.publicKey)
    const paymentFields = txn.payment  // PaymentTransactionFields
    if (!paymentFields) {
      return { ok: false, reason: 'Transaction is not a payment transaction' }
    }
    const receiverAddr = algosdk.encodeAddress(paymentFields.receiver.publicKey)
    if (senderAddr !== address) {
      return { ok: false, reason: `Sender mismatch: got ${senderAddr}, expected ${address}` }
    }
    if (senderAddr !== receiverAddr) {
      return { ok: false, reason: 'Transaction must be a self-payment (sender == receiver)' }
    }
    if (Number(paymentFields.amount) !== 0) {
      return { ok: false, reason: 'Transaction amount must be 0' }
    }

    // 4. Note matches expected challenge
    const noteText     = txn.note ? new TextDecoder().decode(txn.note) : ''
    const expectedNote = `algolaunch-auth:${resource}:${firstValid}`
    if (noteText !== expectedNote) {
      return { ok: false, reason: `Note mismatch. Got: "${noteText}", expected: "${expectedNote}"` }
    }

    // 5. Within validity window. Use the cached round (not a per-request status() call,
    // which previously hammered the node on every authenticated request).
    const currentRound = await getCurrentRound()
    const lastValid    = Number(txn.lastValid)
    if (currentRound > lastValid) {
      return { ok: false, reason: `Auth transaction expired (current: ${currentRound}, lastValid: ${lastValid})` }
    }

    return { ok: true }
  } catch (e) {
    console.error('[auth] verifyAuthTransaction error:', e.message)
    return { ok: false, reason: e.message || 'Verification error' }
  }
}

/**
 * Build the canonical resource string used in the auth challenge note.
 * Must match exactly what the frontend produces in signAuthChallenge.
 *
 * Frontend:  path.replace(/^\//, '')          e.g. "projects/123/status"
 * Backend:  `projects${req.path}`.replace trailing slash
 *
 * Canonical form: "projects" + path-without-leading-slash, no trailing slash.
 * Examples:
 *   POST /api/projects           → "projects"
 *   PATCH /api/projects/123/status → "projects/123/status"
 *   POST /api/projects/admin/all   → "projects/admin/all"
 */
export function buildResourcePath(reqPath) {
  return (`projects${reqPath}`).replace(/\/$/, '')
}

/**
 * Resource path for ANY router mount, matching the frontend's
 * `path.replace(/^\//, '')`. Derives the resource from the full mounted URL
 * minus the leading "/api/", so:
 *   /api/projects/123/status  → "projects/123/status"
 *   /api/directory/submit     → "directory/submit"
 * Use this for routers other than the legacy projects router.
 */
export function buildResourcePathFromReq(req) {
  return (`${req.baseUrl}${req.path}`).replace(/^\/api\//, '').replace(/\/$/, '')
}
export function requireSignature(req, res, next) {
  const address      = req.headers['x-algo-address']
  const signedTxnB64 = req.headers['x-algo-signed-txn']
  const firstValid   = req.headers['x-algo-first-valid']

  if (!address || !signedTxnB64 || !firstValid) {
    return res.status(401).json({
      error: 'Missing auth headers (x-algo-address, x-algo-signed-txn, x-algo-first-valid)',
    })
  }

  const resource = buildResourcePath(req.path)

  verifyAuthTransaction({ address, signedTxnB64, firstValid: Number(firstValid), resource })
    .then(result => {
      if (!result.ok) {
        return res.status(401).json({ error: `Auth failed: ${result.reason}` })
      }
      req.verifiedAddress = address
      next()
    })
    .catch(e => res.status(500).json({ error: e.message || 'Auth verification error' }))
}

/**
 * requireAdmin: verify signature AND address is the admin.
 */
export function requireAdmin(req, res, next) {
  requireSignature(req, res, () => {
    if (!ADMIN_ADDRESS) {
      return res.status(500).json({ error: 'ADMIN_ADDRESS not configured on server' })
    }
    if (req.verifiedAddress !== ADMIN_ADDRESS) {
      return res.status(403).json({ error: 'Not the admin address' })
    }
    next()
  })
}

/**
 * Generic signature middleware for routers other than the legacy projects router.
 * Identical to requireSignature but derives the resource from the full mounted
 * URL (via buildResourcePathFromReq) so it works under any mount, e.g. /directory.
 */
export function requireSignatureGeneric(req, res, next) {
  const address      = req.headers['x-algo-address']
  const signedTxnB64 = req.headers['x-algo-signed-txn']
  const firstValid   = req.headers['x-algo-first-valid']

  if (!address || !signedTxnB64 || !firstValid) {
    return res.status(401).json({
      error: 'Missing auth headers (x-algo-address, x-algo-signed-txn, x-algo-first-valid)',
    })
  }

  const resource = buildResourcePathFromReq(req)

  verifyAuthTransaction({ address, signedTxnB64, firstValid: Number(firstValid), resource })
    .then(result => {
      if (!result.ok) {
        return res.status(401).json({ error: `Auth failed: ${result.reason}` })
      }
      req.verifiedAddress = address
      next()
    })
    .catch(e => res.status(500).json({ error: e.message || 'Auth verification error' }))
}

/**
 * Generic admin middleware (generic signature + admin-address check).
 */
export function requireAdminGeneric(req, res, next) {
  requireSignatureGeneric(req, res, () => {
    if (!ADMIN_ADDRESS) {
      return res.status(500).json({ error: 'ADMIN_ADDRESS not configured on server' })
    }
    if (req.verifiedAddress !== ADMIN_ADDRESS) {
      return res.status(403).json({ error: 'Not the admin address' })
    }
    next()
  })
}