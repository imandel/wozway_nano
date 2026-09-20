import * as Plot from '@observablehq/plot';

// =============================================================================
// CONFIGURATION & UNIT SYSTEMS
// =============================================================================

const WINDOW_SIZE_MS = 20000; // 20-second rolling window
const RENDER_INTERVAL = 250;  // 4fps chart updates; sensor acquisition remains independent
export function sensorWindow(speedSamples, accelSamples) {
    const end = Math.max(speedSamples.at(-1)?.time ?? 0, accelSamples.at(-1)?.time ?? 0);
    return [end - WINDOW_SIZE_MS, end];
}
const GRAVITY = 9.81;
/** Slow gravity estimate; sustained vehicle acceleration biases it. Not a signed braking measurement. */
const GRAVITY_TAU = 2.5;
let gravity = null;            // low-passed accelerometer vector, ≈ g in the phone's frame

/**
 * Horizontal linear acceleration: the accelerometer minus its slow gravity estimate, then the
 * component perpendicular to gravity. Braking and cornering land here at full size; a pothole,
 * which is along gravity, mostly does not. Exported for tests.
 */
export function horizontalAcceleration(accel, gravityEstimate) {
    const gMag = Math.hypot(...gravityEstimate);
    if (!(gMag > 1)) return null;
    const gHat = gravityEstimate.map(v => v / gMag);
    const linear = accel.map((v, i) => v - gravityEstimate[i]);
    const along = linear[0] * gHat[0] + linear[1] * gHat[1] + linear[2] * gHat[2];
    const horizontal = linear.map((v, i) => v - along * gHat[i]);
    return Math.hypot(...horizontal);
}
const ACCEL_SMOOTHING_TAU = 0.15; // Time constant for LPF (higher = smoother)

const unitSystems = {
    speed: {
        metric: { label: 'km/h', convert: (ms) => ms * 3.6 },
        imperial: { label: 'mph', convert: (ms) => ms * 2.237 },
    },
    acceleration: {
        metric: { label: 'm/s²', convert: (v) => v },
        imperial: { label: 'ft/s²', convert: (v) => v * 3.281 },
    },
};

// =============================================================================
// TIME-BASED BUFFER
// =============================================================================

class TimeBuffer {
    constructor(maxAgeMs) {
        this.data = [];
        this.maxAgeMs = maxAgeMs;
    }

    push(time, value) {
        this.data.push({ time, value });
        // Evict data older than the window
        const cutoff = time - this.maxAgeMs;
        while (this.data.length > 2048 || this.data.length > 0 && this.data[0].time < cutoff) {
            this.data.shift();
        }
    }

    toArray() {
        return this.data;
    }

    latest() {
        return this.data.length > 0 ? this.data[this.data.length - 1].value : null;
    }
}

// =============================================================================
// SENSOR STATE & FILTERS
// =============================================================================

const streams = {
    speed: {
        buffer: new TimeBuffer(WINDOW_SIZE_MS),
        currentValue: null,
    },
    acceleration: {
        buffer: new TimeBuffer(WINDOW_SIZE_MS),
        currentValue: null,
    },
};

// Filter state for Android Gaming Preset (High Frequency)
let lastAccelValue = 0;
let lastAccelTimestamp = null;

let unitSystem = 'metric';
try { if (localStorage.getItem('sensorUnits') === 'imperial') unitSystem = 'imperial'; } catch { /* Storage is optional. */ }
let speedReceivedAt = 0, accelReceivedAt = 0;
let renderTimer = null;

// UI Elements
let els = {};

// =============================================================================
// INIT & CLEANUP
// =============================================================================

export function initSensorPanel() {
    els = {
        speedValue: document.getElementById('speed-value'),
        speedUnit: document.getElementById('speed-unit'),
        speedPlot: document.getElementById('speed-plot'),
        accelValue: document.getElementById('accel-value'),
        accelUnit: document.getElementById('accel-unit'),
        accelPlot: document.getElementById('accel-plot'),
        toggleBtn: document.getElementById('units-toggle'),
        speedAge: document.getElementById('speed-age'),
        accelAge: document.getElementById('accel-age'),
    };

    els.toggleBtn.addEventListener('click', () => {
        unitSystem = unitSystem === 'metric' ? 'imperial' : 'metric';
        try { localStorage.setItem('sensorUnits', unitSystem); } catch { /* Keep session preference. */ }
        els.toggleBtn.textContent = unitSystem;
        renderAll();
    });

    els.toggleBtn.textContent = unitSystem;
    renderTimer = setInterval(renderAll, RENDER_INTERVAL);
}

