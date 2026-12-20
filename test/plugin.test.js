const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');

const pluginFactory = require('../index');

describe('plugin', () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'signalk-barograph-'));
  // unreachable endpoints keep the baseline check offline: influx health fails and the plugin stays idle
  const unreachable = 'http://127.0.0.1:1';
  const app = {
    debug: () => {},
    error: () => {},
    setPluginStatus: () => {},
    setPluginError: () => {},
    getDataDirPath: () => dataDir,
    getSelfPath: () => undefined,
    readPluginOptions: () => ({ configuration: {} }),
    savePluginOptions: (options, callback) => callback && callback(),
    handleMessage: () => {},
    subscriptionmanager: {
      subscribe: () => {},
    },
  };
  const plugin = pluginFactory(app);

  after(() => {
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  it('has required interface', () => {
    assert.equal(typeof plugin.start, 'function');
    assert.equal(typeof plugin.stop, 'function');
    assert.ok(plugin.id);
  });

  it('offers the field of the read bucket, average by default', () => {
    const schema = typeof plugin.schema === 'function' ? plugin.schema() : plugin.schema;
    assert.equal(schema.properties.readField.type, 'string');
    assert.equal(schema.properties.readField.default, 'average');
  });

  it('starts and stops without error', () => {
    plugin.start({ influxUri: unreachable, influxToken: 'token' }, () => {});
    plugin.stop();
  });
});

