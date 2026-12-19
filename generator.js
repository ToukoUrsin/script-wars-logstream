// generator.js — log stream source for LogStream 50K.
// The task page refers to a "provided starter generator.js"; none was published with the task, so this file plays
// that role: 50,000 historical logs on start, then a live stream of 25 logs per second. Synthetic, seeded, deterministic.

const LEVELS = ['INFO', 'DEBUG', 'WARN', 'ERROR'];
const LEVEL_WEIGHTS = [0.58, 0.22, 0.13, 0.07];
const SERVICES = ['api-gateway', 'auth', 'payments', 'search', 'orders', 'worker', 'db-proxy', 'cdn-edge'];
const ROUTES = ['/api/v1/orders', '/api/v1/users', '/api/v1/cart', '/api/v1/search', '/api/v1/payments', '/healthz', '/api/v1/invoices'];
const METHODS = ['GET', 'GET', 'GET', 'POST', 'PUT', 'DELETE'];
const REGIONS = ['eu-north-1', 'eu-west-1', 'us-east-1', 'ap-south-1'];

function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function createLogGenerator({ seed = 2026, initialCount = 50000, perSecond = 25 } = {}) {
  const rand = mulberry32(seed);
  const pick = (arr) => arr[(rand() * arr.length) | 0];
  const int = (a, b) => a + ((rand() * (b - a + 1)) | 0);
  const hex = (n) => { let s = ''; for (let i = 0; i < n; i++) s += '0123456789abcdef'[(rand() * 16) | 0]; return s; };
  let nextId = 1;
  let timer = 0;
  let listener = null;

  function level() {
    const r = rand();
    let acc = 0;
    for (let i = 0; i < LEVELS.length; i++) { acc += LEVEL_WEIGHTS[i]; if (r < acc) return LEVELS[i]; }
    return 'INFO';
  }

  function message(lv, svc) {
    switch (lv) {
      case 'ERROR': return pick([
        () => 'Payment pi_' + hex(10) + ' declined: card_expired (customer cus_' + hex(6) + ')',
        () => 'Unhandled exception in ' + pick(ROUTES) + ': TypeError: Cannot read properties of undefined (reading \'total\')',
        () => 'Connection to replica db-' + int(1, 4) + '.' + pick(REGIONS) + ' refused after 3 retries',
        () => 'Upstream ' + pick(SERVICES) + ' returned 503 for ' + pick(METHODS) + ' ' + pick(ROUTES) + '/' + int(1000, 99999),
        () => 'Job invoice-export #' + int(100, 9999) + ' failed: timeout after 30000 ms',
        () => 'Rejected payload with markup <img src=x onerror=alert(' + int(1, 9) + ')> from 10.0.' + int(0, 9) + '.' + int(2, 250),
      ])();
      case 'WARN': return pick([
        () => 'Slow query on orders (' + int(400, 2400) + ' ms): SELECT * FROM orders WHERE customer_id = ' + int(1000, 99999),
        () => 'Rate limit at 90% for api key ak_' + hex(8),
        () => 'Cache miss ratio ' + (0.3 + rand() * 0.4).toFixed(2) + ' on ' + pick(['product', 'session', 'price']) + ' cache',
        () => 'Retrying job email-digest #' + int(1, 5) + ' (attempt ' + int(2, 4) + '/5)',
        () => 'Heap usage ' + int(78, 94) + '% on ' + svc + '-' + hex(4),
        () => 'Deprecated header X-Api-Version used by client <script>' + hex(4) + '</script>',
      ])();
      case 'DEBUG': return pick([
        () => 'Resolved feature flags for u_' + int(1000, 99999) + ': checkout_v2=' + (rand() < 0.5) + ', dark_mode=' + (rand() < 0.5),
        () => 'Span ' + hex(16) + ' finished in ' + int(1, 90) + ' ms',
        () => 'Cache set key=sess:' + hex(12) + ' ttl=' + int(60, 3600) + 's',
        () => 'Parsed ' + int(1, 400) + ' rows from batch ' + hex(6),
      ])();
      default: return pick([
        () => pick(METHODS) + ' ' + pick(ROUTES) + '/' + int(1000, 99999) + ' ' + pick([200, 200, 200, 201, 204, 304]) + ' ' + int(3, 180) + 'ms',
        () => 'User u_' + int(1000, 99999) + ' logged in from ' + pick(REGIONS),
        () => 'Order ord_' + hex(8) + ' created, total ' + int(5, 900) + '.' + int(10, 99) + ' EUR',
        () => 'Deployed ' + svc + ' build ' + hex(7) + ' to ' + pick(REGIONS),
        () => 'Health check ok (' + int(1, 9) + ' ms)',
        () => 'Search "' + pick(['running shoes', 'usb-c cable', 'desk lamp', 'coffee grinder', 'rain jacket']) + '" returned ' + int(0, 500) + ' results',
      ])();
    }
  }

  function makeLog(ts) {
    const svc = pick(SERVICES);
    const lv = level();
    return { id: nextId++, ts, level: lv, service: svc, message: message(lv, svc) };
  }

  return {
    // 50,000 historical logs, spread over the last ~2 hours, oldest first.
    bootstrap() {
      const now = Date.now();
      const span = 2 * 60 * 60 * 1000;
      const out = new Array(initialCount);
      for (let i = 0; i < initialCount; i++) out[i] = makeLog(now - span + Math.floor((span * i) / initialCount));
      return out;
    },
    // Live stream: calls onLogs(array) with new logs, 25 per second on average.
    start(onLogs) {
      listener = onLogs;
      if (timer) return;
      const interval = 1000 / perSecond;
      let due = performance.now();
      timer = setInterval(() => {
        const now = performance.now();
        const batch = [];
        while (due <= now) { batch.push(makeLog(Date.now())); due += interval; }
        if (batch.length && listener) listener(batch);
      }, interval);
    },
    stop() { clearInterval(timer); timer = 0; },
    get running() { return timer !== 0; },
    LEVELS,
  };
}
