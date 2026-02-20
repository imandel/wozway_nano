import * as Plot from '@observablehq/plot';

// =============================================================================
// UNIT SYSTEMS
// =============================================================================

const unitSystems = {
    speed: {
        metric:   { label: 'km/h', convert: (ms) => ms * 3.6 },
        imperial: { label: 'mph',  convert: (ms) => ms * 2.237 },
    },
    acceleration: {
        metric:   { label: 'm/s²', convert: (v) => v },
        imperial: { label: 'ft/s²', convert: (v) => v * 3.281 },
    },
};

// =============================================================================
// RING BUFFER
// =============================================================================

class RingBuffer {
    constructor(maxLength = 200) {
        this.data = [];
        this.maxLength = maxLength;
    }

    push(time, value) {
        this.data.push({ time, value });
        if (this.data.length > this.maxLength) {
            this.data.shift();
        }
    }

    latest() {
        return this.data.length > 0 ? this.data[this.data.length - 1] : null;
    }

    toArray() {
        return this.data;
    }

    clear() {
        this.data = [];
    }
}

// =============================================================================
// SENSOR PANEL
// =============================================================================

const UNITS_KEY = 'sensorUnits';
const RENDER_INTERVAL = 100; // ms (~10fps)
const BUFFER_SIZE = 200;
const GRAVITY = 9.81;

const streams = {
    speed: {
        buffer: new RingBuffer(BUFFER_SIZE),
        currentValue: null,
    },
    acceleration: {
        buffer: new RingBuffer(BUFFER_SIZE),
        currentValue: null,
    },
};

let unitSystem = localStorage.getItem(UNITS_KEY) || 'metric';
let renderTimer = null;

let speedValueEl = null;
let speedUnitEl = null;
let speedPlotEl = null;
let accelValueEl = null;
let accelUnitEl = null;
let accelPlotEl = null;
let toggleBtn = null;

// =============================================================================
// INIT
// =============================================================================

export function initSensorPanel() {
    speedValueEl = document.getElementById('speed-value');
    speedUnitEl = document.getElementById('speed-unit');
    speedPlotEl = document.getElementById('speed-plot');
    accelValueEl = document.getElementById('accel-value');
    accelUnitEl = document.getElementById('accel-unit');
    accelPlotEl = document.getElementById('accel-plot');
    toggleBtn = document.getElementById('units-toggle');

    toggleBtn.addEventListener('click', () => {
        unitSystem = unitSystem === 'metric' ? 'imperial' : 'metric';
        localStorage.setItem(UNITS_KEY, unitSystem);
        toggleBtn.textContent = unitSystem;
        renderAll();
    });

    toggleBtn.textContent = unitSystem;

    renderTimer = setInterval(renderAll, RENDER_INTERVAL);
}

// =============================================================================
// DATA INPUT
// =============================================================================

export function pushSpeed(timestampMs, speedMs) {
    streams.speed.buffer.push(timestampMs, speedMs);
    streams.speed.currentValue = speedMs;
}

export function pushAcceleration(timestampMs, accelX, accelY, accelZ) {
    const magnitude = Math.sqrt(accelX * accelX + accelY * accelY + accelZ * accelZ) - GRAVITY;
    streams.acceleration.buffer.push(timestampMs, magnitude);
    streams.acceleration.currentValue = magnitude;
}

// =============================================================================
// RENDER
// =============================================================================

function renderAll() {
    const speedUnits = unitSystems.speed[unitSystem];
    const accelUnits = unitSystems.acceleration[unitSystem];

    if (streams.speed.currentValue !== null) {
        speedValueEl.textContent = speedUnits.convert(streams.speed.currentValue).toFixed(1);
    }
    speedUnitEl.textContent = speedUnits.label;

    if (streams.acceleration.currentValue !== null) {
        accelValueEl.textContent = accelUnits.convert(streams.acceleration.currentValue).toFixed(1);
    }
    accelUnitEl.textContent = accelUnits.label;

    renderPlot(speedPlotEl, streams.speed.buffer, speedUnits);
    renderPlot(accelPlotEl, streams.acceleration.buffer, accelUnits);
}

function renderPlot(el, buffer, units) {
    const raw = buffer.toArray();
    if (raw.length < 2) return;

    const data = raw.map(d => ({
        time: new Date(d.time),
        value: units.convert(d.value),
    }));

    const width = el.clientWidth || 200;
    const plot = Plot.plot({
    width,
    height: 90,
    marginTop: 4,
    marginRight: 8,
    marginBottom: 16,
    marginLeft: 36,
    x: { type: 'time', axis: null },
    y: { grid: true, label: null, nice: true },
    marks: [
        Plot.lineY(data, { x: 'time', y: 'value', strokeWidth: 2, stroke: '#e8e3d3' }),
    ],
    style: {
        background: 'transparent',
        fontSize: '11px',
        color: '#999',
    },
});

    el.replaceChildren(plot);
}

// =============================================================================
// CLEANUP
// =============================================================================

export function destroySensorPanel() {
    if (renderTimer) {
        clearInterval(renderTimer);
        renderTimer = null;
    }
}