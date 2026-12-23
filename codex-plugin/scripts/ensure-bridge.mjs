#!/usr/bin/env node
import { ensureBridge, stopBridge, mobileHome, logFile } from './bridge-control.mjs';

const quiet = process.argv.includes('--quiet');
try {
  if (process.argv.includes('--stop')) {
    const result = await stopBridge();
    if (!quiet) console.log(JSON.stringify(result));
  } else {
    const result = await ensureBridge();
    if (!quiet) {
      console.log(JSON.stringify({
        running: true, reused: result.reused === true,
        url: result.status.url, pid: result.status.pid, home: mobileHome(),
      }, null, 2));
    }
  }
  process.exit(0);
} catch (error) {
  // A SessionStart hook should never block Codex because the optional mobile
  // bridge could not start. The MCP pairing tool reports the error explicitly.
  console.error(`[ai-hub-codex] ${error?.message || error}`);
  if (quiet) {
    try {
      const fs = await import('node:fs');
      fs.mkdirSync(mobileHome(), { recursive: true });
      fs.writeFileSync(logFile(), `${new Date().toISOString()} ${error?.stack || error}\n`, { flag: 'a' });
    } catch { /* ignore */ }
    process.exit(0);
  }
  process.exit(1);
}
