const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { DateTime } = require('luxon');
const { HttpError } = require('@influxdata/influxdb-client');

const cache = require('../cache');
const influx = require('../influx');

// kept self-contained so this file can be dropped into any plugin reusing cache.js/influx.js
const createDataDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'plugin-influx-'));
const removeDataDir = (dir) => fs.rmSync(dir, { recursive: true, force: true });
const cachedFiles = (dir) => fs.readdirSync(dir).filter((f) => f.endsWith('.cached.json'));

// stands in for the influx client: records the line protocol of confirmed writes, fails while `down`
// or rejects with `rejection` (an influx answer)
function stubInflux() {
  const stub = { down: false, rejection: null, written: [], attempts: 0 };
  stub.getWriteApi = () => {
    const lines = [];
    return {
      useDefaultTags: () => {},
      writePoint: (p) => lines.push(p.toLineProtocol({ defaultTags: { id: 'test' }, convertTime: (t) => String(t) })),
      close: () => {
        stub.attempts += 1;
        if (stub.down) return Promise.reject(Object.assign(new Error('influx down'), { code: 'ECONNREFUSED' }));
        if (stub.rejection) return Promise.reject(stub.rejection);
        stub.written.push(...lines);
        return Promise.resolve();
      },
    };
  };
  return stub;
}

// influx answers as the client reports them: v2 json, v1.8 json with 'error'
const v2Error = (status, message) => new HttpError(status, 'Error', JSON.stringify({ code: 'unprocessable entity', message }), undefined, 'application/json');
const v1Error = (status, error) => new HttpError(status, 'Bad Request', JSON.stringify({ error }), undefined, 'application/json');

// stands in for an influx server: health passes while `healthy`, writes answer `writeStatus`
async function influxServer() {
  const state = { healthy: true, writeStatus: 204, health: 0, writes: [] };
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      if (req.url.startsWith('/health')) {
        state.health += 1;
        res.writeHead(state.healthy ? 200 : 503, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ name: 'influxdb', status: state.healthy ? 'pass' : 'fail', message: state.healthy ? 'ready' : 'starting', checks: [] }));
      } else if (req.url.startsWith('/api/v2/write')) {
        if (state.writeStatus === 204) state.writes.push(...body.split('\n').filter((l) => l !== ''));
        res.writeHead(state.writeStatus, { 'Content-Type': 'application/json' });
        res.end(state.writeStatus === 204 ? '' : JSON.stringify({ code: 'error', message: `status ${state.writeStatus}` }));
      } else {
        res.writeHead(404);
        res.end();
      }
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  state.url = `http://127.0.0.1:${server.address().port}`;
  state.close = () => new Promise((resolve) => server.close(resolve));
  return state;
}

