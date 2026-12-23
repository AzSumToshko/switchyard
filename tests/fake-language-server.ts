// A language server small enough to read: it speaks the protocol's framing on stdin and stdout,
// answers `initialize`, and reports one problem for every file it is told was opened. Used by
// tests/ide.test.ts in place of a real server.
let buffer = Buffer.alloc(0);

function send(message: unknown): void {
  const body = Buffer.from(JSON.stringify(message), "utf8");
  process.stdout.write(`Content-Length: ${body.length}\r\n\r\n`);
  process.stdout.write(body);
}

function handle(message: { id?: number; method?: string; params?: any }): void {
  if (message.method === "initialize") {
    send({ jsonrpc: "2.0", id: message.id, result: { capabilities: { textDocumentSync: 1 }, serverInfo: { name: "fake" } } });
    // A server may ask the editor things too: the daemon answers this one itself.
    send({ jsonrpc: "2.0", id: 900, method: "workspace/configuration", params: { items: [{ section: "fake" }] } });
  } else if (message.method === "textDocument/didOpen") {
    send({ jsonrpc: "2.0", method: "textDocument/publishDiagnostics", params: { uri: message.params.textDocument.uri, diagnostics: [{ range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } }, severity: 2, message: "seen by the fake server" }] } });
  } else if (message.method === "textDocument/definition") {
    // The test says where the definition is, the way a real server names a file of a library.
    send({ jsonrpc: "2.0", id: message.id, result: [{ uri: message.params.fake_target, range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } } }] });
  } else if (message.method === "shutdown") {
    send({ jsonrpc: "2.0", id: message.id, result: null });
  } else if (message.method === "exit") {
    process.exit(0);
  } else if (message.id === 900) {
    // The daemon's answer to the question above is passed on, so the test can see it was given.
    send({ jsonrpc: "2.0", method: "fake/configuration", params: message });
  }
}

process.stdin.on("data", (chunk: Buffer) => {
  buffer = Buffer.concat([buffer, chunk]);
  for (;;) {
    const end = buffer.indexOf("\r\n\r\n");
    if (end < 0) return;
    const length = Number(/Content-Length: (\d+)/i.exec(buffer.subarray(0, end).toString("ascii"))?.[1] ?? 0);
    if (buffer.length < end + 4 + length) return;
    const body = buffer.subarray(end + 4, end + 4 + length).toString("utf8");
    buffer = buffer.subarray(end + 4 + length);
    handle(JSON.parse(body));
  }
});
