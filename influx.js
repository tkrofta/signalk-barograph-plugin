/* 
    Copyright © 2026 Inspired Technologies. All Rights Reserved.

    Licensed under the Apache License, Version 2.0 (the "License");
    you may not use this file except in compliance with the License.
    You may obtain a copy of the License at

        http://www.apache.org/licenses/LICENSE-2.0

    Unless required by applicable law or agreed to in writing, software
    distributed under the License is distributed on an "AS IS" BASIS,
    WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
    See the License for the specific language governing permissions and
    limitations under the License.
*/

const { InfluxDB, Point, canRetryHttpCall, setLogger } = require('@influxdata/influxdb-client')
const { HealthAPI } = require('@influxdata/influxdb-client-apis')
const { DateTime } = require('luxon')
const fs = require('fs')
const path = require('path')
const cache = require('./cache')
const log = require("debug")("signalk-barograph:influx")

const BatchSize = 5000
const FirstRetry = 0.5      // first availability check after half of the write interval ...
const MaxRetry = 10         // ... doubling up to ten times the write interval

let cacheDir = ''
let cacheBuffer = []        // points posted but not yet confirmed - cached on flush (plugin stop)
let replaying = false
const monitors = new WeakMap()  // influx client -> availability monitor (connect)

// messages of the influx client go to the debug log instead of the console: a failed write is reported by post()
// and its points are cached - 'Retry buffer closed with N items that were not written' would only repeat it
const clientLog = (message, err) => log(`client: ${message}${err ? ` ${err.message || err}` : ''}`)
setLogger({ error: clientLog, warn: clientLog })

// keep posted points until they are confirmed or cached - post() buffers its points itself
function buffer(metrics) {
    if (Array.isArray(metrics))
        metrics.forEach(m => cacheBuffer.push(m))
}

// drop confirmed or cached points from the buffer
function release(metrics) {
    const done = new Set(metrics)
    cacheBuffer = cacheBuffer.filter(p => !done.has(p))
}

function flush(metrics, cachedir) {
    if (cachedir)
      cacheDir = cachedir
    if (metrics)
      buffer(metrics)
    if (cacheBuffer.length > 0 && cache.push(cacheBuffer, cacheDir))
      cacheBuffer = []
    return []
  }

// read a json configuration file - re-read on every call (no require cache), [] if missing or invalid
function config(configfile, interval) {
    if (!configfile || !fs.existsSync(configfile))
        return []
    try {
        const configPaths = JSON.parse(fs.readFileSync(configfile, 'utf8'))
        return Array.isArray(configPaths) ? configPaths : []
    } catch (err) {
        log(`Invalid configuration ${configfile}: ${err.message}`)
        return []
    }
}

function reconfig (path, config) {
    if (config.includes(':')){
      const param = config.split(':')
      const res = reconfig(path, param[0])
      return reconfig(res, param[1]) 
    }
    else if (config.includes('|>')) {
      // replace
      const param = config.split('|>')
      return path.replace(param[0], param[1])
    } else if (config.includes('+>')) {
      // add
      const param = config.split('+>')
      return param[0]+path+"."+param[1]
    } else if (config.includes('~')) {
      // switch+embed
      const param = config.split('~')
      const rotate = '*.'+path.split('.*')[0]+path.split('.*')[1]
      return param[0]+rotate+param[1]
    } else if (config.includes('^')) {
        // lookup
        return config    
    }
    return null
}

function match(paths, actual)
{
    if (!Array.isArray(paths))
        return ''

    let found = ''
    paths.forEach(p => {
        let p1 = p.split('.')
        let p2 = actual.split('.')
        let i = 0

        while (i<p1.length)
        {
            if (p1[i]!=='*' && p1[i]!==p2[i])
                break;
            if (i===p1.length-1)
                found = p;
            i++
        }
    })

    return found
}

function save(dir, file, content) {
    fs.writeFileSync(path.join(dir, file), JSON.stringify(content).concat("\n"))
    return file
}

function check(dir, file) {
    return fs.existsSync(path.join(dir, file));
}

function login(clientOptions, cachedir) {
    try {
        const influxDB = new InfluxDB(clientOptions)
        cacheDir = cachedir
        log("Influx Login successful")
        return influxDB
    } catch (err) {
        log("Error logging into influx: "+err)         
    }
}

