# Change Log

## [1.1.1]

### Update
- `package-lock.json` no longer in the repository - npm does not publish it, an install resolves the newest versions within the `package.json` ranges; the release installs and tests the same way.

### Deploy
- The release stops on a high security advisory in the dependencies (`npm audit`).

### Docs
- Minimal path configuration sample: outside temperature added back, needed for the predictions.

## [1.1.0]

### Feature
- *Read Bucket Field* setting: the field of the downsampled pressure in the read bucket, `average` by default - e.g. `value` for a downsampling task that keeps the field name; the history beyond the write retention stayed empty for such a task. Raised in issue #5.

### Fix
- Offline cache error cleared once the cache is replayed - the server kept it as last error next to the status `Started`.
- No error for a cache that is being replayed, however old or large: after a long stop the points cached on the last stop were raised as *Influx writes failing* right after the start, with InfluxDB available. The error is raised while writes or the replay fail, or once data had to be dropped; without data in a write interval the cache is replayed all the same.

### Update
- Shared cache: offline cache up to 500 MB (was 100 MB) - SD cards of current Raspberry Pis have room for it; shown on the plugin state from 50 MB (a tenth of the limit) or once data was dropped, no longer for its age alone.

### Docs
- README: troubleshooting for *Module "signalk_barograph" is not available* after an update (app files of the previous version cached in the browser).
- CONTRIBUTING: how to contribute - a human in the loop, AI use disclosed, one topic per PR, tests run.

## [1.0.0]
Public Release

### Fix
- InfluxDB points carry the time of measurement - they were stamped with the upload time, readings of the same series within a millisecond overwrote each other.
- Offline cache: replayed points keep all tags (incl. `source`) and their field type; cache files are removed only after influx confirmed the write, written atomically, unreadable files are removed, the cache is limited to 100 MB / 30 days.
- An unreachable InfluxDB is reported as plugin error with its reason; barometer predictions continue without it.
- InfluxDB is checked again while it is not available - it was checked once on start, and its data was dropped until the plugin was restarted. Shared influx `connect`: the first check after half of the write interval, the wait doubling up to ten times the write interval, stopped once InfluxDB is back; meanwhile the data is cached and replayed when InfluxDB is back. A write failing for availability reasons (network, timeout, 404, 429, 5xx) after a good start switches back to checking; other rejections (eg. authorization) keep caching as before. The same mechanism goes into all plugins of the cohort sharing `influx.js`. The reason is shown as plugin error (once per outage, cleared once InfluxDB is back), the plugin status shows the caching and the next check; the console messages of the InfluxDB client go to the debug log.
- Points InfluxDB drops for good - older than the retention of the write bucket, or a field type conflict, answered as *partial write* (InfluxDB 2.x 422, 1.8 400) - count as written: they no longer stay in the offline cache and block the replay of the later cache files. No retention is assumed by the plugin, InfluxDB decides; points already written are overwritten as before. Raised in PR #6.
- The path configuration file is re-read on every plugin (re)start.
- `environment.barometer.wind.minimum` / `maximum` are published in m/s - they carried Beaufort numbers; an unknown wind force no longer drops the whole prediction update.
- Stopping the plugin before the InfluxDB health check completed no longer leaves a running subscription.
- Forecast values are written to InfluxDB at the time they are valid for as published by the same source - forecast plugins or models valid for different hours no longer mix.

### Feature
- Barograph app rebuilt for the React 19 admin UI (SignalK Server 2.24 or later): barometer dial with set hand, barograph trace for 3h / 12h / 24h / 48h / 72h, trend and predictions, units hPa, mbar, kPa, inHg, mmHg, atm, Pa.
- Plugin endpoints `/plugins/signalk-barograph/settings` and `/history` (OpenAPI under *Documentation*): the app no longer receives the InfluxDB credentials (only the bucket names, shown as source of the history), the history is queried on the server. Readable by every logged-in user from SignalK Server 2.31, by administrators only before.
- The *selfRef* setting (SignalK user and password) is removed - no longer needed.
- Pending offline cache files are shown on the plugin state; from half of the size or age limit, or once data had to be dropped, the state turns into an error.
- Predictions use at most one pressure reading per minute, independent of the subscription period.
- The pressure history of the last 48 h is saved on plugin stop and restored on start - predictions are available right after a restart.
- skunits update: missing values stay missing instead of 0, Beaufort conversions, additional units.
- Logging via the `signalk-barograph` debug log.
- Forecast trace in the barograph from the Open-Meteo plugin (`openmeteo-signalk`), if installed and enabled: past forecasts as captured from InfluxDB, the next 3 hours from its forecast endpoint - *Forecast trace* switch in the plugin configuration; `/history?series=forecast&source=` for the forecasts of one source.
- History at about 720 points per timescale: one minute up to 12h, 2 minutes at 24h; beyond the write retention not below the 5 minute values of the read bucket.

### Update
- npm release via trusted publishing (OIDC) instead of an npm token; the release runs the tests before publishing.