describe('plugin without influx', () => {
  const unreachable = 'http://127.0.0.1:1';
  const options = () => ({ influxUri: unreachable, influxToken: 'token', loadFrequency: 1 });

  function createApp(dataDir) {
    const app = {
      errors: [],
      statuses: [],
      subscriptions: 0,
      onDelta: null,
      debug: () => {},
      error: () => {},
      setPluginStatus: (status) => app.statuses.push(status),
      setPluginError: (error) => app.errors.push(error),
      getDataDirPath: () => dataDir,
      getSelfPath: () => undefined,
      readPluginOptions: () => ({ configuration: {} }),
      savePluginOptions: (opts, callback) => callback && callback(),
      handleMessage: () => {},
      subscriptionmanager: {
        subscribe: (subscription, unsubscribes, onError, onDelta) => {
          app.subscriptions += 1;
          app.onDelta = onDelta;
          unsubscribes.push(() => {});
        },
      },
    };
    return app;
  }

  // influx stand-in: health passes while `healthy`, confirmed writes are recorded, other `writeStatus` reject them
  async function influxServer(writeStatus = 204) {
    const state = { healthy: true, health: 0, writes: [], writeStatus };
    const server = http.createServer((req, res) => {
      let body = '';
      req.on('data', (chunk) => { body += chunk; });
      req.on('end', () => {
        if (req.url.startsWith('/health')) {
          state.health += 1;
          res.writeHead(state.healthy ? 200 : 503, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ name: 'influxdb', status: state.healthy ? 'pass' : 'fail', message: 'starting', checks: [] }));
        } else if (state.writeStatus === 204) {
          state.writes.push(...body.split('\n').filter((l) => l !== ''));
          res.writeHead(204);
          res.end();
        } else {
          res.writeHead(state.writeStatus, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ code: 'invalid', message: 'rejected' }));
        }
      });
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    state.url = `http://127.0.0.1:${server.address().port}`;
    state.close = () => new Promise((resolve) => server.close(resolve));
    return state;
  }

  const delta = (value) => ({
    updates: [{ $source: 'test.source', timestamp: new Date().toISOString(), values: [{ path: 'environment.outside.pressure', value }] }],
  });

  async function waitFor(condition, timeout = 5000) {
    const deadline = Date.now() + timeout;
    while (!condition() && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 25));
    assert.ok(condition(), 'timed out waiting for the condition');
  }

  it('reports the failed influx connection and keeps publishing predictions', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'signalk-barograph-'));
    const app = createApp(dataDir);
    const plugin = pluginFactory(app);
    try {
      plugin.start(options(), () => {});
      await waitFor(() => app.errors.length > 0);
      assert.match(app.errors[0], /Influx/);
      assert.equal(app.subscriptions, 1);
    } finally {
      plugin.stop();
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('shows the reason of the failed influx connection', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'signalk-barograph-'));
    const app = createApp(dataDir);
    const plugin = pluginFactory(app);
    try {
      plugin.start(options(), () => {});
      await waitFor(() => app.errors.length > 0);
      // the reason as error, what the plugin does meanwhile as status
      assert.match(app.errors[0], /^Failed to connect to Influx \(.+\)$/);
      await waitFor(() => /^Publishing predictions, caching data, next check in \d+s$/.test(app.statuses.at(-1)));
      // retries update the status only - the same reason is reported once
      await waitFor(() => app.statuses.filter((s) => /^Publishing predictions/.test(s)).length >= 2);
      assert.equal(app.errors.length, 1);
    } finally {
      plugin.stop();
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('raises failing writes of the offline cache on the plugin state', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'signalk-barograph-'));
    // influx is healthy but rejects writes - the replay of the cache fails
    const server = await influxServer(400);
    const old = Date.now() - 20 * 24 * 60 * 60 * 1000;
    const cached = [{ name: 'pressure', tags: { environment: 'outside' }, fields: { value: '101325' }, time: old }];
    fs.writeFileSync(path.join(dataDir, `${old}-0.cached.json`), JSON.stringify(cached));
    const app = createApp(dataDir);
    const plugin = pluginFactory(app);
    try {
      plugin.start({ ...options(), influxUri: server.url }, () => {});
      await waitFor(() => app.errors.length > 0);
      assert.match(app.errors[0], /^Influx writes failing - offline cache 1 file\(s\)/);
    } finally {
      plugin.stop();
      await server.close();
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('replays an old cache after a long stop without raising an error', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'signalk-barograph-'));
    // points flushed on the last stop, 20 days ago - influx is available
    const server = await influxServer();
    const old = Date.now() - 20 * 24 * 60 * 60 * 1000;
    const cached = [{ name: 'pressure', tags: { environment: 'outside' }, fields: { value: '101325' }, time: old }];
    fs.writeFileSync(path.join(dataDir, `${old}-0.cached.json`), JSON.stringify(cached));
    const cachedFiles = () => fs.readdirSync(dataDir).filter((f) => f.endsWith('.cached.json'));
    const app = createApp(dataDir);
    const plugin = pluginFactory(app);
    try {
      plugin.start({ ...options(), influxUri: server.url }, () => {});
      // replayed with the first write interval, although no data arrived meanwhile
      await waitFor(() => cachedFiles().length === 0);
      assert.ok(server.writes.some((l) => l.startsWith('pressure,') && l.endsWith(` ${old}`)));
      await waitFor(() => app.statuses.at(-1) === 'Started');
      assert.deepEqual(app.errors, []);
      // a small cache is not worth a note on the plugin state - shown from a tenth of the size limit
      assert.ok(!app.statuses.some((s) => /offline cache/.test(s)), app.statuses.join(' | '));
    } finally {
      plugin.stop();
      await server.close();
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('clears the error of failing writes once the cache is replayed', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'signalk-barograph-'));
    // influx is healthy, but rejects the writes at first - the replay fails
    const server = await influxServer(400);
    const now = Date.now();
    const cached = [{ name: 'pressure', tags: { environment: 'outside' }, fields: { value: '101325' }, time: now }];
    fs.writeFileSync(path.join(dataDir, `${now}-0.cached.json`), JSON.stringify(cached));
    const app = createApp(dataDir);
    const plugin = pluginFactory(app);
    try {
      plugin.start({ ...options(), influxUri: server.url }, () => {});
      await waitFor(() => app.errors.length > 0);
      assert.match(app.errors[0], /^Influx writes failing - offline cache 1 file\(s\)/);
      const failedAt = app.statuses.length;

      server.writeStatus = 204;
      await waitFor(() => app.statuses.length >= failedAt + 2);
      // the error kept by the server as last error is removed with an empty status before 'Started'
      assert.deepEqual(app.statuses.slice(failedAt), ['', 'Started']);
      assert.equal(app.errors.length, 1);
    } finally {
      plugin.stop();
      await server.close();
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('caches while influx is not available and replays once it is back, subscribed once', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'signalk-barograph-'));
    const server = await influxServer();
    server.healthy = false;
    const app = createApp(dataDir);
    const plugin = pluginFactory(app);
    const cachedFiles = () => fs.readdirSync(dataDir).filter((f) => f.endsWith('.cached.json'));
    try {
      plugin.start({ ...options(), influxUri: server.url }, () => {});
      await waitFor(() => app.errors.length > 0 && app.onDelta);
      assert.match(app.errors[0], /^Failed to connect to Influx/);
      app.onDelta(delta(101300));
      await waitFor(() => cachedFiles().length > 0);
      assert.deepEqual(server.writes, []);

      server.healthy = true;
      await waitFor(() => server.writes.some((l) => l.startsWith('pressure,') && l.includes('value=101300')));
      await waitFor(() => cachedFiles().length === 0);
      // the cache is shown until the next write interval after the replay
      await waitFor(() => app.statuses[app.statuses.length - 1] === 'Started');
      assert.equal(app.statuses[app.statuses.length - 1], 'Started');
      // the error of the outage is cleared on the server (empty status) when influx is back
      assert.ok(app.statuses.includes(''));
      assert.equal(app.subscriptions, 1);

      app.onDelta(delta(101310));
      await waitFor(() => server.writes.some((l) => l.includes('value=101310')));
    } finally {
      plugin.stop();
      await server.close();
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('stops checking influx when stopped', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'signalk-barograph-'));
    const server = await influxServer();
    server.healthy = false;
    const app = createApp(dataDir);
    const plugin = pluginFactory(app);
    try {
      plugin.start({ ...options(), influxUri: server.url }, () => {});
      await waitFor(() => app.errors.length > 0);
      plugin.stop();
      const errors = app.errors.length;
      const checks = server.health;
      server.healthy = true;
      await new Promise((resolve) => setTimeout(resolve, 1500));
      assert.equal(app.errors.length, errors);
      assert.equal(server.health, checks);
      assert.ok(!app.statuses.includes('Started'));
    } finally {
      plugin.stop();
      await server.close();
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('does not subscribe when stopped before the influx health check completed', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'signalk-barograph-'));
    const app = createApp(dataDir);
    const plugin = pluginFactory(app);
    try {
      plugin.start(options(), () => {});
      plugin.stop();
      // a quick restart: only the health check of the second start may subscribe
      plugin.start(options(), () => {});
      await waitFor(() => app.errors.length > 0);
      await new Promise((resolve) => setTimeout(resolve, 200));
      assert.equal(app.subscriptions, 1);
    } finally {
      plugin.stop();
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });
});