// single health check - the callback receives { status: 'pass' } or { status: 'fail', message } in any case
async function health (influxDB, callback) {
    if (!influxDB) {
        log("Influx healthCheck: No client!")
        return callback(influxDB, { status: 'fail', message: 'no influx client' })
    }

    log("Determining influx health")
    const healthAPI = new HealthAPI(influxDB)

    let result
    try {
        result = await healthAPI.getHealth()
        log('healthCheck: ' + (result.status === 'pass' ? 'OK' : 'NOT OK'))
    } catch (error) {
        log("HealthCheck "+error)
        result = { status: 'fail', message: error.message }
    }
    return callback(influxDB, result)
}

// availability of influx - checked right away, then again while it is unavailable: the first retry after half of
// the write interval (s), doubling up to ten times the write interval; a passing check stops the retries and replays
// the cache (on start: the first confirmed post does), a write failing for availability reasons (network, timeout,
// 404, 429, 5xx) starts them again.
// While unavailable, post() caches the points right away - a plugin keeps posting on its write interval.
// onState({ first, online, message, retry }) is called with the first result, on every change and on every failed
// retry (retry: ms until the next check, 0 if there is none); stop() ends the checks, a pending check no longer reports.
function connect (influxDB, config, interval, onState) {
    const seconds = interval > 0 ? interval : 30
    const monitor = {
        online: false,
        first: true,
        stopped: false,
        delay: 0,               // current retry delay in ms - reset once a write is confirmed
        timer: undefined,
        stop: () => {
            monitor.stopped = true
            clearTimeout(monitor.timer)
            monitor.timer = undefined
            if (influxDB)
                monitors.delete(influxDB)
        }
    }

    function report (message) {
        if (monitor.stopped)
            return
        const state = { first: monitor.first, online: monitor.online, message: message || '', retry: monitor.timer ? monitor.delay : 0 }
        monitor.first = false
        try {
            onState(state)
        } catch (err) {
            log(`Influx state handler failed: ${err.message}`)
        }
    }

    function retry () {
        monitor.delay = monitor.delay ? Math.min(2 * monitor.delay, MaxRetry * seconds * 1000) : FirstRetry * seconds * 1000
        clearTimeout(monitor.timer)
        monitor.timer = setTimeout(check, monitor.delay)
        log(`Influx not available - next check in ${monitor.delay / 1000}s`)
    }

    function check () {
        monitor.timer = undefined
        return health(influxDB, (db, result) => {
            if (monitor.stopped)
                return
            if (result && result.status === 'pass') {
                const first = monitor.first
                const changed = !monitor.online
                monitor.online = true
                if (changed)
                    report()
                // back after an outage: replay right away - on start the first confirmed post replays the cache,
                // keeping the replay out of the busy server start
                return first ? true : replay(influxDB, config)
            }
            monitor.online = false
            // without a client the configuration is incomplete - checking again cannot help
            if (influxDB)
                retry()
            report(result && result.message ? result.message : 'health check failed')
        })
    }

    // a write failed for availability reasons - cache and check until influx is back
    monitor.offline = (err) => {
        if (monitor.stopped || !monitor.online)
            return
        monitor.online = false
        retry()
        report(err && err.message ? err.message : 'write failed')
    }

    if (influxDB)
        monitors.set(influxDB, monitor)
    check()
    return monitor
}

// influx kept part of the write and dropped the rest for good (points beyond the retention of the bucket, field type
// conflict, ...): v2 answers 422, v1.8 400, both 'partial write: ... dropped=N' - writing them again is dropped again
function dropped (err) {
    if (!err || (err.statusCode !== 400 && err.statusCode !== 422))
        return false
    return `${err.message || ''} ${err.body || ''}`.includes('partial write')
}

// a confirmed write resets the retry delay, an unavailable influx switches the monitor offline
function confirmed (influxdb) {
    const monitor = influxdb ? monitors.get(influxdb) : undefined
    if (monitor)
        monitor.delay = 0
}

function failed (influxdb, err) {
    const monitor = influxdb ? monitors.get(influxdb) : undefined
    if (monitor && canRetryHttpCall(err))
        monitor.offline(err)
}

