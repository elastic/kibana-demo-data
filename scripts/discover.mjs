#!/usr/bin/env node
/*
 * Seeds the "discover" demo dataset:
 *  - a plain log index (classic / ad hoc classic / field statistics / ES|QL /
 *    ES|QL group-by / patterns / change point tabs)
 *  - a TSDB metrics index (ES|QL "Metrics Experience" tab)
 *  - an ES|QL view over the logs index ("ES|QL View" tab)
 *  - an ES|QL Data Federation dataset over a public S3 bucket ("Data
 *    Sources" tab)
 *  - four demo spaces, one per solution type (classic / oblt / security / es)
 *  - a rich, 11-tab Discover session created in every space, plus a
 *    dashboard embedding that session
 *  - two more dashboards per space: an "Embeddables Showcase" (Lens charts,
 *    ES|QL charts, Discover, aiops, controls, links, image, Vega, custom
 *    content, change point grid) and an "Edge Cases"
 *    dashboard (errors, missing references, no data, odd sizes/markup, ...)
 *  - in the oblt space, an "Observability Embeddables" dashboard (ML,
 *    Synthetics, SLOs, APM service map) with an ML job, Synthetics monitors + pings and SLOs
 *
 * Every tab and the dashboard store an explicit time_range, so they show
 * data regardless of the viewer's own default time range - as long as
 * Discover is opened reasonably soon after this script runs.
 *
 * Uses only Node built-ins (Node 18+). Run from a Kibana checkout to seed
 * traces via synthtrace, or pass --skip-traces to skip that step.
 */

import { parseArgs } from 'node:util';
import { existsSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';

const { values } = parseArgs({
  options: {
    'es-url': { type: 'string' },
    'kibana-url': { type: 'string' },
    username: { type: 'string' },
    password: { type: 'string' },
    'dev-prefix': { type: 'string' },
    'skip-traces': { type: 'boolean', default: false },
    help: { type: 'boolean', short: 'h', default: false },
  },
});

if (values.help) {
  console.log(`Usage: node discover.mjs [options]

Options (flags override environment variables):
  --es-url URL       KIBANA_DEMO_ES_URL      (http://localhost:9200)
  --kibana-url URL   KIBANA_DEMO_KIBANA_URL  (http://localhost:5601)
  --username USER    KIBANA_DEMO_USERNAME    (elastic)
  --password PASS   KIBANA_DEMO_PASSWORD    (changeme)
  --dev-prefix PATH KIBANA_DEMO_DEV_PREFIX  (auto-detected if unset)
  --skip-traces      Skip synthtrace (otherwise run from a Kibana checkout)
  -h, --help        Show this help

Environment variables are inherited when using discover.sh as well.`);
  process.exit(0);
}

const USERNAME = values.username ?? (process.env.KIBANA_DEMO_USERNAME || 'elastic');
const PASSWORD = values.password ?? (process.env.KIBANA_DEMO_PASSWORD || 'changeme');
const ES_URL = validateServiceUrl((values['es-url'] ?? (process.env.KIBANA_DEMO_ES_URL || 'http://localhost:9200')), 'Elasticsearch');
const KIBANA_URL = validateServiceUrl((values['kibana-url'] ?? (process.env.KIBANA_DEMO_KIBANA_URL || 'http://localhost:5601')), 'Kibana');
let DEV_PREFIX = values['dev-prefix'] ?? process.env.KIBANA_DEMO_DEV_PREFIX ?? '';

const AUTH_HEADER = 'Basic ' + Buffer.from(`${USERNAME}:${PASSWORD}`).toString('base64');

const LOGS_INDEX = 'demo-discover-logs';
const METRICS_INDEX = 'demo-discover-metrics';
const TRACES_INDEX_PATTERN = 'traces-apm*';
const ESQL_VIEW = 'demo_discover_view';

// ES|QL Data Federation: a public, unauthenticated S3 dataset (AWS Open Data
// Bitcoin blockchain) for the "Data Sources" tab.
const FEDERATION_DATA_SOURCE = 'aws_open_data_us_east_2';
const FEDERATION_DATASET = 'btc_blocks';

// All of this run's generated data (logs, metrics, traces) lives within this
// many hours of "now". Tabs/dashboards store a relative time_range of this
// same width so they reliably show data regardless of the viewer's own
// default time range - as long as Discover is opened reasonably soon after
// this script runs (the same assumption the rest of this repo's synthtrace
// scenarios make).
const RECENT_DATA_WINDOW_HOURS = 9;
const RECENT_TIME_RANGE = { from: `now-${RECENT_DATA_WINDOW_HOURS}h`, to: 'now' };
const LOG_BUCKET_COUNT = 100;
const LOG_BUCKET_INTERVAL_MS = 5 * 60 * 1000;
const LOGS_END = Math.floor(Date.now() / LOG_BUCKET_INTERVAL_MS) * LOG_BUCKET_INTERVAL_MS;
const LOGS_START = LOGS_END - LOG_BUCKET_COUNT * LOG_BUCKET_INTERVAL_MS;
const LOGS_TIME_RANGE = { from: new Date(LOGS_START).toISOString(), to: new Date(LOGS_END).toISOString() };
// The federated dataset is real historical data (Jan 2009), unrelated to
// "now", so it needs its own fixed time range.
const FEDERATION_TIME_RANGE = { from: '2009-01-01', to: '2009-02-01' };

const SPACES = [
  { id: 'demo-classic', name: 'Demo Classic', solution: 'classic' },
  { id: 'demo-o11y', name: 'Demo Observability', solution: 'oblt' },
  { id: 'demo-security', name: 'Demo Security', solution: 'security' },
  { id: 'demo-search', name: 'Demo Search', solution: 'es' },
];

function log(message) {
  console.log(`[${new Date().toISOString()}][discover] - ${message}`);
}

function validateServiceUrl(value, service) {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`${service} URL must be an absolute HTTP(S) URL.`);
  }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new Error(`${service} URL must use HTTP(S) without credentials, query, or fragment. Use the username/password options instead.`);
  }
  return url.href.replace(/\/$/, '');
}

// API requests must stay on the configured endpoint. In particular, never
// replay a write body at a redirect destination or downgrade HTTPS to HTTP.
function apiFetch(url, options = {}) {
  return fetch(url, { ...options, redirect: 'error' });
}

async function waitForServices() {
  log('Waiting for Elasticsearch to be online...');
  await waitUntilReady(ES_URL);
  log('Waiting for Kibana to be online...');
  await waitUntilReady(() => `${KIBANA_URL}${DEV_PREFIX}/api/status`, async () => {
    if (DEV_PREFIX || values['dev-prefix'] !== undefined || process.env.KIBANA_DEMO_DEV_PREFIX !== undefined) return;
    const response = await fetch(KIBANA_URL, {
      headers: { Authorization: AUTH_HEADER },
      redirect: 'manual',
    });
    const location = response.headers.get('location');
    await response.body?.cancel();
    if (location) {
      const redirect = new URL(location, KIBANA_URL).href;
      if (redirect.startsWith(`${KIBANA_URL}/`)) {
        const candidatePrefix = redirect.slice(KIBANA_URL.length).replace(/\/$/, '');
        const statusResponse = await fetch(`${KIBANA_URL}${candidatePrefix}/api/status`, {
          headers: { Authorization: AUTH_HEADER },
          redirect: 'manual',
        });
        await statusResponse.body?.cancel();
        if (statusResponse.status === 200) DEV_PREFIX = candidatePrefix;
      }
    }
  });
}

