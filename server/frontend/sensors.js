import * as Plot from '@observablehq/plot';

// =============================================================================
// CONFIGURATION & UNIT SYSTEMS
// =============================================================================

const WINDOW_SIZE_MS = 20000; // 20-second rolling window
const RENDER_INTERVAL = 100;  // 10fps UI updates
const GRAVITY = 9.81;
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
        while (this.data.length > 0 && this.data[0].time < cutoff) {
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

let unitSystem = localStorage.getItem('sensorUnits') || 'metric';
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
    };

    els.toggleBtn.addEventListener('click', () => {
        unitSystem = unitSystem === 'metric' ? 'imperial' : 'metric';
        localStorage.setItem('sensorUnits', unitSystem);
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

export function pushSpeed(timestampMs, speedMs) {
    streams.speed.buffer.push(timestampMs, speedMs);
    streams.speed.currentValue = speedMs;
}

/**
 * Handles high-frequency IMU data with a Time-Aware Low Pass Filter
 */
export function pushAcceleration(timestampMs, accelX, accelY, accelZ) {
    const rawMagnitude = Math.sqrt(accelX ** 2 + accelY ** 2 + accelZ ** 2) - GRAVITY;

    // Initialize filter if first run
    if (lastAccelTimestamp === null) {
        lastAccelTimestamp = timestampMs;
        lastAccelValue = rawMagnitude;
    }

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
    const speedUnits = unitSystems.speed[unitSystem];
    const accelUnits = unitSystems.acceleration[unitSystem];

    // Update Text Labels
    if (streams.speed.currentValue !== null) {
        els.speedValue.textContent = speedUnits.convert(streams.speed.currentValue).toFixed(1);
    }
    els.speedUnit.textContent = speedUnits.label;

    if (streams.acceleration.currentValue !== null) {
        els.accelValue.textContent = accelUnits.convert(streams.acceleration.currentValue).toFixed(1);
    }
    els.accelUnit.textContent = accelUnits.label;

    // Update Plots
    renderPlot(els.speedPlot, streams.speed.buffer, speedUnits, false);
    renderPlot(els.accelPlot, streams.acceleration.buffer, accelUnits, true);
}

function renderPlot(el, buffer, units, isAccel) {
    const raw = buffer.toArray();
    if (raw.length < 2) return;

    // Ensure both plots share the same temporal end-point for sync
    const latestTime = raw[raw.length - 1].time;

    const data = raw.map(d => ({
        time: new Date(d.time),
        value: units.convert(d.value),
    }));

    const width = el.clientWidth || 200;
    const plot = Plot.plot({
        width,
        height: 90,
        marginTop: 10,
        marginRight: 10,
        marginBottom: 20,
        marginLeft: 40,
        x: {
            type: 'time',
            axis: null,
            // Fixed domain ensures speed and accel are visually in sync
            domain: [new Date(latestTime - WINDOW_SIZE_MS), new Date(latestTime)]
        },
        y: {
            grid: true,
            label: null,
            nice: true,
            // For acceleration, we often want to see 0 centered
            domain: isAccel ? (data.length > 0 ? [
                Math.min(-5, ...data.map(d => d.value)),
                Math.max(5, ...data.map(d => d.value))
            ] : [-5, 5]) : undefined
        },
        marks: [
            Plot.ruleY([0], { stroke: '#444', strokeDasharray: '2,2' }), // Baseline at 0
            Plot.lineY(data, {
                x: 'time',
                y: 'value',
                strokeWidth: 2,
                stroke: '#e8e3d3',
                curve: "basis" // Smooths out the sampling "steps"
            }),
        ],
        style: {
            background: 'transparent',
            fontSize: '10px',
            color: '#777',
        },
    });

    el.replaceChildren(plot);
}