// Programme de surveillance Df8 + Pnut : alertes sur l'activité de wallets Solana.
// Lancer avec : npm run surveillance
import { Connection } from '@solana/web3.js';
import { Notifier } from './notify.js';
import { TokenNames, WalletWatcher, loadWatchConfig } from './walletwatch.js';

const cfg = loadWatchConfig();
const notifier = new Notifier(cfg);
const conn = new Connection(cfg.rpcUrl, { commitment: 'confirmed', wsEndpoint: cfg.rpcWsUrl });
const watcher = new WalletWatcher({ cfg, conn, notifier, tokens: new TokenNames() });

const list = cfg.wallets.map((w) => `${w.label} (${w.address})`).join(', ');
console.log(`Surveillance de ${cfg.wallets.length} wallet(s) : ${list}`);
if (!cfg.telegramToken && !cfg.ntfyTopic) console.warn('Aucun canal de notification configuré (Telegram ou ntfy) : affichage console uniquement.');

await watcher.start();
await notifier.send('👀 Surveillance démarrée', cfg.wallets.map((w) => w.label).join(' + '));

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, async () => {
    await watcher.stop();
    process.exit(0);
  });
}