async function waitUntilReady(url, onRetry = async () => {}) {
  while (true) {
    try {
      const response = await fetch(typeof url === 'function' ? url() : url, {
        headers: { Authorization: AUTH_HEADER },
        redirect: 'manual',
      });
      await response.body?.cancel();
      if (response.status === 200) return;
      await onRetry();
    } catch {
      // Services may still be starting; retry just as the shell launcher did.
    }
    await delay(5000);
  }
}

function seedTraces() {
  if (values['skip-traces']) return;
  if (!existsSync('scripts/synthtrace.js')) {
    log('WARNING: scripts/synthtrace not found - run from a Kibana checkout to seed traces. Continuing without it.');
    return;
  }
  log('Seeding traces data via synthtrace...');
  const target = new URL(ES_URL);
  target.username = USERNAME;
  target.password = PASSWORD;
  const result = spawnSync(process.execPath, [
    'scripts/synthtrace', 'logs_traces_hosts', '--from', 'now-3h', '--to', 'now', '--target', target.href,
  ], { stdio: 'inherit' });
  if (result.error || result.status !== 0) {
    throw new Error('synthtrace failed to seed traces data. Aborting.');
  }
}

async function esFetch(path, { method = 'GET', body } = {}) {
  const res = await apiFetch(`${ES_URL}${path}`, {
    method,
    headers: { Authorization: AUTH_HEADER, 'Content-Type': 'application/json' },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`${method} ${path} -> ${res.status}: ${text}`);
  }
  return text ? JSON.parse(text) : undefined;
}

async function esBulk(ndjsonLines) {
  const res = await apiFetch(`${ES_URL}/_bulk?refresh=true`, {
    method: 'POST',
    headers: { Authorization: AUTH_HEADER, 'Content-Type': 'application/x-ndjson' },
    body: ndjsonLines.join('\n') + '\n',
  });
  const text = await res.text();
  if (!res.ok) {
    // A request-level failure (e.g. 403) returns a top-level `error` object
    // with no `errors` field at all - checking only `json.errors` below
    // would silently treat this as successful indexing.
    throw new Error(`POST /_bulk -> ${res.status}: ${text}`);
  }
  const json = text ? JSON.parse(text) : undefined;
  if (json.errors) {
    const firstError = json.items.find((item) => item.index?.error || item.create?.error);
    throw new Error(`Bulk indexing had errors: ${JSON.stringify(firstError)}`);
  }
  return json;
}

async function recreateIndex(indexName, indexBody) {
  log(`Creating index "${indexName}"...`);
  const deleted = await apiFetch(`${ES_URL}/${indexName}`, {
    method: 'DELETE',
    headers: { Authorization: AUTH_HEADER },
  });
  if (!deleted.ok && deleted.status !== 404) {
    throw new Error(`DELETE /${indexName} -> ${deleted.status}: ${await deleted.text()}`);
  }
  await deleted.body?.cancel();
  await esFetch(`/${indexName}`, { method: 'PUT', body: indexBody });
}

async function kbnFetch(path, { method = 'GET', body, space } = {}) {
  const spacePrefix = space ? `/s/${space}` : '';
  const url = `${KIBANA_URL}${DEV_PREFIX}${spacePrefix}${path}`;
  const headers = {
    Authorization: AUTH_HEADER,
    'kbn-xsrf': 'true',
    'Content-Type': 'application/json',
    'elastic-api-version': '2023-10-31',
  };
  const res = await apiFetch(url, { method, headers, body: body !== undefined ? JSON.stringify(body) : undefined });
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`${method} ${url} -> ${res.status}: ${text}`);
  }
  return text ? JSON.parse(text) : undefined;
}

const HOSTS = ['web-01', 'web-02', 'web-03', 'api-01', 'api-02'];
const SERVICES = ['frontend', 'checkout', 'inventory', 'payments'];
const LEVELS = ['info', 'info', 'info', 'warn', 'error'];
const PATHS = ['/home', '/cart', '/checkout', '/api/orders', '/api/inventory'];
const MESSAGES = {
  info: 'Request handled successfully',
  warn: 'Request took longer than expected',
  error: 'Failed to process request',
};

async function seedLogsIndex() {
  await recreateIndex(LOGS_INDEX, {
    mappings: {
      properties: {
        '@timestamp': { type: 'date' },
        'host.name': { type: 'keyword' },
        'service.name': { type: 'keyword' },
        'log.level': { type: 'keyword' },
        message: { type: 'text' },
        response_time_ms: { type: 'long' },
        bytes: { type: 'long' },
        'url.path': { type: 'keyword' },
      },
    },
  });

  const lines = [];
  for (let bucket = 0; bucket < LOG_BUCKET_COUNT; bucket++) {
    const requests = (bucket < LOG_BUCKET_COUNT / 2 ? 10 : 40) + bucket % 5 - 2;
    for (let request = 0; request < requests; request++) {
      const documentIndex = lines.length / 2;
      const level = LEVELS[documentIndex % LEVELS.length];
      const doc = {
        '@timestamp': new Date(LOGS_START + bucket * LOG_BUCKET_INTERVAL_MS
          + Math.floor((request + 0.5) * LOG_BUCKET_INTERVAL_MS / requests)).toISOString(),
        'host.name': HOSTS[documentIndex % HOSTS.length],
        'service.name': SERVICES[documentIndex % SERVICES.length],
        'log.level': level,
        message: MESSAGES[level],
        response_time_ms: (documentIndex * 37) % 2000,
        bytes: (documentIndex * 2003) % 50000,
        'url.path': PATHS[documentIndex % PATHS.length],
      };
      lines.push(JSON.stringify({ index: { _index: LOGS_INDEX } }), JSON.stringify(doc));
    }
  }
  const count = lines.length / 2;
  log(`Indexing ${count} log documents...`);
  await esBulk(lines);
  log(`Seeded "${LOGS_INDEX}" with ${count} docs.`);
}

const METRICS_DEFS = [
  { name: 'cpu.utilization', type: 'gauge' },
  { name: 'memory.utilization', type: 'gauge' },
  { name: 'requests.count', type: 'counter' },
  { name: 'errors.count', type: 'counter' },
];

function getEsMapping(type) {
  if (type === 'gauge') return { type: 'double', time_series_metric: 'gauge' };
  if (type === 'counter') return { type: 'long', time_series_metric: 'counter' };
  throw new Error(`Unsupported metric type: ${type}`);
}

function generateMetricValue(type, i) {
  return type === 'gauge' ? ((i * 37) % 10000) / 100 : (i * 277) % 10000;
}

