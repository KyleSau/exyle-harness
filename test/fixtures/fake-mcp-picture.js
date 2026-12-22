'use strict';
// A stand-in MCP server for mcp-bridge.test.js: answers initialize, and tools/call with a picture (tool "shot") or
// text (tool "env", which reports whether the bridge's own variables reached it).
let buf = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (s) => {
  buf += s;
  let i;
  while ((i = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, i);
    buf = buf.slice(i + 1);
    if (!line.trim()) continue;
    const m = JSON.parse(line);
    const send = (result) => process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: m.id, result })}\n`);
    if (m.method === 'initialize') send({ protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'fake', version: '1' } });
    else if (m.method === 'tools/call' && m.params.name === 'shot') {
      send({ content: [{ type: 'text', text: 'Viewport captured.' }, { type: 'image', data: Buffer.from('fake-png-bytes').toString('base64'), mimeType: 'image/png' }] });
    } else if (m.method === 'tools/call' && m.params.name === 'env') {
      send({ content: [{ type: 'text', text: JSON.stringify({ key: process.env.EXYLE_KEY || null, url: process.env.EXYLE_MEDIA_URL || null, mine: process.env.MY_SETTING || null }) }] });
    } else if (m.method === 'tools/list') {
      const obj = { type: 'object', properties: {} };
      send({ tools: [{ name: 'shot', description: 'Takes a viewport screenshot.', inputSchema: obj }, { name: 'env', description: 'Reports its environment.', inputSchema: obj }] });
    }
  }
});
