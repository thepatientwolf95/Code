// Surveillance de wallets Solana (ex. Df8 + Pnut) : alertes uniquement, aucun achat.
// Chaque transaction réussie d'un wallet suivi est lue sur la blockchain, puis résumée
// (achat, vente, échange, transfert) et envoyée en notification.
import { existsSync } from 'node:fs';

export const WSOL = 'So11111111111111111111111111111111111111112';
const LAMPORTS = 1e9;
const short = (s) => (s.length > 10 ? `${s.slice(0, 4)}…${s.slice(-4)}` : s);

// ---------- Configuration ----------

/** WATCH_WALLETS="Df8=adresse,Pnut=adresse" -> [{ label, address }] */
export function parseWallets(spec) {
  const wallets = [];
  for (const part of (spec || '').split(/[,;\n]/).map((s) => s.trim()).filter(Boolean)) {
    const [label, address] = part.includes('=') ? part.split('=').map((s) => s.trim()) : [null, part];
    if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(address || '')) {
      throw new Error(`Adresse de wallet invalide dans WATCH_WALLETS : "${part}"`);
    }
    wallets.push({ label: label || short(address), address });
  }
  if (!wallets.length) throw new Error('WATCH_WALLETS est vide : mets par ex. WATCH_WALLETS=Df8=<adresse>,Pnut=<adresse>');
  return wallets;
}

export function loadWatchConfig(env) {
  if (!env) {
    if (existsSync('.env')) process.loadEnvFile('.env');
    env = process.env;
  }
  const num = (k, d) => {
    const v = env[k];
    if (v === undefined || v === '') return d;
    const n = Number(v);
    if (!Number.isFinite(n)) throw new Error(`Config invalide: ${k}=${v}`);
    return n;
  };
  const bool = (k, d) => (env[k] === undefined || env[k] === '' ? d : /^(1|true|yes|oui)$/i.test(env[k]));
  const rpcUrl = env.RPC_URL || 'https://api.mainnet-beta.solana.com';
  return {
    wallets: parseWallets(env.WATCH_WALLETS),
    rpcUrl,
    rpcWsUrl: env.RPC_WS_URL || rpcUrl.replace(/^http/, 'ws'),
    minAlertSol: num('MIN_ALERT_SOL', 0.1),
    notifyTransfers: bool('NOTIFY_TRANSFERS', false),
    convergenceMinutes: num('CONVERGENCE_MINUTES', 60),
    telegramToken: env.TELEGRAM_BOT_TOKEN || '',
    telegramChatId: env.TELEGRAM_CHAT_ID || '',
    ntfyTopic: env.NTFY_TOPIC || '',
  };
}

// ---------- Lecture d'une transaction ----------

/**
 * Résume l'effet d'une transaction (getParsedTransaction) sur un wallet.
 * @returns {null | {kind: 'buy'|'sell'|'swap'|'token_in'|'token_out'|'sol_in'|'sol_out'|'other',
 *   sol: number, received: {mint, amount}[], sent: {mint, amount}[]}}
 */
export function analyzeTx(tx, wallet) {
  if (!tx?.meta || tx.meta.err) return null;
  const keys = tx.transaction.message.accountKeys.map((k) => String(k.pubkey ?? k));
  const i = keys.indexOf(wallet);
  let sol = i >= 0 ? (tx.meta.postBalances[i] - tx.meta.preBalances[i]) / LAMPORTS : 0;

  // Variation de chaque token détenu par le wallet (somme sur ses comptes de token)
  const deltas = new Map();
  const add = (balances, sign) => {
    for (const b of balances || []) {
      if (b.owner !== wallet) continue;
      const amt = Number(b.uiTokenAmount?.uiAmountString ?? b.uiTokenAmount?.uiAmount ?? 0) || 0;
      deltas.set(b.mint, (deltas.get(b.mint) || 0) + sign * amt);
    }
  };
  add(tx.meta.preTokenBalances, -1);
  add(tx.meta.postTokenBalances, +1);

  sol += deltas.get(WSOL) || 0; // le SOL "wrappé" compte comme du SOL
  deltas.delete(WSOL);
  const received = [];
  const sent = [];
  for (const [mint, d] of deltas) {
    if (d > 0) received.push({ mint, amount: d });
    else if (d < 0) sent.push({ mint, amount: -d });
  }
  const solOut = sol < 0;
  let kind;
  if (received.length && sent.length) kind = 'swap';
  else if (received.length) kind = solOut && -sol >= 0.001 ? 'buy' : 'token_in';
  else if (sent.length) kind = sol > 0.001 ? 'sell' : 'token_out';
  else if (sol > 0) kind = 'sol_in';
  else if (sol < 0) kind = 'sol_out';
  else kind = 'other';
  return { kind, sol, received, sent };
}

