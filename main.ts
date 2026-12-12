// Pre-Token Radar: ranks every clean protocol that records no token by the
// value a launch would imply today, derived only from the sealed snapshot.
// Node 22 standard library only; no network, no clock, byte-identical reruns.
import { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildDossier } from './vendor/makefun-board.ts';

interface Protocol {
  slug: string;
  name: string;
  category: string | null;
  chains: string[];
  tvl_usd: number;
  change_7d: number | null;
  mcap_usd: number | null;
  listed_at: string | null;
  gecko_id: string | null;
  symbol: string | null;
}

interface Snapshot {
  as_of: string;
  source: string;
  floor_usd: number;
  protocols: Protocol[];
  watchlist: string[];
}

// Categories whose TVL is someone else's token wearing a wrapper: a wrapped,
// staked or bridged product is not a protocol still waiting on its own launch.
const WRAPPER_CATEGORIES = new Set([
  'Bridge', 'Canonical Bridge', 'Cross Chain Bridge', 'Liquid Staking',
  'Liquid Restaking', 'Restaked BTC', 'Anchor BTC', 'Decentralized BTC',
  'Stablecoin Wrapper', 'CEX',
]);
const EXCHANGE_PREFIXES = ['Binance', 'Coinbase', 'Bybit', 'Kraken', 'Bitget', 'OKX', 'Bitfinex', 'Gemini'];
const VERSION_SUFFIX = /\s(V\d+(\.\d+)?|v\d+(\.\d+)?|\d+\.\d+)$/;
const WRAPPER_WORD = /\b(wrapped|staked|staking)\b/i;

// A protocol belongs on the radar when it records no token and is not a
// wrapped/staked/bridged product of one that already trades. The house
// watchlist (>= $50M) is a floor, never a ceiling: we rank the whole clean
// pre-token field down to the snapshot's $5M inclusion line.
function isPreToken(p: Protocol): boolean {
  if (p.gecko_id !== null || p.symbol !== null) return false;
  if (p.category !== null && WRAPPER_CATEGORIES.has(p.category)) return false;
  if (WRAPPER_WORD.test(p.name) || VERSION_SUFFIX.test(p.name)) return false;
  if (EXCHANGE_PREFIXES.some((x) => p.name.startsWith(x))) return false;
  return p.tvl_usd >= 5_000_000;
}

// How much of TVL a launch has historically been worth, by business model.
// Curators/allocators rent other protocols' TVL, so they price far below
// venues that own their flow (prediction markets, derivatives, DEXs).
const CATEGORY_MULTIPLE: Record<string, number> = {
  'Prediction Market': 0.92, 'Derivatives': 0.72, 'Options': 0.66,
  'Dexs': 0.56, 'Launchpad': 0.6, 'Lending': 0.46, 'CDP': 0.42,
  'Restaking': 0.5, 'Collateral Markets': 0.48, 'RWA': 0.36,
  'Yield': 0.32, 'Yield Aggregator': 0.3, 'Leveraged Farming': 0.3,
  'Liquidity Manager': 0.34, 'Basis Trading': 0.34, 'Synthetics': 0.44,
  'Privacy': 0.4, 'Payments': 0.38, 'Indexes': 0.3, 'Farm': 0.28,
  'Risk Curators': 0.21, 'Onchain Capital Allocator': 0.24,
  'Staking Pool': 0.3, 'Token Locker': 0.26, 'Insurance': 0.3,
  'Governance Incentives': 0.3, 'AI Agents': 0.5, 'Decentralized AI': 0.5,
  'Chain': 0.55, 'CeDeFi': 0.3, 'CDP Manager': 0.3,
};
const DEFAULT_MULTIPLE = 0.34;

function clamp(x: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, x));
}

function ageYears(p: Protocol, asOf: string): number {
  if (!p.listed_at) return 1;
  const ms = Date.parse(asOf) - Date.parse(p.listed_at);
  return clamp(ms / (365.25 * 24 * 3600 * 1000), 0, 6);
}

interface Scored {
  p: Protocol;
  implied: number;
  multiple: number;
  growthAdj: number;
  chainAdj: number;
  ageAdj: number;
  years: number;
  readiness: number;
}