async function seedMetricsIndex() {
  const dimensions = [
    { name: 'host.name', values: HOSTS },
    { name: 'service.name', values: SERVICES },
  ];
  const now = Date.now();
  const start = new Date(now - 6 * 60 * 60 * 1000).toISOString();
  const end = new Date(now + 6 * 60 * 60 * 1000).toISOString();

  const properties = { '@timestamp': { type: 'date' } };
  for (const dim of dimensions) {
    properties[dim.name] = { type: 'keyword', time_series_dimension: true };
  }
  for (const metric of METRICS_DEFS) {
    properties[metric.name] = getEsMapping(metric.type);
  }

  await recreateIndex(METRICS_INDEX, {
    settings: {
      mode: 'time_series',
      routing_path: dimensions.map((d) => d.name),
      time_series: { start_time: start, end_time: end },
    },
    mappings: { properties },
  });

  const count = 500;
  const baseTime = now - 5 * 60 * 60 * 1000;
  const lines = [];
  for (let i = 0; i < count; i++) {
    const doc = {
      '@timestamp': new Date(baseTime + i * 30_000).toISOString(),
      'host.name': HOSTS[i % HOSTS.length],
      'service.name': SERVICES[i % SERVICES.length],
    };
    for (const metric of METRICS_DEFS) {
      doc[metric.name] = generateMetricValue(metric.type, i);
    }
    lines.push(JSON.stringify({ index: { _index: METRICS_INDEX } }), JSON.stringify(doc));
  }
  log(`Indexing ${count} metrics documents...`);
  await esBulk(lines);
  log(`Seeded "${METRICS_INDEX}" with ${count} docs.`);
}

async function seedFederatedDataset() {
  log(`Registering ES|QL Data Federation data source "${FEDERATION_DATA_SOURCE}"...`);
  await esFetch(`/_query/data_source/${FEDERATION_DATA_SOURCE}`, {
    method: 'PUT',
    body: {
      type: 's3',
      description: 'Public AWS Open Data bucket, us-east-2',
      settings: { auth: 'anonymous', region: 'us-east-2' },
    },
  });

  log(`Registering ES|QL Data Federation dataset "${FEDERATION_DATASET}"...`);
  await esFetch(`/_query/dataset/${FEDERATION_DATASET}`, {
    method: 'PUT',
    body: {
      data_source: FEDERATION_DATA_SOURCE,
      resource: 's3://aws-public-blockchain/v1.0/btc/blocks/date=2009-01-*/*.parquet',
      description: 'Bitcoin blocks, Jan 2009',
      settings: { format: 'parquet' },
    },
  });
  log(`Seeded federated dataset "${FEDERATION_DATASET}".`);
}

async function seedEsqlView() {
  log(`Registering ES|QL view "${ESQL_VIEW}"...`);
  await esFetch(`/_query/view/${ESQL_VIEW}`, {
    method: 'PUT',
    body: {
      query: `FROM ${LOGS_INDEX}* | STATS count = COUNT(*) BY service.name, log.level | SORT count DESC`,
      description: 'Error/warn/info counts by service, as a reusable ES|QL view',
    },
  });
  log(`Seeded ES|QL view "${ESQL_VIEW}".`);
}

async function ensureSpace(space) {
  const res = await apiFetch(`${KIBANA_URL}${DEV_PREFIX}/api/spaces/space/${space.id}`, {
    headers: { Authorization: AUTH_HEADER, 'kbn-xsrf': 'true' },
  });
  if (res.ok) {
    log(`Space "${space.id}" already exists.`);
    return;
  }
  if (res.status !== 404) {
    throw new Error(`GET /api/spaces/space/${space.id} -> ${res.status}: ${await res.text()}`);
  }
  log(`Creating space "${space.id}" (solution: ${space.solution})...`);
  await kbnFetch('/api/spaces/space', {
    method: 'POST',
    body: { id: space.id, name: space.name, solution: space.solution },
  });
}

async function ensureDataView(space) {
  const title = `${LOGS_INDEX}*`;
  try {
    const result = await kbnFetch('/api/data_views/data_view', {
      method: 'POST',
      space: space.id,
      body: { data_view: { title, name: title, timeFieldName: '@timestamp' } },
    });
    return result.data_view.id;
  } catch (err) {
    const list = await kbnFetch('/api/data_views', { space: space.id });
    const existing = (list.data_view || []).find((dv) => dv.title === title);
    if (existing) return existing.id;
    throw err;
  }
}

function buildTabs(dataViewId) {
  return [
    {
      id: 'classic',
      label: 'Classic',
      type: 'default',
      data_source: { type: 'data_view_reference', ref_id: dataViewId },
      query: { language: 'kql', expression: 'log.level: "error"' },
      filters: [],
      column_order: ['@timestamp', 'host.name', 'service.name', 'log.level', 'message'],
      sort: [{ name: '@timestamp', direction: 'desc' }],
      view_mode: 'documents',
      time_range: RECENT_TIME_RANGE,
    },
    {
      id: 'field-statistics',
      label: 'Field Statistics',
      type: 'default',
      data_source: { type: 'data_view_reference', ref_id: dataViewId },
      query: { language: 'kql', expression: '' },
      filters: [],
      view_mode: 'aggregated',
      time_range: RECENT_TIME_RANGE,
    },
    {
      id: 'classic-adhoc',
      label: 'Classic (Ad Hoc)',
      type: 'default',
      data_source: {
        type: 'data_view_spec',
        name: 'Demo Discover Logs (ad hoc)',
        index_pattern: `${LOGS_INDEX}*`,
        time_field: '@timestamp',
      },
      query: { language: 'kql', expression: 'log.level: "warn"' },
      filters: [],
      column_order: ['@timestamp', 'host.name', 'service.name', 'log.level', 'message'],
      sort: [{ name: '@timestamp', direction: 'desc' }],
      view_mode: 'documents',
      time_range: RECENT_TIME_RANGE,
    },
    {
      id: 'esql',
      label: 'ES|QL',
      type: 'default',
      data_source: {
        type: 'esql',
        query: `FROM ${LOGS_INDEX}* | WHERE log.level == "error" | LIMIT 100`,
      },
      time_range: RECENT_TIME_RANGE,
    },
    {
      id: 'esql-group-by',
      label: 'ES|QL Group By',
      type: 'default',
      data_source: {
        type: 'esql',
        query: `FROM ${LOGS_INDEX}* | STATS count = COUNT(*) BY host.name, log.level | SORT count DESC`,
      },
      time_range: RECENT_TIME_RANGE,
    },
    {
      id: 'esql-view',
      label: 'ES|QL View',
      type: 'default',
      data_source: { type: 'esql', query: `FROM ${ESQL_VIEW} | LIMIT 100` },
      time_range: RECENT_TIME_RANGE,
    },
    {
      id: 'metrics-experience',
      label: 'Metrics Experience',
      type: 'default',
      data_source: { type: 'esql', query: `TS ${METRICS_INDEX}` },
      time_range: RECENT_TIME_RANGE,
    },
    {
      id: 'traces-experience',
      label: 'Traces Experience',
      type: 'default',
      data_source: { type: 'esql', query: `FROM ${TRACES_INDEX_PATTERN} | LIMIT 100` },
      time_range: RECENT_TIME_RANGE,
    },
    {
      id: 'patterns',
      label: 'Patterns',
      type: 'default',
      data_source: {
        type: 'esql',
        query: `FROM ${LOGS_INDEX}* | STATS count = COUNT(*) BY pattern = CATEGORIZE(message)`,
      },
      time_range: RECENT_TIME_RANGE,
    },
    {
      id: 'change-point',
      label: 'Change Point',
      type: 'default',
      data_source: {
        type: 'esql',
        query: `FROM ${LOGS_INDEX}* | WHERE @timestamp >= TO_DATETIME("${LOGS_TIME_RANGE.from}") AND @timestamp < TO_DATETIME("${LOGS_TIME_RANGE.to}") | STATS count = COUNT(*) BY bucket = BUCKET(@timestamp, 5 minutes) | SORT bucket ASC | CHANGE_POINT count ON bucket`,
      },
      time_range: LOGS_TIME_RANGE,
    },
    {
      id: 'data-sources',
      label: 'Data Sources',
      type: 'default',
      data_source: {
        type: 'esql',
        query: `FROM ${FEDERATION_DATASET} | LIMIT 10`,
      },
      time_range: FEDERATION_TIME_RANGE,
    },
  ];
}