// ---------- Détection "Df8 + Pnut sur le même token" ----------

export class Convergence {
  constructor(windowMs, now = () => Date.now()) {
    this.windowMs = windowMs;
    this.now = now;
    this.buys = new Map(); // mint -> Map(label -> timestamp)
    this.alerted = new Map(); // mint -> timestamp de la dernière alerte
  }

  /** Enregistre un achat ; renvoie la liste des wallets si au moins 2 ont acheté ce token dans la fenêtre. */
  record(mint, label) {
    const t = this.now();
    for (const [m, who] of this.buys) {
      for (const [l, at] of who) if (t - at > this.windowMs) who.delete(l);
      if (!who.size) this.buys.delete(m);
    }
    const who = this.buys.get(mint) || new Map();
    who.set(label, t);
    this.buys.set(mint, who);
    if (who.size < 2) return null;
    const last = this.alerted.get(mint);
    if (last && t - last < this.windowMs) return null;
    this.alerted.set(mint, t);
    return [...who.keys()];
  }
}

// ---------- Surveillance ----------

export class WalletWatcher {
  /**
   * @param conn objet de type Connection (@solana/web3.js) : onLogs, removeOnLogsListener, getParsedTransaction
   * @param tokens objet { name(mint) -> Promise<string> }
   */
  constructor({ cfg, conn, notifier, tokens, now = () => Date.now(), retryDelayMs = 1500, rpcTimeoutMs = 15_000 }) {
    Object.assign(this, { cfg, conn, notifier, tokens, retryDelayMs, rpcTimeoutMs });
    this.convergence = new Convergence(cfg.convergenceMinutes * 60_000, now);
    this.seen = new Set();
    this.subs = [];
    this.queue = Promise.resolve(); // une seule requête RPC à la fois (limites du RPC public)
  }

  async start() {
    const { PublicKey } = await import('@solana/web3.js');
    for (const w of this.cfg.wallets) {
      const id = this.conn.onLogs(
        new PublicKey(w.address),
        (logs) => {
          if (logs.err) return; // transaction échouée
          this.queue = this.queue.then(() => this.handle(w, logs.signature)).catch((e) => console.error(e));
        },
        'confirmed',
      );
      this.subs.push(id);
    }
  }

  async stop() {
    for (const id of this.subs) await this.conn.removeOnLogsListener(id).catch(() => {});
    this.subs = [];
  }