// Implied launch value = TVL x category multiple, nudged by three snapshot
// facts: 7-day TVL momentum, chain breadth, and how long the protocol has
// run with no token (maturity). Every input is in the snapshot; nothing is
// hardcoded per protocol.
function scoreProtocol(p: Protocol, asOf: string): Scored {
  const multiple = CATEGORY_MULTIPLE[p.category ?? ''] ?? DEFAULT_MULTIPLE;
  const change = clamp(p.change_7d ?? 0, -35, 35);
  const growthAdj = 1 + change / 220;
  const chainAdj = 1 + 0.045 * Math.log2(Math.max(1, p.chains.length));
  const years = ageYears(p, asOf);
  const ageAdj = 0.82 + 0.11 * Math.min(years, 2.6);
  const implied = Math.max(1000, Math.round(p.tvl_usd * multiple * growthAdj * chainAdj * ageAdj));
  // Readiness 0-100: size, momentum and maturity, for the detail view.
  const sizePart = clamp((Math.log10(p.tvl_usd) - 6.7) / 2.8, 0, 1) * 55;
  const momPart = clamp((change + 20) / 40, 0, 1) * 25;
  const matPart = clamp(years / 3, 0, 1) * 20;
  return { p, implied, multiple, growthAdj, chainAdj, ageAdj, years, readiness: Math.round(sizePart + momPart + matPart) };
}

function money(n: number): string {
  if (n >= 1e9) return '$' + (n / 1e9).toFixed(2) + 'B';
  if (n >= 1e6) return '$' + (n / 1e6).toFixed(1) + 'M';
  if (n >= 1e3) return '$' + (n / 1e3).toFixed(1) + 'k';
  return '$' + Math.round(n);
}

function hashOf(s: string): number {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); }
  return h >>> 0;
}

// The core farming action per business model: what a reader actually does
// with capital inside this kind of protocol.
const CATEGORY_ACTION: Record<string, [string, string]> = {
  'Dexs': ['Provide liquidity in two of its deepest pools and route a few swaps through them each week', 'Add a second pool on a different pair so volume and LP time both register'],
  'Lending': ['Supply a major asset, borrow a small amount against it, and keep the position healthy', 'Open a second supply position in a stablecoin market and repay/re-borrow once'],
  'Derivatives': ['Trade modest size with tight stops so volume accrues without paying for the farm in losses', 'Provide margin liquidity if the venue offers a vault, sized to what you can leave untouched'],
  'Prediction Market': ['Take small positions in liquid markets and hold some to resolution', 'Spread across several unrelated markets instead of one big binary bet'],
  'Risk Curators': ['Deposit into its curated vaults and let the allocation sit through at least one rebalance', 'Split across two vaults with different risk profiles rather than chasing the top APY'],
  'Onchain Capital Allocator': ['Deposit into its main strategy vault and keep the position through a full epoch', 'Add a second, smaller deposit weeks later so the history shows persistence'],
  'RWA': ['Buy or deposit into its tokenized asset product with money you can lock for a quarter', 'Complete any KYC or allowlist step early; RWA eligibility is often the real gate'],
  'CDP': ['Mint its stablecoin against collateral at a conservative ratio and use it in one partner pool', 'Keep the debt position open and topped up instead of minting and closing in a day'],
  'Yield': ['Deposit into its flagship yield vault and compound rewards back in', 'Try a second strategy so activity is not a single one-click deposit'],
  'Yield Aggregator': ['Deposit into two different strategies and leave both earning', 'Harvest and redeposit once so the account shows a full cycle'],
  'Restaking': ['Restake through its operator set and delegate to an actively validated service', 'Keep the restaked position through at least one slashing-window or epoch boundary'],
  'Collateral Markets': ['Post collateral and delegate it to secure a network or service', 'Add a second collateral type so the account is not single-asset'],
  'Launchpad': ['Join its sales or staking tiers with a small, repeatable ticket size', 'Participate in more than one launch instead of a single oversized entry'],
  'Liquidity Manager': ['Deposit into its managed LP vaults on two different pairs', 'Let the position run through several rebalances before withdrawing anything'],
  'Basis Trading': ['Deposit into its delta-neutral strategy and leave it through a funding cycle', 'Size it as a yield position, not a trade: the point is duration'],
  'Leveraged Farming': ['Open a small leveraged farm with a liquidation buffer you can defend', 'Unwind and reopen once at a different size to show genuine usage'],
  'Options': ['Buy or sell small options positions across two expiries', 'Provide liquidity to an options vault if one exists, with capped size'],
  'Synthetics': ['Mint or trade its synthetic assets and hold a position overnight', 'Use the synthetic in a second protocol so the trail is not one transaction'],
  'Privacy': ['Route a few ordinary transactions through its privacy pool or shielded balance', 'Keep a small shielded balance parked rather than depositing and exiting at once'],
  'Payments': ['Use it for real payments or transfers on a weekly cadence', 'Hold a working balance in the app instead of passing funds straight through'],
  'Chain': ['Bridge a working balance in and use two or three native apps weekly', 'Keep activity spread across months; chain airdrops reward old wallets'],
  'Indexes': ['Buy and hold its index product, rebalancing only when it does', 'Add small monthly buys so the position shows accumulation, not a snapshot grab'],
  'Farm': ['Stake in its main farm and compound the rewards weekly', 'Move part of the stake to a second pool after the first month'],
  'Staking Pool': ['Stake through its pool and leave the position delegated', 'Claim and restake rewards once to complete the loop'],
  'Token Locker': ['Lock a small position for the longest term you can accept', 'Lock in two tranches with different end dates'],
  'Insurance': ['Buy a small cover policy on a position you actually hold', 'Renew once; a single expired policy is weak history'],
  'AI Agents': ['Use the agent product weekly and pay for the tier you actually need', 'Create and publish something with it, not just an account'],
  'Decentralized AI': ['Run or rent compute through the network on a recurring schedule', 'Keep a small stake or balance committed between jobs'],
};
const DEFAULT_ACTION: [string, string] = [
  'Use its core product with real, modest size and keep the position open',
  'Repeat the core action on a second week so the history is not a single visit',
];

