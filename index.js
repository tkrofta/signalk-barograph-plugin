/*
   Copyright © 2026 Inspired Technologies. Rights Reserved.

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

'use strict'
const log = require('debug')('signalk-barograph')
const path = require('path')
const { getSourceId } = require('@signalk/signalk-schema')
const { DateTime } = require('luxon');
const influx = require("./influx")
const cache = require("./cache")
const barometer = require("./barometer")
const history = require("./history")
const openApi = require("./openApi.json")
const convert = require("./skunits")
const WAITING = 'waiting ...'
const DEFAULT_CONFIG = 'pathconfig.json'
const INTERVAL = 1000
// forecast trace of the app - from the Open-Meteo plugin, if installed and enabled
const FORECAST = { plugin: 'openmeteo-signalk', path: 'environment.forecast.pressure', measure: 'pressure', hours: 3 }

// path configuration written when the plugin has none configured
function defaultPaths() {
    const hourly = 60*60*INTERVAL
    return [
        { path: 'environment.forecast.time', period: 10*INTERVAL, policy: "fixed" },
        { path: 'environment.outside.temperature', policy: "instant", minPeriod: INTERVAL, trend: "temperature" },
        { path: 'environment.forecast.temperature', period: hourly, policy: "fixed" },
        { path: 'environment.forecast.temperature.minimum', period: hourly, policy: "fixed" },
        { path: 'environment.forecast.temperature.maximum', period: hourly, policy: "fixed" },
        { path: 'environment.forecast.today.temperature.minimum', period: hourly, policy: "fixed" },
        { path: 'environment.forecast.today.temperature.maximum', period: hourly, policy: "fixed" },
        { path: 'environment.forecast.temperature.feelslike', period: hourly, policy: "fixed" },
        { path: 'environment.outside.pressure', policy: "instant", minPeriod: INTERVAL, trend: "pressure" },
        { path: 'environment.forecast.pressure', period: hourly, policy: "fixed" },
        { path: 'environment.outside.humidity', policy: "instant", minPeriod: INTERVAL },
        { path: 'environment.outside.relativeHumidity', policy: "instant", minPeriod: INTERVAL, config: 'relativeHumidity|>humidity' },
        { path: 'environment.forecast.relativeHumidity', period: hourly, policy: "fixed", config: 'relativeHumidity|>humidity' },
        { path: 'environment.forecast.description', period: hourly, policy:"fixed" },
        { path: 'environment.forecast.wind.direction', period: hourly, policy:"fixed" },
        { path: 'environment.forecast.wind.speed', period: hourly, policy:"fixed" },
        { path: 'environment.forecast.wind.gust', period: hourly, policy:"fixed" },
        { path: 'environment.forecast.weather.visibility', period: hourly, policy:"fixed" },
        { path: 'environment.forecast.weather.clouds', period: hourly, policy:"fixed" },
        { path: 'environment.forecast.weather.uvindex', period: hourly, policy:"fixed" },
        { path: 'environment.forecast.weather.icon', period: hourly, policy:"fixed" },
        { path: 'environment.forecast.weather.code', period: hourly, policy:"fixed" },
        { path: 'environment.wind.directionTrue', period: 10*INTERVAL, policy: "fixed", trend: "winddir", config: "wind.directionTrue|>outside.wind.direction" },
        { path: 'environment.outside.wind.direction', policy :"instant", minPeriod: INTERVAL, trend: "winddir" },
        { path: 'environment.outside.wind.speed', policy :"instant", minPeriod: INTERVAL },
        { path: 'environment.outside.wind.gust', policy :"instant", minPeriod: INTERVAL },
        { path: 'navigation.gnss.antennaAltitude', period: 60*INTERVAL, policy: 'fixed', trend:'altitude' },
        { path: 'navigation.position', period: 60*INTERVAL, policy: 'fixed', trend: 'position' }
    ]
}

// path configuration written when the configured file is missing or empty
function minimalPaths() {
    return [
        { path: 'environment.outside.temperature', policy: "instant", minPeriod: INTERVAL, trend: "temperature" },
        { path: 'environment.outside.pressure', policy: "instant", minPeriod: INTERVAL, trend: "pressure" },
        { path: 'environment.outside.humidity', policy: "instant", minPeriod: INTERVAL },
        { path: 'environment.outside.relativeHumidity', policy: "instant", minPeriod: INTERVAL, config: 'relativeHumidity|>humidity' },
        { path: 'environment.wind.directionTrue', period: 10*INTERVAL, policy: "fixed", trend: "winddir", config: "wind.directionTrue|>outside.wind.direction" },
        { path: 'environment.outside.wind.direction', policy :"instant", minPeriod: INTERVAL, trend: "winddir" },
        { path: 'environment.outside.wind.speed', policy :"instant", minPeriod: INTERVAL },
        { path: 'environment.outside.wind.gust', policy :"instant", minPeriod: INTERVAL },
        { path: 'navigation.gnss.antennaAltitude', period: 60*INTERVAL, policy: 'fixed', trend:'altitude' },
        { path: 'navigation.position', period: 60*INTERVAL, policy: 'fixed', trend: 'position' }
    ]
}

function isEmpty(value) {
    return value===undefined || value===null || value===WAITING ||
        (typeof value==="object" && Object.keys(value).length===0)
}

module.exports = function (app) {

    var plugin = {};
    var influxConfig = {
        initialized: false
    };

    plugin.id = 'signalk-barograph'
    plugin.name = 'Barograph powered by SignalK'
    plugin.description = 'Plugin to provide data & graphics for aggregated environmental information using influxdb (pressure, temperature, humidity)'

    var unsubscribes = []
    let timerId
    let metrics = []
    let pathConfig = {}
    let valueConfig = {}
    let running = false         // guards the asynchronous influx health check against an early stop
    let forecastReason = null   // last logged reason of the forecast trace availability
    let generation = 0          // ... and against a check of a previous start completing after a restart
    let reported = ''           // last plugin status set from the offline cache
    let reportedError = false   // ... raised as plugin error
    let influxError = ''        // last influx error reported - once per outage and reason

    // plugin status from the offline cache, while influx is available: a cache being replayed is shown as status from
    // a tenth of its size limit (cache.usage warning) - no error, however old or large (eg. after a long stop); raised
    // as error only while writes or the replay fail (written: false) or once data had to be dropped. A resolved error
    // is removed with an empty status first - the server keeps the last error next to any later status.
    function reportCache(written = true) {
        const state = cache.usage(influxConfig.cacheDir)
        const failing = written===false
        const error = failing || state.pruned > 0
        const message = failing ? `Influx writes failing${state.files > 0 ? ` - offline cache ${state.message}` : ''}` :
            error ? `Offline cache ${state.message}` :
            state.files===0 || !state.warning ? 'Started' : `Started - replaying offline cache ${state.message}`
        if (message===reported)
            return
        if (reportedError && !error)
            app.setPluginStatus('')
        reported = message
        reportedError = error
        if (error)
            app.setPluginError(message)
        else
            app.setPluginStatus(message)
    }

    function source(update) {
        if (update['$source']) {
          return update['$source']
        } else if (update['source']) {
          return getSourceId(update['source'])
        }
        return ''
    }

    // timestamp for forecast paths - the time the forecast is valid for, from the same source if it published one
    // (several forecast plugins or models publish environment.forecast.time for different hours)
    function forecastTime(timestamp, src) {
        const own = src && influxConfig.forecastTimes && influxConfig.forecastTimes[src]
        if (own && own.isValid)
            return own.toUTC()
        const fctime = app.getSelfPath('environment.forecast.time')
        if (fctime && fctime.value && fctime.value!==WAITING) {
            const time = DateTime.fromISO(fctime.value)
            if (time.isValid)
                return time.toUTC()
        }
        if (influxConfig.currentForecast && influxConfig.currentForecast.isValid)
            return influxConfig.currentForecast.toUTC()
        return timestamp
    }

    // influx availability (influx.connect): subscribed once on the first result, whether influx is available or not -
    // while it is not, the data is cached and checked again, predictions are published in any case
    function onInflux(influxDB, state, started) {
        if (!running || started!==generation) {
            log('Plugin stopped before influx health check completed - not subscribing')
            return
        }
        influxConfig.online = state.online
        if (state.first)
            subscribe(influxDB)
        if (state.online) {
            log({
                organization: influxConfig.organization,
                buckets: {
                    write: influxConfig.bucket,
                    read: influxConfig.read
                },
                readField: influxConfig.readField
            })
            // back after an outage: an empty status removes the plugin state on the server, incl. the last error -
            // the cache is replayed meanwhile (on start with the first write interval) and shown as status
            if (influxError || reportedError)
                app.setPluginStatus('')
            reported = ''
            reportedError = false
            influxError = ''
            reportCache()
            log(state.first ? 'Plugin started' : 'Influx available again')
        } else {
            // the reason as plugin error (kept by the server as last error), what the plugin does meanwhile as status;
            // the exact reason helps when checking the plugins after a server restart
            const error = `Failed to connect to Influx${state.message ? ` (${state.message})` : ''}`
            const status = `Publishing predictions, caching data${state.retry ? `, next check in ${Math.round(state.retry/1000)}s` : ''}`
            if (error!==influxError)
                app.setPluginError(error)
            influxError = error
            reported = ''
            reportedError = false
            app.setPluginStatus(status)
            log(`${error} - ${status}`)
        }
    }

    function subscribe(influxDB) {
        //configure paths
        if (influxConfig.paths.length===0) {
            influxConfig.paths = minimalPaths()
            influx.save(path.dirname(influxConfig.configFile), path.basename(influxConfig.configFile), influxConfig.paths)
        }
        influxConfig.paths.forEach(p => {
            if (p.hasOwnProperty('config'))
                pathConfig[p.path] = influx.reconfig(p.path, p.config)
            if (p.hasOwnProperty('convert'))
                valueConfig[p.path] = p.convert
            if (p.hasOwnProperty('trend')) {
                barometer.addSubscriptionHandler(p.trend, p.path)
                influxConfig.trends[p.trend] = p.path
                // hack: server version > 1.39, startup timing issue
                let val = app.getSelfPath(p.path)
                if (p.trend==='altitude' && val && val.value) {
                    barometer.onElevationUpdate(val.value)
                }
            }
        });
        // preload barometer
        let preload = barometer.preLoad()
        if (preload)
        {
            sendDelta(preload.update)
            if (preload.meta!==null)
                sendMeta(preload.meta)
        }
        app.setPluginStatus('Initialized');
        // ready to push data - cached by influx.post while influx is not available
        timerId = setInterval(() => {
            const started = generation
            // confirmed writes replay the cache - without data in this interval it is replayed all the same
            let sent = true
            if (metrics.length !== 0) {
                log(`Sending ${metrics.length} data points to be uploaded to influx`)
                sent = influx.post(influxDB, metrics, influxConfig)
                metrics = []
            } else if (influxConfig.online && cache.usage(influxConfig.cacheDir).files > 0)
                sent = influx.replay(influxDB, influxConfig)
            // the cache is reported once the writes and the replay of this interval are done
            Promise.resolve(sent).then(written => {
                if (running && started===generation && influxConfig.online)
                    reportCache(written!==false)
            })
            let updates = barometer.getTrendAndPredictions(2*influxConfig.loadFrequency*1000)
            if (updates.length>0)
                sendDelta(updates)
        }, influxConfig.loadFrequency*1000)
        log(`Interval started, upload frequency: ${influxConfig.loadFrequency}s`)

        let localSubscription = {
            context: 'vessels.self', // Get data only for self context
            subscribe: influxConfig.paths
        };

        app.subscriptionmanager.subscribe (
            localSubscription,
            unsubscribes,
            subscriptionError => {
                app.error('Error:' + subscriptionError);
            },
            delta => {
                if (!Array.isArray(delta.updates))
                  return
                delta.updates.forEach(u => {
                    if (!Array.isArray(u.values) || u.values.length===0 || !u.values[0].path || isEmpty(u.values[0].value))
                        return
                    const path = pathConfig[u.values[0].path] ? pathConfig[u.values[0].path] : u.values[0].path
                    const values = !valueConfig[u.values[0].path] ? u.values[0].value :
                        convert.toTarget(valueConfig[u.values[0].path].split('|>')[0], u.values[0].value, valueConfig[u.values[0].path].split('|>')[1]).value
                    let timestamp = DateTime.fromISO(u.timestamp).toUTC()
                    if (path==='environment.forecast.time') {
                        // conversion not required due to dt format change in openweather plugin (v0.5)
                        influxConfig.currentForecast = DateTime.fromISO(u.values[0].value)
                        if (source(u)) {
                            const previous = influxConfig.forecastTimes[source(u)]
                            if (!previous || +previous !== +influxConfig.currentForecast)
                                log(`Forecast of ${source(u)} valid for ${u.values[0].value}`)
                            influxConfig.forecastTimes[source(u)] = influxConfig.currentForecast
                        }
                        return
                    }
                    if (path.includes('environment.forecast'))
                        timestamp = forecastTime(timestamp, source(u))
                    else if (barometer.isSubscribed(u.values[0].path))
                        // fix: subscription is on the original path
                        barometer.onDeltaUpdate(u)
                    if (path.includes('environment'))
                    {
                        const metric = influx.format(path, values, timestamp, source(u))
                        if (metric!==null)
                            metrics.push(metric)
                    }
                })
            }
        );
    }

    plugin.start = function (options, restartPlugin) {

        log('Plugin starting ...');
        app.setPluginStatus('Initializing');
        running = true
        const started = ++generation

        metrics = []
        influxError = ''
        pathConfig = {}
        valueConfig = {}
        influxConfig = { initialized: false, online: false, trends: {}, forecastTimes: {} }
        influxConfig.cacheDir = app.getDataDirPath()
        if (!options.pathConfig)
        {
            options.pathConfig = DEFAULT_CONFIG
            influx.save(app.getDataDirPath(), options.pathConfig, defaultPaths())
            log('No path configuration provided, using default configuration and saving to plugin data directory')
            app.savePluginOptions(options, () => {log('Plugin options saved')});
        }
        // re-read on every start - a restart from the server UI picks up changes of the file
        influxConfig.configFile = options.pathConfig.includes('/') ? options.pathConfig : path.join(app.getDataDirPath(), options.pathConfig)
        influxConfig.paths = influx.config(influxConfig.configFile)
        influxConfig.organization = (options.influxOrg ? options.influxOrg : '')
        influxConfig.bucket = (options.influxBucket ? options.influxBucket : '')
        influxConfig.read = (options.influxRead ? options.influxRead : (options.influxBucket ? options.influxBucket : ''))
        influxConfig.readField = (typeof options.readField === 'string' && options.readField.trim() ? options.readField.trim() : 'average')
        influxConfig.retention = (options.writeRetention ? options.writeRetention : 3)
        influxConfig.loadFrequency = (options.loadFrequency ? options.loadFrequency : 30)
        influxConfig.id = app.getSelfPath('mmsi') ? app.getSelfPath('mmsi') : app.getSelfPath('uuid')
        influxConfig.forecast = options.forecast !== false

        // predictions do not depend on influx - restore the pressure history saved on the last stop
        barometer.init(options["barometer"], influxConfig.loadFrequency)
        barometer.restore(app.getDataDirPath())

        // kept on the server only - the app queries the history through the plugin endpoint
        influxConfig.url = options.influxUri
        influxConfig.token = options.influxToken || ''
        const influxDB = influx.login({
            url: influxConfig.url,          // get from options
            token: influxConfig.token,      // get from options
            timeout: 10 * 1000              // 10sec timeout for health check
        }, influxConfig.cacheDir)
        influxConfig.client = influxDB
        influxConfig.initialized = true
        // checked again while influx is not available: from half of the write interval, doubling up to ten times
        influxConfig.monitor = influx.connect(influxDB, influxConfig, influxConfig.loadFrequency,
            (state) => onInflux(influxDB, state, started))

        log('Plugin initialized');
    };

    plugin.stop = function () {
        running = false
        if (influxConfig.monitor)
            influxConfig.monitor.stop()
        unsubscribes.forEach(f => f());
        unsubscribes = [];
        clearInterval(timerId)
        timerId = undefined
        log('Interval Timer Stopped')
        metrics = influx.flush(metrics, influxConfig.cacheDir ? influxConfig.cacheDir : app.getDataDirPath())
        barometer.persist(app.getDataDirPath())
        log('Plugin stopped');
    };

    // forecast trace: switched on and the Open-Meteo plugin installed and enabled on this server
    async function forecastAvailable() {
        const reason = await forecastUnavailable()
        if (reason !== forecastReason)
            log(reason ? `Forecast trace not available: ${reason}` : `Forecast trace available from ${FORECAST.plugin}`)
        forecastReason = reason
        return !reason
    }

    // why the forecast trace is off - '' when it is available
    async function forecastUnavailable() {
        if (!running)
            return 'plugin not running'
        if (!influxConfig.forecast)
            return "switched off ('Forecast trace')"
        // documented feature detection (ServerAPI.getFeatures) - the plugins list is internal to the server
        // and not handed to plugins on every version, kept as fallback only
        const features = typeof app.getFeatures === 'function'
        if (!features && typeof app.getPluginsList !== 'function')
            return 'server does not list plugins (app.getFeatures)'
        try {
            const plugins = features ? ((await app.getFeatures()) || {}).plugins : await app.getPluginsList()
            const plugin = Array.isArray(plugins) ? plugins.find(p => p.id === FORECAST.plugin) : null
            if (!plugin)
                return `${FORECAST.plugin} not installed`
            return plugin.enabled ? '' : `${FORECAST.plugin} not enabled`
        } catch (err) {
            return `installed plugins not available - ${err.message}`
        }
    }

    // configuration for the barograph app - no credentials
    function appSettings(forecast = false) {
        const pressure = influxConfig.trends && influxConfig.trends.pressure
        return {
            running,
            paths: {
                pressure: pressure || 'environment.outside.pressure',
                temperature: (influxConfig.trends && influxConfig.trends.temperature) || 'environment.outside.temperature',
                altitude: (influxConfig.trends && influxConfig.trends.altitude) || 'navigation.gnss.antennaAltitude',
                barometer: 'environment.barometer.'
            },
            history: {
                available: !!(running && influxConfig.online),
                retention: influxConfig.retention || 3,
                // bucket names only - shown as source of the history in the app
                buckets: { write: influxConfig.bucket || '', read: influxConfig.read || influxConfig.bucket || '' },
                timescales: history.TIMESCALES
            },
            // the app reads the future from the Open-Meteo endpoint, the past forecasts from /history?series=forecast
            forecast: {
                available: forecast,
                plugin: FORECAST.plugin,
                endpoint: `/plugins/${FORECAST.plugin}/forecast`,
                measure: FORECAST.measure,
                hours: FORECAST.hours
            },
            interval: influxConfig.loadFrequency || 30
        }
    }

    plugin.registerWithRouter = function (router) {
        // any logged-in user may read (server >= 2.31), older servers keep plugin routes admin only
        const readonly = typeof router.access === 'function' ? router.access('readonly') : router

        readonly.get('/settings', async (req, res) => {
            res.json(appSettings(await forecastAvailable()))
        })

        readonly.get('/history', async (req, res) => {
            if (!running || !influxConfig.online || !influxConfig.client) {
                res.status(503).json({ message: 'influx not available' })
                return
            }
            const settings = appSettings()
            // pressure or the forecasts captured at the time (stored at the time they are valid for) of one source
            const forecast = req.query.series === 'forecast'
            if (req.query.series !== undefined && req.query.series !== 'pressure' && !forecast) {
                res.status(400).json({ message: 'series must be pressure or forecast' })
                return
            }
            const sourceId = req.query.source
            if (sourceId !== undefined && !history.isSource(sourceId)) {
                res.status(400).json({ message: 'invalid source' })
                return
            }
            const series = forecast ? pathConfig[FORECAST.path] || FORECAST.path : pathConfig[settings.paths.pressure] || settings.paths.pressure
            try {
                res.json(await history.query(influxConfig.client, influxConfig, series, req.query.hours || 3, undefined, { source: sourceId }))
            } catch (err) {
                log(`History query failed: ${err.message}`)
                res.status(err.status || 502).json({ message: err.message })
            }
        })
    }

    plugin.getOpenApi = () => openApi

    plugin.schema = {
        type: 'object',
        required: [
            'influxUri',
            'influxToken',
            'influxBucket',
            'pathConfig',
            'loadFrequency'
        ],
        properties: {
        "influxUri": {
                type: 'string',
                title: 'InfluxDB URI'
            },
        "influxToken": {
                type: 'string',
                title: 'InfluxDB Token',
                description: 'v2.x: [token]; V1.11.x: [username:password]'
            },
        "influxOrg": {
                type: 'string',
                title: 'InfluxDB Organisation',
                description: 'v2.x: [required]; V1.11.x: [empty]'
            },
        "influxBucket": {
                type: 'string',
                title: 'InfluxDB Write Bucket',
                description: 'v2.x: [bucket]; v1.11.x: [database/retentionpolicy]'
            },
        "influxRead": {
                type: 'string',
                title: 'InfluxDB Read Bucket',
                description: 'v2.x: [bucket]; v1.11.x: [database/retentionpolicy]',
            },
        "readField": {
                type: 'string',
                title: 'Read Bucket Field',
                description: 'field of the downsampled pressure in the read bucket, as written by the downsampling task - eg. value for a task keeping the field name',
                default: 'average'
            },
        "pathConfig": {
                type: 'string',
                title: 'Paths Configuration',
                description: 'paths config file [plugin data directory]',
                default: 'barograph.config.json'
            },
        "loadFrequency": {
                type: 'number',
                title: 'Write Interval',
                description: 'frequency of batched write to InfluxDB in s',
                default: 30
            },
        "writeRetention": {
                type: 'number',
                title: 'Write Bucket Retention',
                description: 'if entered (hours), read bucket will only be used for queries greater than write retention period',
                default: 3
            },
        "forecast": {
                type: 'boolean',
                title: 'Forecast trace',
                description: `show the pressure forecast of the Open-Meteo plugin (${FORECAST.plugin}) in the barograph - past forecasts from InfluxDB, ${FORECAST.hours}h ahead; inactive without the plugin`,
                default: true
            },
        }
    };


    /**
     *
     * @param {Array<[{path:path, value:value}]>} messages
     */
    function sendDelta(messages) {
        app.handleMessage('signalk-barograph', {
            updates: [
                {
                    values: messages
                }
            ]
        });
    }

    function sendMeta(units) {
        app.handleMessage('signalk-barograph', {
            updates: [
                {
                    meta: units
                }
            ]
        })
    }

    return plugin;
};
