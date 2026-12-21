// Compatibility shim: the pure authorization rule ledger now lives in the
// dispatch core (MPW-AUTHORITY-POLICY-CORE-001). Import from here or from the
// core barrel; both resolve to the same implementation.
export * from './toolchain/dispatch/authority-policy-core.js'