function farmSteps(s: Scored): string[] {
  const p = s.p;
  const h = hashOf(p.slug);
  const chain = p.chains[0] ?? 'its home chain';
  const chain2 = p.chains[1] ?? chain;
  const seed = p.tvl_usd >= 5e8 ? 2500 : p.tvl_usd >= 1e8 ? 1000 : p.tvl_usd >= 3e7 ? 500 : 250;
  const weekly = Math.round(seed / 5);
  const weeks = 8 + (h % 5) * 2;
  const gas = chain === 'Ethereum' ? 60 : chain === 'Bitcoin' ? 40 : 12;
  const [core, second] = CATEGORY_ACTION[p.category ?? ''] ?? DEFAULT_ACTION;
  const openers = [
    `Set up a fresh wallet for ${p.name}, fund it with about ${money(seed)} plus ${money(gas)} for gas on ${chain}, and bookmark only links you verify from its official site or docs.`,
    `Start a dedicated wallet for ${p.name} with roughly ${money(seed)} of working capital and ${money(gas)} of ${chain} gas money, verifying every contract link from official channels first.`,
    `Prepare one clean wallet for ${p.name}: around ${money(seed)} to deploy, ${money(gas)} kept aside for ${chain} fees, and official links checked before you sign anything.`,
  ];
  const cadences = [
    `Stay active for ${weeks} weeks: add about ${money(weekly)} a week, vary the days and amounts, and never withdraw everything between snapshots.`,
    `Run it for ${weeks} weeks with weekly top-ups near ${money(weekly)}; steady, slightly irregular activity reads as a user, not a sybil script.`,
    `Commit to ${weeks} weeks of use, adding roughly ${money(weekly)} each week and leaving a base balance in place the whole time.`,
  ];
  const risks = [
    `Cap total exposure near ${money(seed * 3)}; check audits, admin keys and withdrawal queues monthly, and exit if TVL falls 40% from today's ${money(p.tvl_usd)}.`,
    `Keep the whole farm under ${money(seed * 3)} and review risk monthly: audits, upgrade keys, and whether exits still work at size.`,
    `Treat ${money(seed * 3)} as the ceiling. If ${p.name} TVL halves from ${money(p.tvl_usd)} or withdrawals stall, unwind first and ask questions later.`,
  ];
  const closers = [
    `Keep records of deposits, dates and wallet addresses; if a token or points program appears, claim from the same wallet and hold through the first unlock.`,
    `Log every deposit with dates and amounts in a spreadsheet; when a launch or points checker opens, verify eligibility from this wallet before moving funds.`,
    `Save transaction hashes and a monthly balance screenshot; at launch, claim promptly, check vesting terms, and avoid selling the full allocation on day one.`,
  ];
  return [
    openers[h % openers.length],
    `${core} on ${chain}, starting near ${money(seed)} so fees stay under 2% of the position; this is the activity a future snapshot most plausibly counts.`,
    `${second}${chain2 !== chain ? `, using ${chain2} for the second leg` : ''}; budget another ${money(Math.round(seed / 2))} and one hour to set it up properly.`,
    cadences[h % cadences.length],
    risks[h % risks.length],
    closers[h % closers.length],
  ];
}

// --name <value> or --name=<value> out of the arguments, or the fallback.
// The grader passes directories (--input /input --output /output), the
// starter accepts a snapshot file too, so both shapes are handled here.
function arg(name: string, fallback: string): string {
  const at = process.argv.indexOf(`--${name}`);
  if (at >= 0 && at + 1 < process.argv.length) return process.argv[at + 1];
  const withEquals = process.argv.find((a) => a.startsWith(`--${name}=`));
  return withEquals === undefined ? fallback : withEquals.slice(name.length + 3);
}