  async #fetch(signature) {
    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        // Délai max : une requête RPC bloquée ne doit pas figer toutes les alertes suivantes
        let timer;
        const tx = await Promise.race([
          this.conn.getParsedTransaction(signature, { maxSupportedTransactionVersion: 0, commitment: 'confirmed' }),
          new Promise((_, reject) => (timer = setTimeout(() => reject(new Error('délai RPC dépassé')), this.rpcTimeoutMs))),
        ]).finally(() => clearTimeout(timer));
        if (tx) return tx;
      } catch (e) {
        if (attempt === 4) throw e;
      }
      await new Promise((r) => setTimeout(r, this.retryDelayMs * (attempt + 1)));
    }
    return null;
  }

  async handle(wallet, signature) {
    const key = `${wallet.address}:${signature}`;
    if (this.seen.has(key)) return;
    this.seen.add(key);
    if (this.seen.size > 50_000) this.seen.delete(this.seen.values().next().value);

    let tx;
    try {
      tx = await this.#fetch(signature);
    } catch (e) {
      console.error(`Lecture impossible de ${signature} : ${e.message}`);
      return;
    }
    const r = tx && analyzeTx(tx, wallet.address);
    if (!r) return;
    await this.#notify(wallet, signature, r);
  }

  async #notify(w, signature, r) {
    const { minAlertSol, notifyTransfers } = this.cfg;
    const txLink = `https://solscan.io/tx/${signature}`;
    const solAbs = Math.abs(r.sol).toFixed(3);
    const fmt = (n) => (n >= 1e6 ? `${(n / 1e6).toFixed(2)} M` : n >= 1e3 ? `${(n / 1e3).toFixed(1)} k` : n.toFixed(2));
    const tok = async (x) => `${fmt(x.amount)} ${await this.tokens.name(x.mint)}`;

    switch (r.kind) {
      case 'buy': {
        if (-r.sol < minAlertSol) return;
        const t = r.received[0];
        const name = await this.tokens.name(t.mint);
        await this.notifier.send(
          `🟢 ${w.label} ACHÈTE ${name}`,
          `${solAbs} SOL → ${fmt(t.amount)} ${name}\nToken : ${t.mint}\nTx : ${txLink}`,
          `https://dexscreener.com/solana/${t.mint}`,
        );
        const both = this.convergence.record(t.mint, w.label);
        if (both) {
          await this.notifier.send(
            `🔥 ${both.join(' + ')} sur ${name}`,
            `Les wallets ${both.join(' et ')} ont acheté le même token en moins de ${this.cfg.convergenceMinutes} min.\n${t.mint}`,
            `https://dexscreener.com/solana/${t.mint}`,
          );
        }
        return;
      }
      case 'sell': {
        if (r.sol < minAlertSol) return;
        const t = r.sent[0];
        const name = await this.tokens.name(t.mint);
        return this.notifier.send(
          `🔴 ${w.label} VEND ${name}`,
          `${fmt(t.amount)} ${name} → ${solAbs} SOL\nToken : ${t.mint}\nTx : ${txLink}`,
          `https://dexscreener.com/solana/${t.mint}`,
        );
      }
      case 'swap': {
        const from = (await Promise.all(r.sent.map(tok))).join(', ');
        const to = (await Promise.all(r.received.map(tok))).join(', ');
        return this.notifier.send(`🔄 ${w.label} échange`, `${from} → ${to}\nTx : ${txLink}`, txLink);
      }
      case 'token_in':
      case 'token_out': {
        if (!notifyTransfers) return;
        const list = (await Promise.all((r.kind === 'token_in' ? r.received : r.sent).map(tok))).join(', ');
        return this.notifier.send(
          `${r.kind === 'token_in' ? '📥' : '📤'} ${w.label} ${r.kind === 'token_in' ? 'reçoit' : 'envoie'} ${list}`,
          `Tx : ${txLink}`,
          txLink,
        );
      }
      case 'sol_in':
      case 'sol_out': {
        if (!notifyTransfers || Math.abs(r.sol) < minAlertSol) return;
        return this.notifier.send(
          `${r.kind === 'sol_in' ? '📥' : '📤'} ${w.label} ${r.kind === 'sol_in' ? 'reçoit' : 'envoie'} ${solAbs} SOL`,
          `Tx : ${txLink}`,
          txLink,
        );
      }
      default:
        return;
    }
  }
}

// ---------- Noms des tokens (DexScreener, en cache) ----------

export class TokenNames {
  constructor() {
    this.cache = new Map();
  }

  async name(mint) {
    if (this.cache.has(mint)) return this.cache.get(mint);
    let label = short(mint);
    try {
      const r = await fetch(`https://api.dexscreener.com/latest/dex/tokens/${mint}`, { signal: AbortSignal.timeout(5000) });
      const sides = ((await r.json())?.pairs || []).flatMap((p) => [p.baseToken, p.quoteToken]);
      const token = sides.find((t) => t?.address === mint);
      if (token?.symbol) label = `$${token.symbol}`;
    } catch {
      // nom indisponible : on garde l'adresse abrégée (sans mise en cache, pour réessayer plus tard)
      return label;
    }
    this.cache.set(mint, label);
    if (this.cache.size > 5000) this.cache.delete(this.cache.keys().next().value);
    return label;
  }
}
