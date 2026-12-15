import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import net from 'node:net';
import type { McpStdioChild, McpStdioChildOptions } from './mcp-stdio-transport.js';

/** Only the private worker, already inside its native Job, may use this.
 * libuv's default stdio pipe creation blocks inside an AppContainer. LOCAL
 * pipes and explicit inherited handles keep the real interactive protocol. */
export async function createAppContainerMcpChild(options: McpStdioChildOptions): Promise<McpStdioChild> {
  if (process.platform !== 'win32') throw new Error('isolated_mcp_windows_required');
  options.signal.throwIfAborted();
  const servers = new Set<net.Server>(), sockets = new Set<net.Socket>();
  const dispose = () => {
    for (const server of servers) server.close();
    for (const socket of sockets) socket.destroy();
  };
  let rejectAbort!: (error: unknown) => void;
  const aborted = new Promise<never>((_resolve, reject) => { rejectAbort = reject; });
  void aborted.catch(() => {});
  const abort = () => { dispose(); rejectAbort(options.signal.reason); };
  options.signal.addEventListener('abort', abort, { once: true });
  const pair = async () => {
    options.signal.throwIfAborted();
    const name = `\\\\.\\pipe\\LOCAL\\CodexImSuite.Mcp.${crypto.randomUUID()}`;
    const server = net.createServer({ allowHalfOpen: true }); servers.add(server);
    let connected = false;
    let accept!: (socket: net.Socket) => void, reject!: (error: Error) => void;
    const accepted = new Promise<net.Socket>((yes, no) => { accept = yes; reject = no; });
    void accepted.catch(() => {});
    const cancelled = () => reject(new Error('isolated_mcp_cancelled'));
    options.signal.addEventListener('abort', cancelled, { once: true });
    server.on('error', reject);
    server.on('connection', socket => {
      sockets.add(socket);
      socket.on('error', reject);
      // There is exactly one inherited endpoint; never accept a second peer.
      if (options.signal.aborted || connected) socket.destroy();
      else { connected = true; accept(socket); }
    });
    try {
      await Promise.race([new Promise<void>((yes, no) => {
        const fail = (error: Error) => { server.off('listening', ready); no(error); };
        const ready = () => { server.off('error', fail); yes(); };
        server.once('error', fail); server.once('listening', ready); server.listen(name);
      }), aborted]);
      options.signal.throwIfAborted();
      const child = net.createConnection({ path: name, allowHalfOpen: true }); sockets.add(child);
      // Observe errors before handing the socket to the shared transport.
      child.on('error', reject);
      await Promise.race([new Promise<void>((yes, no) => { child.once('connect', yes); child.once('error', no); child.once('close', () => no(new Error('isolated_mcp_pipe_closed'))); }), aborted]);
      const parent = await Promise.race([accepted, aborted]);
      options.signal.throwIfAborted();
      server.close(); servers.delete(server);
      return { parent, child };
    } finally { options.signal.removeEventListener('abort', cancelled); }
  };
  try {
    // Sequential preparation ensures a failure owns every pending listener.
    const pipes = [];
    for (let index = 0; index < 3; index++) pipes.push(await pair());
    options.signal.throwIfAborted();
    const child = spawn(options.executable, options.args, { cwd: options.cwd, env: options.env,
      windowsHide: true, shell: false, stdio: pipes.map(pipe => pipe.child) });
    // spawn duplicates the endpoint handles synchronously. Retaining our copies
    // would suppress EOF when the server exits and break cleanup verification.
    for (const pipe of pipes) { pipe.child.destroy(); sockets.delete(pipe.child); }
    return { process: child, stdin: pipes[0].parent, stdout: pipes[1].parent, stderr: pipes[2].parent };
  } catch (error) { dispose(); throw error; }
  finally { options.signal.removeEventListener('abort', abort); }
}