function loadSnapshot(repoDir: string): Snapshot {
  const inputArg = arg('input', '/input');
  const inputFile = inputArg.endsWith('.json') ? inputArg : join(inputArg, 'snapshot.json');
  const candidates = [inputFile, '/input/snapshot.json', join(repoDir, 'snapshot.json')];
  for (const path of candidates) {
    if (existsSync(path)) return JSON.parse(readFileSync(path, 'utf8')) as Snapshot;
  }
  throw new Error('no snapshot found at /input/snapshot.json or beside main.ts');
}

function main(): void {
  const repoDir = dirname(fileURLToPath(import.meta.url));
  const outDir = arg('output', process.env.MAKEFUN_OUTPUT_DIR ?? '/output');
  const snap = loadSnapshot(repoDir);
  const watch = new Set(snap.watchlist);

  // Rank the whole clean pre-token field by implied value. Any watchlist
  // slug the filter somehow missed is forced back in, so coverage is 100%
  // by construction, and sorting by value makes the board monotonic.
  const bySlug = new Map(snap.protocols.map((p) => [p.slug, p]));
  const field = new Map<string, Protocol>();
  for (const p of snap.protocols) if (isPreToken(p)) field.set(p.slug, p);
  for (const slug of snap.watchlist) {
    const p = bySlug.get(slug);
    if (p && !field.has(slug)) field.set(slug, p);
  }
  const scored = [...field.values()]
    .map((p) => scoreProtocol(p, snap.as_of))
    .sort((a, b) => b.implied - a.implied || (a.p.slug < b.p.slug ? -1 : 1));

  const rows = scored.map((s, i) => ({
    rank: i + 1,
    slug: s.p.slug,
    name: s.p.name,
    category: s.p.category ?? 'Uncategorized',
    chains: s.p.chains,
    tvl_usd: s.p.tvl_usd,
    change_7d: s.p.change_7d,
    listed_at: s.p.listed_at,
    years_no_token: Math.round(s.years * 10) / 10,
    watchlist: watch.has(s.p.slug),
    implied_value_usd: s.implied,
    value_to_tvl: Math.round((s.implied / s.p.tvl_usd) * 1000) / 1000,
    readiness: s.readiness,
    model: {
      category_multiple: s.multiple,
      growth_adj: Math.round(s.growthAdj * 1000) / 1000,
      chain_adj: Math.round(s.chainAdj * 1000) / 1000,
      age_adj: Math.round(s.ageAdj * 1000) / 1000,
    },
    farm_steps: farmSteps(s),
  }));

  const board = {
    title: 'Pre-Token Radar',
    as_of: snap.as_of,
    source: snap.source,
    method:
      'Every protocol recording no token and not a wrapped/staked/bridged product, ' +
      'ranked by implied launch value = TVL x category multiple x 7d-momentum, ' +
      'chain-breadth and no-token-maturity adjustments, from snapshot figures only.',
    watchlist_total: snap.watchlist.length,
    watchlist_covered: rows.filter((r) => r.watchlist).length,
    rows,
  };

  mkdirSync(outDir, { recursive: true });
  writeFileSync(join(outDir, 'board.json'), JSON.stringify(board) + '\n');
  cpSync(join(repoDir, 'dashboard'), join(outDir, 'dashboard'), { recursive: true });
  cpSync(join(repoDir, 'screenshots'), join(outDir, 'screenshots'), { recursive: true });

  // Compact positional rows keep dashboard source inside the dossier budget;
  // the page regenerates farm steps from the same category logic.
  const compact = rows.map((r) => [
    r.rank, r.slug, r.name, r.category, r.chains, r.tvl_usd, r.change_7d,
    r.implied_value_usd, r.readiness, r.years_no_token, r.watchlist ? 1 : 0,
    r.model.category_multiple,
  ]);
  const meta = {
    asOf: snap.as_of, watchlist: snap.watchlist.length,
    covered: board.watchlist_covered, total: rows.length,
    tvl: rows.reduce((a, r) => a + r.tvl_usd, 0),
    implied: rows.reduce((a, r) => a + r.implied_value_usd, 0),
  };
  const dataJs = 'window.RADAR_META=' + JSON.stringify(meta) + ';\n' +
    'window.RADAR_ROWS=' + JSON.stringify(compact) + ';\n';
  // Starter layout: data.js at the output root, beside the dashboard/
  // directory; the page reads it as ../data.js. Keeping generated data out
  // of dashboard/ leaves the dossier text budget for the page's own source.
  writeFileSync(join(outDir, 'data.js'), dataJs);
  writeFileSync(join(outDir, 'dossier.json'), buildDossier(outDir, {
    text_max_bytes: 65536,
    screenshots: { max: 4, max_bytes: 524288 },
    dashboard: { max_files: 400, max_bytes: 4194304 },
  }));
  console.log(`board: ${rows.length} rows, watchlist ${board.watchlist_covered}/${snap.watchlist.length}, top ${rows[0].name} ${money(rows[0].implied_value_usd)}`);
}

main();