// Deterministic per-space IDs so automated tests can reference these saved
// objects directly instead of having to look up a freshly-generated UUID.
// PUT-by-id is an upsert, so re-running this script is also fully
// idempotent. Note: these must be unique *across* spaces, not just within
// one - the discover_sessions upsert route's existence check isn't
// space-scoped (a `search` object with the same ID in a different space
// still 409s), unlike `GET`, which correctly respects space isolation.
const getDiscoverSessionId = (space) => `demo-discover-session-${space.id}`;
const getDashboardId = (space) => `demo-discover-dashboard-${space.id}`;

async function createDiscoverSession(space, dataViewId) {
  const body = {
    title: 'Discover Demo',
    description:
      'Rich multi-tab Discover session: classic (saved + ad hoc data view), field statistics, ES|QL, ES|QL group by, ES|QL view, metrics experience, traces experience, patterns, change point, data sources.',
    tabs: buildTabs(dataViewId),
  };
  const result = await kbnFetch(`/api/discover_sessions/${getDiscoverSessionId(space)}`, {
    method: 'PUT',
    space: space.id,
    body,
  });
  log(`Upserted Discover session "${result.id}" in space "${space.id}".`);
  return result.id;
}

async function createDashboard(space, sessionId) {
  const body = {
    title: 'Discover Demo Dashboard',
    description: 'A dashboard panel embedding the "Discover Demo" Discover session.',
    panels: [
      {
        type: 'discover_session',
        grid: { x: 0, y: 0, w: 48, h: 20 },
        config: { ref_id: sessionId },
      },
    ],
    time_range: RECENT_TIME_RANGE,
  };
  const result = await kbnFetch(`/api/dashboards/${getDashboardId(space)}`, {
    method: 'PUT',
    space: space.id,
    body,
  });
  log(`Upserted dashboard "${result.id}" in space "${space.id}".`);
}

// ---- Demo dashboards: a broad range of embeddables, plus edge cases ----
const getShowcaseDashboardId = (space) => `demo-embeddables-dashboard-${space.id}`;
const getEdgeCasesDashboardId = (space) => `demo-edge-cases-dashboard-${space.id}`;

// A dashboard section that opens with a markdown note naming the embeddables it holds.
const SECTION_NOTE_HEIGHT = 3;
const section = (title, y, note, panels) => ({
  title, collapsed: false, grid: { y },
  panels: [
    { type: 'markdown', grid: { x: 0, y: 0, w: 48, h: SECTION_NOTE_HEIGHT }, config: { content: note } },
    ...panels.map((panel) => ({ ...panel, grid: { ...panel.grid, y: panel.grid.y + SECTION_NOTE_HEIGHT } })),
  ],
});