async function waitFor(condition, description, timeout = 5000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (condition()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.fail(`timed out waiting for ${description}`);
}

describe('influx points', () => {
  it('carries the time of measurement', () => {
    const measured = DateTime.fromISO('2026-11-15T10:00:00.123Z');
    const point = influx.format('environment.outside.pressure', 101325, measured, 'bme280');
    assert.equal(point.time, measured.toMillis());
    assert.match(point.toLineProtocol({ convertTime: (t) => String(t) }), / 1794736800123$/);
  });

  it('falls back to now for a missing or invalid timestamp', () => {
    const before = Date.now();
    const invalid = influx.format('environment.outside.pressure', 101325, DateTime.fromISO('not a date'), '');
    const missing = influx.format('environment.outside.pressure', 101325, undefined, '');
    for (const point of [invalid, missing]) {
      assert.ok(Number.isFinite(point.time));
      assert.ok(point.time >= before && point.time <= Date.now());
    }
  });

  it('restores every tag and the field type from the cache', () => {
    const measured = DateTime.fromISO('2026-11-15T10:00:00Z');
    const points = [
      influx.format('environment.outside.pressure', 101325, measured, 'bme280'),
      influx.format('environment.forecast.today.temperature.minimum', 280.5, measured, 'openweather'),
      influx.format('environment.forecast.description', 'light rain', measured, 'openweather'),
      influx.format('environment.outside.wind.gust', 0, measured, ''),
    ];
    const revived = JSON.parse(JSON.stringify(points)).map(influx.revive);
    const line = (p) => p.toLineProtocol({ convertTime: (t) => String(t) });
    assert.deepEqual(revived.map(line), points.map(line));
  });

  it('replays cache files written before the timestamp fix', () => {
    const legacy = { name: 'pressure', tags: { environment: 'outside', source: 'bme280' }, fields: { value: '101325' }, timestamp: 1794736800000 };
    const point = influx.revive(legacy);
    assert.equal(point.toLineProtocol({ convertTime: (t) => String(t) }), 'pressure,environment=outside,source=bme280 value=101325 1794736800000');
  });
});

describe('influx post and replay', () => {
  const config = (dir) => ({ organization: 'org', bucket: 'bucket', id: 'test', cacheDir: dir });
  const point = (value) => influx.format('environment.outside.pressure', value, DateTime.utc(), 'bme280');

  it('caches exactly the points of a failed post', async () => {
    const dir = createDataDir();
    try {
      const db = stubInflux();
      db.down = true;
      assert.equal(await influx.post(db, [point(1), point(2)], config(dir)), false);
      assert.equal(cachedFiles(dir).length, 1);
      assert.equal(cache.read(cachedFiles(dir)[0], dir).length, 2);
      // nothing left in the buffer, so a flush on stop does not cache them a second time
      influx.flush([], dir);
      assert.equal(cachedFiles(dir).length, 1);
    } finally {
      removeDataDir(dir);
    }
  });

  it('replays the cache after a successful post and removes only confirmed files', async () => {
    const dir = createDataDir();
    try {
      const db = stubInflux();
      db.down = true;
      await influx.post(db, [point(1)], config(dir));
      await influx.post(db, [point(2)], config(dir));
      assert.equal(cachedFiles(dir).length, 2);

      db.down = false;
      assert.equal(await influx.post(db, [point(3)], config(dir)), true);
      assert.equal(cachedFiles(dir).length, 0);
      assert.equal(db.written.length, 3);
      assert.ok(db.written.every((l) => l.includes('source=bme280')));
    } finally {
      removeDataDir(dir);
    }
  });

  it('keeps cache files when the replay fails', async () => {
    const dir = createDataDir();
    try {
      const db = stubInflux();
      cache.push([JSON.parse(JSON.stringify(point(1)))], dir);
      db.down = true;
      assert.equal(await influx.replay(db, config(dir)), false);
      assert.equal(cachedFiles(dir).length, 1);
      db.down = false;
      assert.equal(await influx.replay(db, config(dir)), true);
      assert.equal(cachedFiles(dir).length, 0);
      assert.equal(db.written.length, 1);
    } finally {
      removeDataDir(dir);
    }
  });
});

describe('influx partial writes', () => {
  const config = (dir) => ({ organization: 'org', bucket: 'bucket', id: 'test', cacheDir: dir });
  const point = (value) => influx.format('environment.outside.pressure', value, DateTime.utc(), 'bme280');
  // answers of InfluxDB 2.9.1 (dev setup, 2026-11-19)
  const retention = 'failure writing points to database: partial write: dropped 1 points outside retention policy of duration 24h0m0s - oldest point pressure,environment=outside at 2026-11-16T23:29:26.555Z dropped because it violates a Retention Policy Lower Bound at 2026-11-17T23:29:26.591521014Z, newest point pressure,environment=outside at 2026-11-16T23:29:26.555Z dropped because it violates a Retention Policy Lower Bound at 2026-11-17T23:29:26.591521014Z dropped=1 for database: 0123456789abcdef for retention policy: autogen';
  const conflict = 'failure writing points to database: partial write: field type conflict: input field "value" on measurement "pressure" is type string, already exists as type float dropped=1';

  it('acknowledges points dropped beyond the retention of the bucket (v2)', async () => {
    const dir = createDataDir();
    try {
      const db = stubInflux();
      db.rejection = v2Error(422, retention);
      assert.equal(await influx.post(db, [point(1), point(2)], config(dir)), true);
      assert.deepEqual(cachedFiles(dir), []);
      influx.flush([], dir);
      assert.deepEqual(cachedFiles(dir), []);
    } finally {
      removeDataDir(dir);
    }
  });

  it('removes a replayed cache file whose points are beyond the retention (v1.8)', async () => {
    const dir = createDataDir();
    try {
      const db = stubInflux();
      cache.push([JSON.parse(JSON.stringify(point(1)))], dir);
      cache.push([JSON.parse(JSON.stringify(point(2)))], dir);
      db.rejection = v1Error(400, 'partial write: points beyond retention policy dropped=1');
      assert.equal(await influx.replay(db, config(dir)), true);
      assert.deepEqual(cachedFiles(dir), []);
      assert.equal(db.attempts, 2);
    } finally {
      removeDataDir(dir);
    }
  });

  it('acknowledges points dropped for a field type conflict', async () => {
    const dir = createDataDir();
    try {
      const db = stubInflux();
      db.rejection = v2Error(422, conflict);
      assert.equal(await influx.post(db, [point(1)], config(dir)), true);
      assert.deepEqual(cachedFiles(dir), []);
    } finally {
      removeDataDir(dir);
    }
  });

  it('caches points of any other rejection', async () => {
    const dir = createDataDir();
    try {
      const db = stubInflux();
      db.rejection = v2Error(400, 'unable to parse');
      assert.equal(await influx.post(db, [point(1)], config(dir)), false);
      assert.equal(cachedFiles(dir).length, 1);
      db.rejection = v2Error(503, 'partial write: service unavailable');
      assert.equal(await influx.replay(db, config(dir)), false);
      assert.equal(cachedFiles(dir).length, 1);
    } finally {
      removeDataDir(dir);
    }
  });
});

describe('influx availability', () => {
  // write interval of 0.02 s: first retry after 10 ms, doubling up to 200 ms
  const INTERVAL = 0.02;
  const config = (dir) => ({ organization: 'org', bucket: 'bucket', id: 'test', cacheDir: dir });
  const point = (value) => influx.format('environment.outside.pressure', value, DateTime.utc(), 'bme280');
  const client = (url) => influx.login({ url, token: 'token', timeout: 1000 }, '');

  it('retries while unavailable, doubling the delay up to ten times the write interval', async () => {
    const dir = createDataDir();
    const server = await influxServer();
    const states = [];
    server.healthy = false;
    const monitor = influx.connect(client(server.url), config(dir), INTERVAL, (s) => states.push(s));
    try {
      await waitFor(() => states.length >= 7, 'seven failed checks');
      assert.equal(states[0].first, true);
      assert.ok(states.slice(1).every((s) => !s.first && !s.online));
      assert.deepEqual(states.slice(0, 7).map((s) => s.retry), [10, 20, 40, 80, 160, 200, 200]);
      assert.match(states[0].message, /.+/);
    } finally {
      monitor.stop();
      await server.close();
      removeDataDir(dir);
    }
  });

  it('caches while unavailable, replays once a check passes and stops checking', async () => {
    const dir = createDataDir();
    const server = await influxServer();
    const states = [];
    server.healthy = false;
    const db = client(server.url);
    const monitor = influx.connect(db, config(dir), INTERVAL, (s) => states.push(s));
    try {
      await waitFor(() => states.length > 0, 'the first check');
      assert.equal(states[0].online, false);
      assert.equal(await influx.post(db, [point(1), point(2)], config(dir)), false);
      assert.equal(cachedFiles(dir).length, 1);
      assert.deepEqual(server.writes, []);

      server.healthy = true;
      await waitFor(() => monitor.online, 'influx to be back');
      await waitFor(() => cachedFiles(dir).length === 0, 'the cache to be replayed');
      assert.equal(server.writes.length, 2);
      assert.deepEqual(states.filter((s) => s.online).map((s) => s.retry), [0]);
      const checks = server.health;
      await new Promise((resolve) => setTimeout(resolve, 300));
      assert.equal(server.health, checks);
    } finally {
      monitor.stop();
      await server.close();
      removeDataDir(dir);
    }
  });

  it('switches offline when a write fails for availability reasons', async () => {
    const dir = createDataDir();
    const server = await influxServer();
    const states = [];
    const db = client(server.url);
    const monitor = influx.connect(db, config(dir), INTERVAL, (s) => states.push(s));
    try {
      await waitFor(() => monitor.online, 'the first check');
      assert.deepEqual(states.map((s) => [s.first, s.online]), [[true, true]]);

      server.writeStatus = 503;
      server.healthy = false;
      assert.equal(await influx.post(db, [point(1)], config(dir)), false);
      assert.equal(monitor.online, false);
      assert.equal(states[1].online, false);
      assert.equal(states[1].retry, 10);
      assert.equal(cachedFiles(dir).length, 1);

      server.writeStatus = 204;
      server.healthy = true;
      await waitFor(() => cachedFiles(dir).length === 0, 'the cache to be replayed');
      assert.equal(monitor.online, true);
    } finally {
      monitor.stop();
      await server.close();
      removeDataDir(dir);
    }
  });

  it('replays the cache of a previous run with the first confirmed post, not with the first check', async () => {
    const dir = createDataDir();
    const server = await influxServer();
    const db = client(server.url);
    cache.push([JSON.parse(JSON.stringify(point(1)))], dir);
    const monitor = influx.connect(db, config(dir), INTERVAL, () => {});
    try {
      await waitFor(() => monitor.online, 'the first check');
      await new Promise((resolve) => setTimeout(resolve, 100));
      assert.equal(cachedFiles(dir).length, 1);
      assert.deepEqual(server.writes, []);
      assert.equal(await influx.post(db, [point(2)], config(dir)), true);
      assert.deepEqual(cachedFiles(dir), []);
      assert.equal(server.writes.length, 2);
    } finally {
      monitor.stop();
      await server.close();
      removeDataDir(dir);
    }
  });

  it('stays online when influx rejects a write for other reasons', async () => {
    const dir = createDataDir();
    const server = await influxServer();
    const db = client(server.url);
    const monitor = influx.connect(db, config(dir), INTERVAL, () => {});
    try {
      await waitFor(() => monitor.online, 'the first check');
      server.writeStatus = 401;
      assert.equal(await influx.post(db, [point(1)], config(dir)), false);
      assert.equal(monitor.online, true);
      assert.equal(cachedFiles(dir).length, 1);
    } finally {
      monitor.stop();
      await server.close();
      removeDataDir(dir);
    }
  });

  it('no longer reports or checks once stopped', async () => {
    const dir = createDataDir();
    const server = await influxServer();
    const states = [];
    server.healthy = false;
    const monitor = influx.connect(client(server.url), config(dir), INTERVAL, (s) => states.push(s));
    monitor.stop();
    try {
      await new Promise((resolve) => setTimeout(resolve, 200));
      assert.deepEqual(states, []);
      assert.ok(server.health <= 1);
    } finally {
      await server.close();
      removeDataDir(dir);
    }
  });

  it('reports a missing client once without retrying', async () => {
    const states = [];
    const monitor = influx.connect(undefined, config(''), INTERVAL, (s) => states.push(s));
    await new Promise((resolve) => setTimeout(resolve, 100));
    monitor.stop();
    assert.equal(states.length, 1);
    assert.deepEqual([states[0].first, states[0].online, states[0].retry], [true, false, 0]);
  });
});

describe('influx health', () => {
  it('reports a failure to the callback when influx is unreachable', async () => {
    const db = influx.login({ url: 'http://127.0.0.1:1', token: 'token', timeout: 1000 }, '');
    let result = null;
    await influx.health(db, (client, res) => { result = res; });
    assert.equal(result.status, 'fail');
  });

  it('reports a failure to the callback without a client', async () => {
    let result = null;
    await influx.health(undefined, (client, res) => { result = res; });
    assert.equal(result.status, 'fail');
  });
});

describe('influx path configuration', () => {
  it('re-reads the file on every call', () => {
    const dir = createDataDir();
    try {
      const file = path.join(dir, 'pathconfig.json');
      influx.save(dir, 'pathconfig.json', [{ path: 'environment.outside.pressure' }]);
      assert.equal(influx.config(file).length, 1);
      influx.save(dir, 'pathconfig.json', [{ path: 'environment.outside.pressure' }, { path: 'environment.outside.temperature' }]);
      assert.equal(influx.config(file).length, 2);
      fs.writeFileSync(file, '{ invalid');
      assert.deepEqual(influx.config(file), []);
      assert.deepEqual(influx.config(path.join(dir, 'missing.json')), []);
    } finally {
      removeDataDir(dir);
    }
  });
});