// rebuild a point read from the cache - tags and fields are kept as serialized (line protocol encoded),
// so every tag and the field type survive the round trip; files written before 2026-11 carry 'timestamp'
function revive (p) {
    const point = new Point(p.name)
    point.tags = Object.assign({}, p.tags)
    point.fields = Object.assign({}, p.fields)
    const time = p.time !== undefined ? p.time : p.timestamp
    if (time !== undefined)
        point.timestamp(time)
    return point
}

// write points - resolves once influx confirmed them or dropped part of them for good, rejects otherwise
// (no retention is assumed here - influx decides, the retention of the bucket may differ from any configuration)
function write (influxdb, points, config) {
    // [Required] Organization | Empty for 1.8.x
    // [Required] Bucket | Database/Retention Policy
    // Precision of timestamp. [`ns`, `us`, `ms`, `s`]. The default would be `ns` for other data
    const writeAPI = influxdb.getWriteApi(config.organization, config.bucket, 'ms')
    writeAPI.useDefaultTags({id: config.id})
    points.forEach(p => writeAPI.writePoint(p))
    return writeAPI.close()
        .catch(err => {
            if (!dropped(err))
                throw err
            const count = /dropped=(\d+)/.exec(`${err.message || ''} ${err.body || ''}`)
            log(`Influx dropped ${count ? count[1] : 'some'} of ${points.length} point(s), the others are written: ${err.message}`)
        })
        .then(() => confirmed(influxdb))
}

// replay cached files one by one - a file is only removed once all its points are confirmed
async function replay (influxdb, config) {
    if (replaying)
        return true
    const files = cache.load(config.cacheDir)
    if (files === false)
        return true
    replaying = true
    log(`Replaying ${files.length} cached file(s) to influx`)
    try {
        for (const file of files) {
            const points = cache.read(file, config.cacheDir).map(revive)
            for (let i = 0; i < points.length; i += BatchSize)
                await write(influxdb, points.slice(i, i + BatchSize), config)
            cache.remove(file, config.cacheDir)
            log(`Replayed ${points.length} cached data point(s) from ${file}`)
        }
        return true
    } catch (err) {
        log(`Replay stopped, cached data kept: ${err.message}`)
        failed(influxdb, err)
        return false
    } finally {
        replaying = false
    }
}

// post points - confirmed points trigger the replay of the cache, failed points are cached;
// the points stay buffered until confirmed or cached (flushed on plugin stop)
function post (influxdb, metrics, config) {
    if (!Array.isArray(metrics) || metrics.length === 0)
        return Promise.resolve(true)
    buffer(metrics)
    // influx not available (connect) - cached right away, replayed once a check passes
    const monitor = influxdb ? monitors.get(influxdb) : undefined
    if (!influxdb || (monitor && !monitor.online)) {
        if (cache.push(metrics, config.cacheDir))
            release(metrics)
        return Promise.resolve(false)
    }
    const measurements = {}
    metrics.forEach(p => {
        measurements[p.name] = (measurements[p.name] ? measurements[p.name]+1 : 1)
    })
    return write(influxdb, metrics, config)
        .then(() => {
            log(measurements)
            release(metrics)
            return replay(influxdb, config)
        })
        .catch(err => {
            log(`Metrics not written due to ${err.message}`)
            // cache exactly the failed points - other posts may still be in flight
            if (cache.push(metrics, config.cacheDir))
                release(metrics)
            failed(influxdb, err)
            return false
        })
}