function buildDashboards(space, dataViewId, sessionId) {
  const dsl = { type: 'data_view_spec', index_pattern: LOGS_INDEX, time_field: '@timestamp' };
  const esql = (query) => ({ type: 'esql', query });
  const bucket = 'BUCKET(@timestamp, 30, ?_tstart, ?_tend)';
  const terms = (field, size = 5) => ({ operation: 'terms', fields: [field], size });
  const vis = (config, grid) => ({ type: 'vis', grid, config });
  const md = (content, grid, extra = {}) => ({ type: 'markdown', grid, config: { content, ...extra } });
  const grid = (x, y, w, h) => ({ x, y, w, h });
  const timeRange = { time_range: RECENT_TIME_RANGE };

  const showcase = {
    title: 'Embeddables Showcase',
    description: 'A broad range of dashboard embeddables: Lens charts (DSL and ES|QL), Discover, aiops, change point grid, Vega, custom content, markdown, links, image and controls.',
    ...timeRange,
    pinned_panels: [
      { type: 'options_list_control', config: { data_view_id: dataViewId, field_name: 'service.name', title: 'Service' } },
      { type: 'options_list_control', config: { data_view_id: dataViewId, field_name: 'log.level', title: 'Level (single select)', single_select: true } },
      { type: 'range_slider_control', config: { data_view_id: dataViewId, field_name: 'bytes', title: 'Bytes' } },
      { type: 'time_slider_control', config: {} },
      {
        type: 'esql_control',
        config: {
          title: 'ES|QL host', variable_name: 'host', variable_type: 'values', control_type: 'VALUES_FROM_QUERY',
          esql_query: `FROM ${LOGS_INDEX} | STATS BY host.name | KEEP host.name`, selected_options: ['web-01'],
        },
      },
    ],
    panels: [
      md('## Embeddables Showcase\nOne section per embeddable family. Each section starts with a note listing its embeddable types.\n\nPinned controls above (`options_list_control`, `range_slider_control`, `time_slider_control`, `esql_control`) filter the panels below.', grid(0, 0, 48, 5)),
      section('Lens: metrics', 5, 'Lens (`vis`) metric charts: **metric** (data view and ES|QL, the latter driven by the ES|QL host control), **legacy_metric** and **gauge**.', [
        vis({ type: 'metric', data_source: dsl, metrics: [{ type: 'primary', operation: 'count' }] }, grid(0, 0, 12, 8)),
        vis({ type: 'metric', data_source: esql(`FROM ${LOGS_INDEX} | WHERE host.name == ?host | STATS avg_ms = AVG(response_time_ms)`), metrics: [{ type: 'primary', operation: 'value', column: 'avg_ms' }], title: 'Avg response time (ES|QL host control)' }, grid(12, 0, 12, 8)),
        vis({ type: 'legacy_metric', data_source: dsl, metric: { operation: 'unique_count', field: 'host.name' } }, grid(24, 0, 12, 8)),
        vis({ type: 'gauge', data_source: dsl, metric: { operation: 'average', field: 'response_time_ms' } }, grid(36, 0, 12, 8)),
      ]),
      section('Lens: charts', 6, 'Lens (`vis`) charts: **xy** line (data view), area (ES|QL) and bar, **pie**, donut, **data_table**, **heatmap**, **treemap**, **mosaic**, **waffle** and **tag_cloud**.', [
        vis({ type: 'xy', layers: [{ type: 'line', data_source: dsl, x: { operation: 'date_histogram', field: '@timestamp' }, y: [{ operation: 'count' }] }] }, grid(0, 0, 24, 12)),
        vis({
          type: 'xy',
          layers: [{ type: 'area', data_source: esql(`FROM ${LOGS_INDEX} | STATS c = COUNT() BY ${bucket}, log.level`), x: { column: bucket }, y: [{ column: 'c' }], breakdown_by: { column: 'log.level' } }],
        }, grid(24, 0, 24, 12)),
        vis({ type: 'xy', layers: [{ type: 'bar', data_source: dsl, x: terms('service.name'), y: [{ operation: 'average', field: 'bytes' }] }] }, grid(0, 12, 16, 12)),
        vis({ type: 'pie', data_source: dsl, metrics: [{ operation: 'count' }], group_by: [terms('log.level')] }, grid(16, 12, 16, 12)),
        vis({ type: 'pie', donut_hole: 'm', data_source: dsl, metrics: [{ operation: 'count' }], group_by: [terms('service.name')] }, grid(32, 12, 16, 12)),
        vis({ type: 'data_table', data_source: dsl, metrics: [{ operation: 'count' }, { operation: 'average', field: 'response_time_ms' }], rows: [terms('service.name'), terms('url.path', 10)] }, grid(0, 24, 24, 12)),
        vis({ type: 'heatmap', data_source: dsl, metric: { operation: 'count' }, x: terms('service.name'), y: terms('log.level') }, grid(24, 24, 24, 12)),
        vis({ type: 'treemap', data_source: dsl, metrics: [{ operation: 'count' }], group_by: [terms('service.name')] }, grid(0, 36, 12, 12)),
        vis({ type: 'mosaic', data_source: dsl, metric: { operation: 'count' }, group_by: [terms('service.name')], group_breakdown_by: [terms('log.level')] }, grid(12, 36, 12, 12)),
        vis({ type: 'waffle', data_source: dsl, metrics: [{ operation: 'count' }], group_by: [terms('log.level')] }, grid(24, 36, 12, 12)),
        vis({ type: 'tag_cloud', data_source: dsl, metric: { operation: 'count' }, tag_by: terms('url.path', 20) }, grid(36, 36, 12, 12)),
      ]),
      section('Data exploration', 7, '**field_stats_table** and **discover_session** (the multi-tab "Discover Demo" session).', [
        { type: 'field_stats_table', grid: grid(0, 0, 48, 12), config: { view_type: 'dataview', data_view_id: dataViewId, show_distributions: true } },
        { type: 'discover_session', grid: grid(0, 12, 48, 16), config: { ref_id: sessionId } },
      ]),
      section('AIOps', 8, '**aiops_change_point_chart**, **aiops_log_rate_analysis**, **aiops_pattern_analysis** and Discover\'s ES|QL **change_point_grid**.', [
        { type: 'aiops_change_point_chart', grid: grid(0, 0, 24, 12), config: { data_view_id: dataViewId, view_type: 'charts', aggregation_function: 'avg', metric_field: 'response_time_ms', split_field: 'service.name' } },
        { type: 'change_point_grid', grid: grid(24, 0, 24, 12), config: { title: 'Change point grid', esql: `FROM ${LOGS_INDEX} | STATS c = COUNT() BY bucket = BUCKET(@timestamp, 5 minutes) | CHANGE_POINT c ON bucket` } },
        { type: 'aiops_log_rate_analysis', grid: grid(0, 12, 24, 14), config: { data_view_id: dataViewId } },
        { type: 'aiops_pattern_analysis', grid: grid(24, 12, 24, 14), config: { data_view_id: dataViewId, field_name: 'message' } },
      ]),
      section('Custom visualizations', 9, '**vega** (a Vega-Lite spec querying Elasticsearch) and **custom_content** (ES|QL queries rendered through Liquid HTML templates: a bar list and a ramen bowl).', [
        {
          type: 'vega', grid: grid(0, 0, 24, 12),
          config: {
            title: 'Vega: requests by service',
            spec: { format: 'hjson', value: `{
  $schema: https://vega.github.io/schema/vega-lite/v5.json
  data: {
    url: { '%context%': true, '%timefield%': '@timestamp', index: '${LOGS_INDEX}', body: { size: 0, aggs: { s: { terms: { field: 'service.name' } } } } }
    format: { property: 'aggregations.s.buckets' }
  }
  mark: bar
  encoding: { x: { field: 'key', type: 'nominal', title: 'service' }, y: { field: 'doc_count', type: 'quantitative', title: 'requests' } }
}` },
          },
        },
        {
          type: 'custom_content', grid: grid(24, 0, 24, 12),
          config: {
            title: 'Custom content: requests by service',
            esql_query: [`FROM ${LOGS_INDEX} | STATS c = COUNT() BY service.name | SORT c DESC`],
            template: '{% for row in rows %}<div style="margin:4px 0">{{ row["service.name"].value }} <div style="background:#0b64dd;height:8px;width:{{ row["c"].pct }}%"></div></div>{% endfor %}',
          },
        },
        {
          type: 'custom_content', grid: grid(0, 12, 48, 8),
          config: {
            title: 'Custom content: ramen',
            esql_query: ['ROW dish = "🍜"'],
            template: '<div style="display:flex;align-items:center;justify-content:center;height:100%;font-size:96px">{{ rows[0]["dish"].value }}</div>',
          },
        },
      ]),
      section('Content', 10, '**markdown** (these notes), **links** and **image**.', [
        { type: 'links', grid: grid(0, 0, 24, 8), config: { layout: 'vertical', links: [{ type: 'externalLink', label: 'Kibana docs', destination: 'https://www.elastic.co/docs/explore-analyze/dashboards' }] } },
        { type: 'image', grid: grid(24, 0, 24, 8), config: { image_config: { src: { type: 'url', url: 'https://www.elastic.co/static-res/images/elastic-logo-200.png' }, alt_text: 'Elastic logo', object_fit: 'contain' } } },
      ]),
    ],
  };

  const longTitle = 'A very long panel title that keeps going and going to check truncation, wrapping and tooltip behavior in the panel header ' + 'x'.repeat(80);
  const edgeCases = {
    title: 'Edge Cases',
    description: 'Embeddables in unusual states: errors, no data, missing references, odd sizes, titles, markup, time ranges and filters.',
    ...timeRange,
    query: { language: 'kql', expression: 'log.level:*' },
    filters: [{ type: 'condition', condition: { field: 'service.name', operator: 'is', value: 'frontend' } }],
    panels: [
      md('## Edge cases\nA dashboard-level KQL query and a `service.name: frontend` filter apply to every panel. Collapsed sections below are loaded lazily.', grid(0, 0, 48, 5)),
      {
        title: 'Errors and missing data', collapsed: false, grid: { y: 5 },
        panels: [
          vis({ type: 'metric', data_source: esql('FROM demo-does-not-exist | STATS c = COUNT()'), metrics: [{ type: 'primary', operation: 'value', column: 'c' }], title: 'ES|QL: unknown index' }, grid(0, 0, 12, 8)),
          vis({ type: 'metric', data_source: esql(`FROM ${LOGS_INDEX} | STATS c = COUNT( | WHERE`), metrics: [{ type: 'primary', operation: 'value', column: 'c' }], title: 'ES|QL: syntax error' }, grid(12, 0, 12, 8)),
          vis({ type: 'metric', data_source: dsl, metrics: [{ type: 'primary', operation: 'average', field: 'no.such.field' }], title: 'DSL: unknown field' }, grid(24, 0, 12, 8)),
          vis({ type: 'metric', data_source: { type: 'data_view_spec', index_pattern: 'demo-does-not-exist*', time_field: '@timestamp' }, metrics: [{ type: 'primary', operation: 'count' }], title: 'DSL: no matching index' }, grid(36, 0, 12, 8)),
          vis({ type: 'xy', title: 'No data in range', layers: [{ type: 'line', data_source: esql(`FROM ${LOGS_INDEX} | WHERE @timestamp < NOW() - 365 days | STATS c = COUNT() BY ${bucket}`), x: { column: bucket }, y: [{ column: 'c' }] }] }, grid(0, 8, 16, 10)),
          vis({ type: 'data_table', title: 'Zero hit query', query: { language: 'kql', expression: 'log.level : "does-not-exist"' }, data_source: dsl, metrics: [{ operation: 'count' }], rows: [terms('service.name')] }, grid(16, 8, 16, 10)),
          { type: 'field_stats_table', grid: grid(32, 8, 16, 10), config: { view_type: 'dataview', data_view_id: 'does-not-exist' } },
          { type: 'aiops_log_rate_analysis', grid: grid(0, 18, 16, 10), config: { data_view_id: 'does-not-exist' } },
          { type: 'discover_session', grid: grid(16, 18, 16, 10), config: { ref_id: 'does-not-exist' } },
          { type: 'image', grid: grid(32, 18, 16, 10), config: { image_config: { src: { type: 'url', url: 'https://example.invalid/missing.png' }, alt_text: 'Broken image', object_fit: 'cover' } } },
        ],
      },
      {
        title: 'Titles, sizes and markup', collapsed: false, grid: { y: 6 },
        panels: [
          md('Panel with a very long title', grid(0, 0, 16, 6), { title: longTitle }),
          md('Hidden panel title', grid(16, 0, 16, 6), { title: 'You should not see this', hide_title: true }),
          md('Description tooltip', grid(32, 0, 16, 6), { title: 'Panel with description', description: 'Shown in the panel header tooltip.' }),
          md('1x1', grid(0, 6, 1, 1)),
          md('Narrow and tall', grid(1, 6, 2, 20)),
          md('Full width, tiny height', grid(3, 6, 45, 2)),
          md('# Unicode & markup\n日本語 · العربية · emoji 🚀🔥 · `code` · **bold**\n\n<script>alert("xss")</script> <img src=x onerror=alert(1)> <b>raw html</b>\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\n' + 'Long line without spaces: ' + 'x'.repeat(300), grid(3, 8, 22, 18)),
          md('', grid(25, 8, 11, 6), { title: 'Empty markdown' }),
          md(Array.from({ length: 80 }, (_, i) => `Line ${i + 1}`).join('\n\n'), grid(36, 8, 12, 18), { title: 'Overflowing content' }),
        ],
      },
      {
        title: 'Per-panel time range and options', collapsed: false, grid: { y: 7 },
        panels: [
          vis({ type: 'xy', title: 'Own time range: last 1h', time_range: { from: 'now-1h', to: 'now' }, layers: [{ type: 'line', data_source: dsl, x: { operation: 'date_histogram', field: '@timestamp' }, y: [{ operation: 'count' }] }] }, grid(0, 0, 16, 10)),
          vis({ type: 'xy', title: 'Own time range: absolute (no data)', time_range: { from: '2001-01-01T00:00:00.000Z', to: '2001-01-02T00:00:00.000Z' }, layers: [{ type: 'line', data_source: dsl, x: { operation: 'date_histogram', field: '@timestamp' }, y: [{ operation: 'count' }] }] }, grid(16, 0, 16, 10)),
          vis({ type: 'pie', title: 'High cardinality (response_time_ms, 100 slices)', data_source: dsl, metrics: [{ operation: 'count' }], group_by: [terms('response_time_ms', 100)] }, grid(32, 0, 16, 10)),
          vis({ type: 'data_table', title: 'Wide table', data_source: dsl, metrics: [{ operation: 'count' }, { operation: 'average', field: 'bytes' }, { operation: 'max', field: 'bytes' }, { operation: 'min', field: 'bytes' }, { operation: 'sum', field: 'bytes' }, { operation: 'average', field: 'response_time_ms' }, { operation: 'max', field: 'response_time_ms' }], rows: [terms('service.name'), terms('host.name'), terms('log.level'), terms('url.path', 20)] }, grid(0, 10, 48, 12)),
        ],
      },
      { title: 'Collapsed section', collapsed: true, grid: { y: 8 }, panels: [vis({ type: 'metric', data_source: dsl, metrics: [{ type: 'primary', operation: 'count' }] }, grid(0, 0, 12, 8)), md('Rendered when the section is expanded.', grid(12, 0, 12, 8))] },
      { title: 'Empty section', collapsed: false, grid: { y: 9 }, panels: [] },
    ],
  };

  return [
    [getShowcaseDashboardId(space), showcase],
    [getEdgeCasesDashboardId(space), edgeCases],
  ];
}