export function destroySensorPanel() {
    if (renderTimer) clearInterval(renderTimer);
}

// =============================================================================
// DATA INPUT HANDLERS
// =============================================================================

/** Above this horizontal accuracy the fix is network-derived and Doppler speed is not available. */
export const SPEED_TRUST_ACCURACY_M = 50;
/** How long a speed reading stays on screen without a newer one. */
export const SPEED_HOLD_MS = 2000;
let speedAccuracyM = null;

export function invalidateSpeed() { streams.speed.currentValue = null; }
export function resetSensors() {
    for (const stream of Object.values(streams)) { stream.buffer.data.length = 0; stream.currentValue = null; }
    gravity = null; lastAccelTimestamp = null; lastAccelValue = 0; speedReceivedAt = accelReceivedAt = 0;
    for (const plot of [els.speedPlot, els.accelPlot]) if (plot) { plot.replaceChildren(); lastPlot.delete(plot); }
}
export const trustedSpeedAccuracy = accuracy => Number.isFinite(accuracy) && accuracy >= 0 && accuracy <= SPEED_TRUST_ACCURACY_M;
export function pushSpeed(timestampMs, speedMs, accuracyM = null) {
    if (!Number.isFinite(timestampMs) || !Number.isFinite(speedMs)) return;
    speedReceivedAt = Date.now();
    speedAccuracyM = Number.isFinite(accuracyM) ? accuracyM : null;
    if (trustedSpeedAccuracy(accuracyM)) streams.speed.buffer.push(timestampMs, speedMs);
    streams.speed.currentValue = speedMs;
}

/**
 * Handles high-frequency IMU data with a Time-Aware Low Pass Filter
 */
export function pushAcceleration(timestampMs, accelX, accelY, accelZ) {
    if (![timestampMs, accelX, accelY, accelZ].every(Number.isFinite)) return;
    if (lastAccelTimestamp !== null && timestampMs < lastAccelTimestamp) lastAccelTimestamp = null;
    accelReceivedAt = Date.now();
    const accel = [accelX, accelY, accelZ];
    // Initialize filter if first run
    if (lastAccelTimestamp === null) {
        lastAccelTimestamp = timestampMs;
        gravity = accel.slice();
        lastAccelValue = 0;
    }
    const gDt = Math.max(0, (timestampMs - lastAccelTimestamp) / 1000);
    const gAlpha = gDt / (GRAVITY_TAU + gDt);
    gravity = gravity.map((g, i) => g + gAlpha * (accel[i] - g));
    const rawMagnitude = horizontalAcceleration(accel, gravity) ?? 0;

    // Calculate Delta Time for the filter
    const dt = (timestampMs - lastAccelTimestamp) / 1000; // in seconds
    lastAccelTimestamp = timestampMs;

    // Time-aware Alpha: α = dt / (τ + dt)
    const alpha = dt / (ACCEL_SMOOTHING_TAU + dt);

    // Exponential Moving Average formula
    const smoothed = (alpha * rawMagnitude) + ((1 - alpha) * lastAccelValue);
    lastAccelValue = smoothed;

    streams.acceleration.buffer.push(timestampMs, smoothed);
    streams.acceleration.currentValue = smoothed;
}

// =============================================================================
// RENDER LOGIC
// =============================================================================

