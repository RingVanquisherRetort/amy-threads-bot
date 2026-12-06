import { checkPilotConfiguration } from '../lib/mcp-pilot-preflight';

try {
  const result = checkPilotConfiguration(process.env);
  process.stdout.write(JSON.stringify(result) + '\n');
  process.exitCode = result.configurationReady ? 0 : 1;
} catch {
  process.stdout.write('{"configurationReady":false,"externalChecks":"not_run","error":"preflight_failed"}\n');
  process.exitCode = 1;
}