async function createDemoDashboards(space, dataViewId, sessionId) {
  for (const [id, body] of buildDashboards(space, dataViewId, sessionId)) {
    const result = await kbnFetch(`/api/dashboards/${id}`, { method: 'PUT', space: space.id, body });
    log(`Upserted dashboard "${result.id}" ("${body.title}") in space "${space.id}".`);
  }
}

// ---- Observability dashboard: ML, Synthetics and SLO embeddables, with data ----
// Created in the oblt space only: Synthetics and SLOs are Observability features.
const OBLT_SPACE = SPACES.find((space) => space.solution === 'oblt');
const ML_JOB_ID = 'demo-discover-logs-count';
const ML_DATAFEED_ID = `datafeed-${ML_JOB_ID}`;
const SYNTHETICS_POLICY_ID = 'demo-synthetics-policy';
const SYNTHETICS_LOCATION = 'Demo location';
// Staleness is judged against the schedule, so a long one keeps the synthetic pings "current" for hours.
const SYNTHETICS_SCHEDULE_MINUTES = 240;
const getObservabilityDashboardId = (space) => `demo-observability-dashboard-${space.id}`;
const getSloId = (space, name) => `demo-${name}-${space.id}`;

// Monitors only accept UUID ids; derive a stable v4-shaped one so re-runs replace the same monitor.
const stableUuid = (seed) => createHash('sha256').update(seed).digest('hex').slice(0, 32)
  .replace(/^(.{8})(.{4}).(.{3}).(.{3})(.{12})$/, '$1-$2-4$3-8$4-$5');