function format (path, values, timestamp, skSource) {
    if (values === null){
        return null
    }

    //Set variables for metric
    let point = null

    // Get correct measurement based on path based on path config
    const skPath = path.split('.')

    switch (skPath.length) {
        case 6:
            // extended - use double tagging
            switch (typeof values) {
                case 'string':
                    point = new Point(skPath[4])
                    .tag(skPath[0], skPath[1])
                    .tag(skPath[2], skPath[3])
                    .stringField(skPath[5], values)    
                    break;
                case 'object':
                    point = new Point(skPath[4])
                    .tag(skPath[0], skPath[1])
                    .tag(skPath[2], skPath[3])
                    .stringField(skPath[5], JSON.stringify(values))  
                    break;
                case 'boolean':
                    point = new Point(skPath[4])
                    .tag(skPath[0], skPath[1])
                    .tag(skPath[2], skPath[3])
                    .booleanField(skPath[5], values)
                    break;
                default:
                    if (!isNaN(values))
                        point = new Point(skPath[4])
                        .tag(skPath[0], skPath[1])
                        .tag(skPath[2], skPath[3])
                        .floatField(skPath[5], values)
                    break;
            }
            break;
        case 5:
            // extended - use double tagging
            switch (typeof values) {
                case 'string':
                    point = new Point(skPath[3])
                    .tag(skPath[0], skPath[1])
                    .tag(skPath[1], skPath[2])
                    .stringField(skPath[4], values)    
                    break;
                case 'object':
                    point = new Point(skPath[3])
                    .tag(skPath[0], skPath[1])
                    .tag(skPath[1], skPath[2])
                    .stringField(skPath[4], JSON.stringify(values))  
                    break;
                case 'boolean':
                    point = new Point(skPath[3])
                    .tag(skPath[0], skPath[1])
                    .tag(skPath[1], skPath[2])
                    .booleanField(skPath[4], values)
                    break;
                default:
                    if (!isNaN(values))
                        point = new Point(skPath[3])
                        .tag(skPath[0], skPath[1])
                        .tag(skPath[1], skPath[2])
                        .floatField(skPath[4], values)
                    break;
            }
            break;
        case 4:
            // default
            switch (typeof values) {
                case 'string':
                    point = new Point(skPath[2])
                    .tag(skPath[0], skPath[1])
                    .stringField(skPath[3], values)    
                    break;
                case 'object':
                    point = new Point(skPath[2])
                    .tag(skPath[0], skPath[1])
                    .stringField(skPath[3], JSON.stringify(values))  
                    break;
                case 'boolean':
                    point = new Point(skPath[2])
                    .tag(skPath[0], skPath[1])
                    .booleanField(skPath[3], values)
                    break;
                default:
                    if (!isNaN(values))
                        point = new Point(skPath[2])
                        .tag(skPath[0], skPath[1])
                        .floatField(skPath[3], values)
                    break;
            }
            break;
        case 3:
            // default
            switch (typeof values) {
                case 'string':
                    point = new Point(skPath[2])
                    .tag(skPath[0], skPath[1])
                    .stringField('value', values)    
                    break;
                case 'object':
                    point = new Point(skPath[2])
                    .tag(skPath[0], skPath[1])
                    .stringField('value', JSON.stringify(values))  
                    break;
                case 'boolean':
                    point = new Point(skPath[2])
                    .tag(skPath[0], skPath[1])
                    .booleanField('value', values)
                    break;
                default:
                    if (!isNaN(values))
                        point = new Point(skPath[2])
                        .tag(skPath[0], skPath[1])
                        .floatField('value', values)
                    break;
            }
            break;
        case 2:
            // to be verified
            switch (typeof values) {
                case 'string':
                    point = new Point(skPath[1])
                    .tag(skPath[0], '')
                    .stringField('value', values)    
                    break;
                case 'object':
                    point = new Point(skPath[1])
                    .tag(skPath[0], '')
                    .stringField('value', JSON.stringify(values))  
                    break;
                case 'boolean':
                    point = new Point(skPath[1])
                    .tag(skPath[0], '')
                    .booleanField('value', values)
                    break;
                default:
                    if (!isNaN(values))
                        point = new Point(skPath[1])
                        .tag(skPath[0], '')
                        .floatField('value', values)
                    break;
            }
            break;
        case 1:
        default:
            // invalid
            break;
    }

    // return with timestamp and source tag if available
    if (point===null)
        return null
    if (skSource && skSource!=='')
        point.tag('source', skSource)
    // time of measurement in ms (write precision) - falls back to now for a missing or invalid timestamp
    const millis = timestamp && typeof timestamp.toMillis === 'function' ? timestamp.toMillis() : NaN
    point.timestamp(Number.isFinite(millis) ? millis : DateTime.utc().toMillis())
    return point
}

module.exports = {
    login,      // login to InfluxDB
    health,     // check InfluxDB health once
    connect,    // check InfluxDB health and retry while unavailable
    config,     // create default configuration
    reconfig,   // modify config  record
    match,      // find dynamics path matching actual config path
    check,      // check if config file exists
    save,       // save configuration to file
    flush,      // flush the buffer to cache
    post,       // post to InfluxDB, cache on failure, replay cache on success
    replay,     // replay cached files to InfluxDB
    revive,     // rebuild a cached point
    format      // format measurement before sending
}