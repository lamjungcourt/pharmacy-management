// jsdom replaces the global Uint8Array with its own realm's, while Node's TextEncoder (used by the
// `jose` session library) still returns Node-realm arrays, so `instanceof Uint8Array` fails and sign-in
// in tests breaks ("payload must be an instance of Uint8Array"). Restore Node's Uint8Array for the
// jsdom UI tests only. Test-environment shim: no application code depends on it.
const NodeUint8Array = Object.getPrototypeOf(Buffer.prototype).constructor as Uint8ArrayConstructor;
if (new TextEncoder().encode("a") instanceof Uint8Array === false) globalThis.Uint8Array = NodeUint8Array;
export {};
