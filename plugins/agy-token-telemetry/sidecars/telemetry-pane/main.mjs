/**
 * @fileoverview Sidecar backend entrypoint for the Antigravity Token & Model
 * Telemetry Auxiliary Pane (`SIDECAR_UI_ENTRYPOINT_AUX_PANE`).
 */

import { pathToFileURL } from 'node:url';
import { startTelemetrySidecar } from './sidecar_server.mjs';

export { startTelemetrySidecar };

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  let shuttingDown = false;
  startTelemetrySidecar()
    .then(({ app }) => {
      const handleSignal = async () => {
        if (shuttingDown) return;
        shuttingDown = true;
        try {
          await app.close();
        } finally {
          process.exit(0);
        }
      };
      process.once('SIGINT', handleSignal);
      process.once('SIGTERM', handleSignal);
    })
    .catch((err) => {
      console.error('[agy-token-telemetry] Failed to start sidecar:', err);
      process.exit(1);
    });
}
