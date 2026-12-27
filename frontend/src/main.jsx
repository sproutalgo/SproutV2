import React from 'react'
import ReactDOM from 'react-dom/client'
import { WalletProvider, WalletManager, NetworkId } from '@txnlab/use-wallet-react'
import { pera } from '@perawallet/use-wallet-pera'
import { defly } from '@txnlab/use-wallet-defly'
import { lute } from '@galaxypay/use-wallet-lute'
import { inject } from '@vercel/analytics'
import App from './App'
import './index.css'

inject()

// use-wallet v5: wallet adapters are separate packages, configured as factory functions
// instead of the old `{ id: WalletId.X, options }` entries. Options that used to live in
// `options` are passed directly to each factory. The core no longer bundles the wallet
// SDKs, so @perawallet/connect, @blockshake/defly-connect and lute-connect are gone from
// package.json — the adapters bundle them. The v5 Pera/Lute adapters are what enable
// Falcon-1024 (post-quantum) signing for Quantum Account users.
//
// Network: Sprout is mainnet-only. v5 renamed v4's `resetNetwork` to `persistNetwork` and
// flipped the default — the app now starts on `defaultNetwork` on every load unless
// persistNetwork is set. We leave persistNetwork OFF (its default), which gives exactly the
// old `resetNetwork: true` behavior: always boot on mainnet, ignoring any stale persisted
// network (the cause of Lute showing TestNet before). The persistence key also changed from
// @txnlab/use-wallet:v4 to :v5, so users reconnect their wallet once after this upgrade.
const walletManager = new WalletManager({
  wallets: [
    pera({ projectId: import.meta.env.VITE_WALLETCONNECT_PROJECT_ID }),
    defly({ projectId: import.meta.env.VITE_WALLETCONNECT_PROJECT_ID }),
    lute({ siteName: 'Sprout' }),
  ],
  defaultNetwork: NetworkId.MAINNET,
})

ReactDOM.createRoot(document.getElementById('root')).render(
  <React.StrictMode>
    <WalletProvider manager={walletManager}>
      <App />
    </WalletProvider>
  </React.StrictMode>
)
