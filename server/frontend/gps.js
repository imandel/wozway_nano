/** Reject impossible jumps; recovery requires three mutually consistent fixes, not three errors. */
export function gpsPlausible(distance, seconds, oldAccuracy, accuracy) {
    return distance <= Math.max(50, 70 * Math.max(0, seconds)) + (oldAccuracy ?? 0) + (accuracy ?? 0);
}
export class GpsGate {
    constructor(distance) { this.distance = distance; this.reset(); }
    reset() { this.last = null; this.candidate = null; this.agreeing = 0; }
    accept(position, accuracy, at) {
        const fix = { position, accuracy: Number.isFinite(accuracy) && accuracy >= 0 ? accuracy : null, at };
        const plausible = previous => gpsPlausible(this.distance(previous.position, position), (at - previous.at) / 1000, previous.accuracy, fix.accuracy);
        if (this.last && !plausible(this.last)) {
            // Compare against the first rejected fix too: a sequence cannot walk itself into trust.
            this.agreeing = this.candidate && plausible(this.candidate) ? this.agreeing + 1 : 1;
            if (this.agreeing === 1) this.candidate = fix;
            if (this.agreeing < 3) return false;
        }
        this.last = fix; this.candidate = null; this.agreeing = 0;
        return true;
    }
}
