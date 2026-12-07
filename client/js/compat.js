// Compatibility shims for older browsers. Protocol messages are JSON-safe,
// so a JSON round-trip is a faithful structuredClone.

if (typeof structuredClone !== 'function') {
  globalThis.structuredClone = (value) => JSON.parse(JSON.stringify(value));
}