function renderAll() {
    if (document.hidden) return;
    const speedUnits = unitSystems.speed[unitSystem];
    const accelUnits = unitSystems.acceleration[unitSystem];

    // Receipt age is separate from the phone's sample timestamp.
    const age = received => received ? `${Date.now() - received >= 5000 ? 'stale · ' : ''}${((Date.now() - received) / 1000).toFixed(1)}s` : '—';
    if (els.speedAge) els.speedAge.textContent = age(speedReceivedAt);
    if (els.accelAge) els.accelAge.textContent = age(accelReceivedAt);
    // Update Text Labels
    // GPS speed is already Doppler-smoothed by the chipset; holding it longer only adds lag when the car stops.
    const speedFresh = streams.speed.currentValue !== null && Date.now() - speedReceivedAt < SPEED_HOLD_MS;
    const speedTrusted = trustedSpeedAccuracy(speedAccuracyM);
    els.speedValue.textContent = speedFresh && speedTrusted ? speedUnits.convert(streams.speed.currentValue).toFixed(1) : '—';
    // A fix hundreds of metres wide has no Doppler speed; say so instead of showing a confident number.
    els.speedUnit.textContent = speedFresh && !speedTrusted ? `${speedUnits.label} · ${speedAccuracyM === null ? 'accuracy unknown' : `fix ±${Math.round(speedAccuracyM)} m`}` : speedUnits.label;
    els.speedValue.dataset.untrusted = String(speedFresh && !speedTrusted);

    els.accelValue.textContent = streams.acceleration.currentValue !== null && Date.now() - accelReceivedAt < 5000
        ? accelUnits.convert(streams.acceleration.currentValue).toFixed(1) : '—';
    els.accelUnit.textContent = accelUnits.label;

    // Both strips use the newest phone sample as their shared time anchor, not separate latest samples.
    const window = sensorWindow(streams.speed.buffer.toArray(), streams.acceleration.buffer.toArray());
    renderPlot(els.speedPlot, streams.speed.buffer, speedUnits, false, window);
    renderPlot(els.accelPlot, streams.acceleration.buffer, accelUnits, true, window);
}

const lastPlot = new WeakMap();
function renderPlot(el, buffer, units, isAccel, window) {
    // Skip hidden/unchanged plots without discarding sensor buffers.
    if (!el.checkVisibility()) return;
    const raw = buffer.toArray();
    if (raw.length < 2) return;

    const latestTime = raw[raw.length - 1].time;
    const width = el.clientWidth || 200;
    const key = `${window[1]}|${latestTime}|${raw.length}|${width}|${units.label}`;
    if (lastPlot.get(el) === key) return;
    const data = raw.filter(d => d.time >= window[0]).map(d => ({
        time: new Date(d.time),
        value: units.convert(d.value),
    }));
    const plot = Plot.plot({
        width,
        height: 54,
        marginTop: 6,
        marginRight: 10,
        marginBottom: 8,
        marginLeft: 40,
        x: {
            type: 'time',
            axis: null,
            // Fixed domain ensures speed and accel are visually in sync
            domain: window.map(time => new Date(time))
        },
        y: {
            grid: true,
            label: null,
            nice: true,
            ticks: 3,
            // For acceleration, we often want to see 0 centered
            domain: isAccel ? (data.length > 0 ? [
                Math.min(-5, ...data.map(d => d.value)),
                Math.max(5, ...data.map(d => d.value))
            ] : [-5, 5]) : undefined
        },
        marks: [
            Plot.ruleY([0], { stroke: '#596151', strokeDasharray: '2,2' }), // Baseline at 0
            Plot.lineY(data, {
                x: 'time',
                y: 'value',
                strokeWidth: 2,
                stroke: '#345333',
                clip: true,
                curve: "basis" // Smooths out the sampling "steps"
            }),
        ],
        style: {
            background: 'transparent',
            fontSize: '10px',
            color: '#596151',
        },
    });

    // Plot's unnamed-role SVG groups have decorative aria-labels that fail name-prohibited checks.
    // Expose one named chart; the current value, units and freshness are separate readable text.
    plot.setAttribute('role', 'img');
    plot.setAttribute('aria-label', `${isAccel ? 'Acceleration' : 'Speed'} history, 20 seconds`);
    plot.querySelectorAll('g[aria-label]').forEach(group => group.removeAttribute('aria-label'));
    el.replaceChildren(plot);
    lastPlot.set(el, key);
}