/** Bridges one ACP-provided stdio MCP connection to the attempt's local MCP endpoint. */
export const ACP_MCP_BRIDGE = String.raw`
const { createInterface } = require('node:readline');
const { FRIDAY_ACP_MCP_URL: url, FRIDAY_ACP_MCP_SECRET: secret } = process.env;
let session;
(async () => {
  for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
    const message = JSON.parse(line);
    try {
      const headers = { authorization: 'Bearer ' + secret, 'content-type': 'application/json',
        accept: 'application/json, text/event-stream' };
      if (session) headers['mcp-session-id'] = session;
      const response = await fetch(url, { method: 'POST', headers, body: line, signal: AbortSignal.timeout(30000) });
      if (!response.ok) throw new Error('HTTP ' + response.status);
      session = response.headers.get('mcp-session-id') || session;
      if (response.status !== 202) process.stdout.write(JSON.stringify(await response.json()) + '\n');
    } catch {
      if (message.id !== undefined) process.stdout.write(JSON.stringify({
        jsonrpc: '2.0', id: message.id, error: { code: -32603, message: 'The Friday attempt tools are unavailable.' }
      }) + '\n');
    }
  }
})().catch(() => { process.exitCode = 1; });
`;
