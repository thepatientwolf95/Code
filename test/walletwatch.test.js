import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Keypair } from '@solana/web3.js';
import { Convergence, WSOL, WalletWatcher, analyzeTx, loadWatchConfig, parseWallets } from '../src/walletwatch.js';

const addr = () => Keypair.generate().publicKey.toBase58();
const [DF8, PNUT, MINT, OTHER] = [addr(), addr(), addr(), addr()];

const bal = (owner, mint, amount) => ({ owner, mint, uiTokenAmount: { uiAmountString: String(amount) } });

/** Transaction "parsée" minimale : variation de SOL (en SOL) + soldes de tokens avant/après. */
function tx(wallet, solDelta, pre = [], post = [], err = null) {
  return {
    transaction: { message: { accountKeys: [{ pubkey: { toString: () => wallet } }, { pubkey: 'x' }] } },
    meta: { err, preBalances: [10e9, 0], postBalances: [10e9 + solDelta * 1e9, 0], preTokenBalances: pre, postTokenBalances: post },
  };
}

test('parseWallets lit les libellés et refuse les adresses invalides', () => {
  assert.deepEqual(parseWallets(`Df8=${DF8}, Pnut=${PNUT}`), [
    { label: 'Df8', address: DF8 },
    { label: 'Pnut', address: PNUT },
  ]);
  assert.throws(() => parseWallets('Df8=pas-une-adresse'), /invalide/);
  assert.throws(() => parseWallets(''), /vide/);
  assert.equal(loadWatchConfig({ WATCH_WALLETS: `Df8=${DF8}` }).rpcWsUrl, 'wss://api.mainnet-beta.solana.com');
});

test('analyzeTx reconnaît achat, vente, échange, transferts', () => {
  assert.equal(analyzeTx(tx(DF8, -0.5, [], [bal(DF8, MINT, 1000)]), DF8).kind, 'buy');
  const sell = analyzeTx(tx(DF8, 0.8, [bal(DF8, MINT, 1000)], [bal(DF8, MINT, 0)]), DF8);
  assert.equal(sell.kind, 'sell');
  assert.deepEqual(sell.sent, [{ mint: MINT, amount: 1000 }]);
  assert.equal(analyzeTx(tx(DF8, -0.000005, [bal(DF8, OTHER, 50)], [bal(DF8, MINT, 10)]), DF8).kind, 'swap');
  assert.equal(analyzeTx(tx(DF8, -0.000005, [], [bal(DF8, MINT, 10)]), DF8).kind, 'token_in');
  assert.equal(analyzeTx(tx(DF8, 2), DF8).kind, 'sol_in');
  // un achat payé en SOL wrappé compte comme du SOL
  assert.equal(analyzeTx(tx(DF8, 0, [bal(DF8, WSOL, 1)], [bal(DF8, WSOL, 0), bal(DF8, MINT, 5)]), DF8).kind, 'buy');
  // les soldes d'autres wallets sont ignorés, les tx échouées aussi
  assert.equal(analyzeTx(tx(DF8, -0.5, [], [bal(PNUT, MINT, 1000)]), DF8).kind, 'sol_out');
  assert.equal(analyzeTx(tx(DF8, -0.5, [], [], { InstructionError: [] }), DF8), null);
});

test('Convergence : alerte une seule fois quand 2 wallets achètent le même token', () => {
  const clock = { t: 0 };
  const c = new Convergence(60_000, () => clock.t);
  assert.equal(c.record(MINT, 'Df8'), null);
  clock.t = 30_000;
  assert.deepEqual(c.record(MINT, 'Pnut'), ['Df8', 'Pnut']);
  assert.equal(c.record(MINT, 'Pnut'), null); // déjà signalé
  clock.t = 200_000;
  assert.equal(c.record(OTHER, 'Df8'), null);
  assert.equal(c.record(MINT, 'Df8'), null); // l'achat de Pnut est trop ancien
});

function setup(txs, env = {}, opts = {}) {
  const cfg = loadWatchConfig({ WATCH_WALLETS: `Df8=${DF8},Pnut=${PNUT}`, ...env });
  const notes = [];
  const listeners = [];
  const conn = {
    onLogs: (pk, cb) => listeners.push([pk.toBase58(), cb]) - 1,
    removeOnLogsListener: async () => {},
    getParsedTransaction: async (sig) => (txs[sig] === 'hang' ? new Promise(() => {}) : txs[sig] ?? null),
  };
  const watcher = new WalletWatcher({
    cfg,
    conn,
    notifier: { send: async (title, body) => notes.push(`${title} | ${body}`) },
    tokens: { name: async () => '$NUT' },
    retryDelayMs: 1,
    ...opts,
  });
  const emit = (address, signature, err = null) => {
    for (const [pk, cb] of listeners) if (pk === address) cb({ signature, err });
    return watcher.queue;
  };
  return { watcher, notes, emit };
}

test('WalletWatcher : alertes achat/vente et alerte combinée Df8 + Pnut', async () => {
  const { watcher, notes, emit } = setup({
    a: tx(DF8, -1, [], [bal(DF8, MINT, 1e6)]),
    b: tx(PNUT, -2, [], [bal(PNUT, MINT, 2e6)]),
    c: tx(DF8, 1.5, [bal(DF8, MINT, 1e6)], []),
    d: tx(DF8, -0.01, [], [bal(DF8, OTHER, 5)]), // achat trop petit
    e: tx(PNUT, -3, [], [bal(PNUT, OTHER, 5)]),
  });
  await watcher.start();
  await emit(DF8, 'a');
  await emit(DF8, 'a'); // doublon ignoré
  await emit(PNUT, 'b');
  await emit(DF8, 'c');
  await emit(DF8, 'd');
  await emit(PNUT, 'e', { err: 1 }); // transaction échouée
  assert.equal(notes.length, 4, notes.join('\n'));
  assert.match(notes[0], /Df8 ACHÈTE \$NUT \| 1\.000 SOL → 1\.00 M/);
  assert.match(notes[1], /Pnut ACHÈTE/);
  assert.match(notes[2], /Df8 \+ Pnut sur \$NUT/);
  assert.match(notes[3], /Df8 VEND \$NUT \| 1\.00 M \$NUT → 1\.500 SOL/);
});

test('WalletWatcher : transferts signalés seulement si NOTIFY_TRANSFERS=true', async () => {
  const txs = { a: tx(DF8, 5), b: tx(DF8, -0.000005, [], [bal(DF8, MINT, 10)]) };
  const off = setup(txs);
  await off.watcher.start();
  await off.emit(DF8, 'a');
  await off.emit(DF8, 'b');
  assert.equal(off.notes.length, 0);

  const on = setup(txs, { NOTIFY_TRANSFERS: 'true' });
  await on.watcher.start();
  await on.emit(DF8, 'a');
  await on.emit(DF8, 'b');
  assert.deepEqual(on.notes.map((n) => n.split(' |')[0]), ['📥 Df8 reçoit 5.000 SOL', '📥 Df8 reçoit 10.00 $NUT']);
});

test('WalletWatcher : une requête RPC bloquée ne fige pas les alertes suivantes', async () => {
  const { watcher, notes, emit } = setup({ a: 'hang', b: tx(DF8, -1, [], [bal(DF8, MINT, 10)]) }, {}, { rpcTimeoutMs: 5 });
  await watcher.start();
  emit(DF8, 'a');
  await emit(DF8, 'b');
  assert.equal(notes.length, 1);
  assert.match(notes[0], /Df8 ACHÈTE/);
});
