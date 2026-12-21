/**
 * @fileoverview Compatibility re-export shim preserving legacy `./sqlite_rpc.mjs`
 * imports while delegating all SQLite and RPC operations to `./sqlite_engine.mjs`.
 */

export * from './sqlite_engine.mjs';