const ignoreMissing = (err) => { if (!/-> 404:/.test(err.message)) throw err; };

async function seedMlJob() {
  // Jobs are global and the logs index is recreated every run, so recreate the job too.
  log(`Creating anomaly detection job "${ML_JOB_ID}"...`);
  await esFetch(`/_ml/anomaly_detectors/${ML_JOB_ID}?force=true`, { method: 'DELETE' }).catch(ignoreMissing);
  await esFetch(`/_ml/anomaly_detectors/${ML_JOB_ID}`, {
    method: 'PUT',
    body: {
      description: 'Demo: log volume per service',
      analysis_config: {
        bucket_span: '5m',
        detectors: [{ function: 'count', partition_field_name: 'service.name' }],
        influencers: ['service.name', 'host.name'],
      },
      data_description: { time_field: '@timestamp' },
      model_plot_config: { enabled: true },
      datafeed_config: { datafeed_id: ML_DATAFEED_ID, indices: [LOGS_INDEX], query: { match_all: {} } },
    },
  });
  await esFetch(`/_ml/anomaly_detectors/${ML_JOB_ID}/_open`, { method: 'POST' });
  await esFetch(`/_ml/datafeeds/${ML_DATAFEED_ID}/_start`, { method: 'POST', body: { start: String(LOGS_START), end: String(LOGS_END) } });
  // Jobs created through Elasticsearch need Kibana saved objects; sync adds them to all spaces.
  await kbnFetch('/api/ml/saved_objects/sync');
}

// A private location needs a Fleet agent policy. No agent runs it: the pings are synthetic.
// Both live in the demo space: space-aware Fleet rejects a location shared wider than its policy.
async function createPrivateLocation(space) {
  try {
    await kbnFetch(`/api/fleet/agent_policies/${SYNTHETICS_POLICY_ID}`, { space: space.id });
  } catch (err) {
    ignoreMissing(err);
    await kbnFetch('/api/fleet/agent_policies', {
      method: 'POST',
      space: space.id,
      body: { id: SYNTHETICS_POLICY_ID, name: 'Demo synthetics', namespace: 'default', monitoring_enabled: [] },
    });
  }
  return kbnFetch('/api/synthetics/private_locations', {
    method: 'POST',
    space: space.id,
    body: { label: SYNTHETICS_LOCATION, agentPolicyId: SYNTHETICS_POLICY_ID, spaces: [space.id] },
  });
}

async function seedSynthetics(space) {
  const locations = await kbnFetch('/api/synthetics/private_locations', { space: space.id });
  const location = locations.find((loc) => loc.label === SYNTHETICS_LOCATION) ?? await createPrivateLocation(space);

  const monitors = [
    { name: 'Demo frontend', type: 'http', urls: 'https://www.elastic.co', down: () => false },
    { name: 'Demo checkout', type: 'http', urls: 'https://checkout.example.invalid', down: () => true },
    // Flaky: down for one hour in the middle of the window, up now.
    { name: 'Demo database', type: 'tcp', hosts: 'db.example.invalid:5432', down: (i) => i >= 40 && i < 52 },
  ];
  const lines = [];
  const ids = [];
  for (const { down, ...monitor } of monitors) {
    const id = stableUuid(`${monitor.name}-${space.id}`);
    ids.push(id);
    await kbnFetch(`/api/synthetics/monitors/${id}`, { method: 'DELETE', space: space.id }).catch(ignoreMissing);
    await kbnFetch(`/api/synthetics/monitors?id=${id}`, {
      method: 'POST',
      space: space.id,
      body: { ...monitor, schedule: SYNTHETICS_SCHEDULE_MINUTES, private_locations: [location.id], tags: ['demo'] },
    });
    // One summary ping every 5 minutes over the logs window, the shape Heartbeat writes.
    for (let i = 0; i < LOG_BUCKET_COUNT; i++) {
      const timestamp = LOGS_START + (i + 1) * LOG_BUCKET_INTERVAL_MS;
      const status = down(i) ? 'down' : 'up';
      const doc = {
        '@timestamp': new Date(timestamp).toISOString(),
        config_id: id,
        meta: { space_id: space.id },
        monitor: {
          id, name: monitor.name, type: monitor.type, status, check_group: `${id}-${i}`,
          duration: { us: 50_000 + (i * 7919) % 400_000 },
          timespan: { gte: new Date(timestamp).toISOString(), lt: new Date(timestamp + LOG_BUCKET_INTERVAL_MS).toISOString() },
        },
        observer: { name: location.id, geo: { name: location.label } },
        summary: { up: status === 'up' ? 1 : 0, down: status === 'down' ? 1 : 0, final_attempt: true },
        state: { id: `${id}-state`, status, checks: 1, up: status === 'up' ? 1 : 0, down: status === 'down' ? 1 : 0 },
        ...(monitor.urls && { url: { full: monitor.urls } }),
        ...(status === 'down' && { error: { type: 'io', message: 'connection refused' } }),
        event: { dataset: monitor.type },
        data_stream: { type: 'synthetics', dataset: monitor.type, namespace: 'default' },
      };
      lines.push(JSON.stringify({ create: { _index: `synthetics-${monitor.type}-default` } }), JSON.stringify(doc));
    }
  }
  // Drop pings from earlier runs of these monitors only, so re-runs don't pile up duplicates.
  await esFetch('/synthetics-*/_delete_by_query?refresh=true&ignore_unavailable=true&allow_no_indices=true', {
    method: 'POST', body: { query: { terms: { config_id: ids } } },
  });
  await esBulk(lines);
  log(`Seeded ${monitors.length} Synthetics monitors with ${lines.length / 2} pings in space "${space.id}".`);
}

async function seedSlos(space) {
  const slos = [
    // ~80% good vs a 99% target: violated, with a burn rate high enough to alert.
    { name: 'availability', title: 'Demo: request availability', good: 'log.level : ("info" or "warn")', target: 0.99 },
    // ~75% good vs a 70% target: healthy.
    { name: 'latency', title: 'Demo: requests under 1.5s', good: 'response_time_ms < 1500', target: 0.7 },
  ];
  for (const slo of slos) {
    const id = getSloId(space, slo.name);
    await kbnFetch(`/api/observability/slos/${id}`, { method: 'DELETE', space: space.id }).catch(ignoreMissing);
    await kbnFetch('/api/observability/slos', {
      method: 'POST',
      space: space.id,
      body: {
        id,
        name: slo.title,
        description: `Demo SLO over ${LOGS_INDEX}`,
        indicator: { type: 'sli.kql.custom', params: { index: LOGS_INDEX, good: slo.good, total: '', filter: '', timestampField: '@timestamp' } },
        timeWindow: { duration: '7d', type: 'rolling' },
        budgetingMethod: 'occurrences',
        objective: { target: slo.target },
        tags: ['demo'],
      },
    });
  }

  // The SLO alerts panel needs alerts: a burn rate rule on the violated SLO fires within a minute.
  const sloId = getSloId(space, 'availability');
  const ruleId = `demo-burn-rate-${space.id}`;
  await kbnFetch(`/api/alerting/rule/${ruleId}`, { method: 'DELETE', space: space.id }).catch(ignoreMissing);
  await kbnFetch(`/api/alerting/rule/${ruleId}`, {
    method: 'POST',
    space: space.id,
    body: {
      name: 'Demo: availability burn rate',
      rule_type_id: 'slo.rules.burnRate',
      consumer: 'slo',
      schedule: { interval: '1m' },
      params: {
        sloId,
        windows: [{
          id: 'high', burnRateThreshold: 14.4, maxBurnRateThreshold: 100, actionGroup: 'slo.burnRate.alert',
          longWindow: { value: 1, unit: 'h' }, shortWindow: { value: 5, unit: 'm' },
        }],
      },
      actions: [],
    },
  });
  log(`Seeded ${slos.length} SLOs and a burn rate rule in space "${space.id}".`);
}

async function createObservabilityDashboard(space, dataViewId) {
  const grid = (x, y, w, h) => ({ x, y, w, h });
  const panel = (type, config, g) => ({ type, grid: g, config });
  const availability = getSloId(space, 'availability');
  const body = {
    title: 'Observability Embeddables',
    description: 'ML anomaly detection, Synthetics and SLO embeddables, backed by a demo ML job, Synthetics monitors and SLOs.',
    time_range: RECENT_TIME_RANGE,
    panels: [
      panel('markdown', { content: `## Observability embeddables\nML job \`${ML_JOB_ID}\`, Synthetics monitors tagged \`demo\`, two demo SLOs and APM traces. One section per solution area, each opening with a note listing its embeddable types.` }, grid(0, 0, 48, 4)),
      section('Machine learning', 4, `**ml_anomaly_swimlane** (overall and by service), **ml_anomaly_charts**, **ml_single_metric_viewer** and **field_stats_table**, all over the \`${ML_JOB_ID}\` job and \`${LOGS_INDEX}\`.`, [
        panel('ml_anomaly_swimlane', { title: 'Anomaly swim lane (overall)', job_ids: [ML_JOB_ID], swimlane_type: 'overall' }, grid(0, 0, 24, 10)),
        panel('ml_anomaly_swimlane', { title: 'Anomaly swim lane (by service)', job_ids: [ML_JOB_ID], swimlane_type: 'viewBy', view_by: 'service.name' }, grid(24, 0, 24, 10)),
        panel('ml_anomaly_charts', { title: 'Anomaly charts', job_ids: [ML_JOB_ID], max_series_to_plot: 4 }, grid(0, 10, 24, 16)),
        panel('ml_single_metric_viewer', { title: 'Single metric viewer: payments', job_ids: [ML_JOB_ID], selected_detector_index: 0, selected_entities: { 'service.name': 'payments' } }, grid(24, 10, 24, 16)),
        panel('field_stats_table', { title: 'Field statistics', view_type: 'dataview', data_view_id: dataViewId, show_distributions: true }, grid(0, 26, 48, 14)),
      ]),
      section('Synthetics', 5, '**synthetics_stats_overview** and **synthetics_monitors** (card view, monitors tagged `demo`): 2 monitors up, 1 down.', [
        panel('synthetics_stats_overview', { title: 'Synthetics stats overview' }, grid(0, 0, 16, 8)),
        panel('synthetics_monitors', { title: 'Synthetics monitors', view: 'cardView', filters: { tags: [{ label: 'demo', value: 'demo' }] } }, grid(16, 0, 32, 12)),
      ]),
      section('SLOs', 6, '**slo_overview** (single SLO and grouped by status), **slo_error_budget**, **slo_burn_rate** and **slo_alerts**. Alerts appear about a minute after setup.', [
        panel('slo_overview', { title: 'SLO overview: availability', overview_mode: 'single', slo_id: availability }, grid(0, 0, 12, 8)),
        panel('slo_overview', { title: 'SLO overview: by status', overview_mode: 'groups', group_filters: { group_by: 'status' } }, grid(12, 0, 36, 8)),
        panel('slo_error_budget', { title: 'SLO error budget', slo_id: availability }, grid(0, 8, 24, 12)),
        panel('slo_burn_rate', { title: 'SLO burn rate', slo_id: availability, duration: '6h' }, grid(24, 8, 24, 12)),
        panel('slo_alerts', { title: 'SLO alerts', slos: [{ slo_id: availability }] }, grid(0, 20, 48, 14)),
      ]),
      // Needs APM traces, which synthtrace seeds when this script runs from a Kibana checkout.
      section('APM', 7, '**apm_service_map**. Empty unless the script ran from a Kibana checkout, which seeds APM traces via synthtrace.', [
        panel('apm_service_map', { title: 'APM service map' }, grid(0, 0, 48, 16)),
      ]),
    ],
  };
  const result = await kbnFetch(`/api/dashboards/${getObservabilityDashboardId(space)}`, { method: 'PUT', space: space.id, body });
  log(`Upserted dashboard "${result.id}" ("${body.title}") in space "${space.id}".`);
}

async function main() {
  await waitForServices();
  seedTraces();
  await seedLogsIndex();
  await seedMetricsIndex();
  await seedFederatedDataset();
  await seedEsqlView();

  for (const space of SPACES) {
    await ensureSpace(space);
    const dataViewId = await ensureDataView(space);
    const sessionId = await createDiscoverSession(space, dataViewId);
    await createDashboard(space, sessionId);
    await createDemoDashboards(space, dataViewId, sessionId);
    if (space === OBLT_SPACE) {
      await seedMlJob();
      await seedSynthetics(space);
      await seedSlos(space);
      await createObservabilityDashboard(space, dataViewId);
    }
  }

  log('Discover demo dataset installed. Open the Discover sessions:');
  for (const space of SPACES) log(`Demo session: ${KIBANA_URL}${DEV_PREFIX}/s/${space.id}/app/discover#/view/${getDiscoverSessionId(space)}`);
  for (const space of SPACES) {
    const ids = [getDashboardId(space), getShowcaseDashboardId(space), getEdgeCasesDashboardId(space), ...(space === OBLT_SPACE ? [getObservabilityDashboardId(space)] : [])];
    for (const id of ids) log(`Demo dashboard: ${KIBANA_URL}${DEV_PREFIX}/s/${space.id}/app/dashboards#/view/${id}`);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
