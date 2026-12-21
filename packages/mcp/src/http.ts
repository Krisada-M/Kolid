import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { McpServerContext } from "./server.js";
import { handleMcpRequest, type JsonRpcRequest } from "./stdio.js";

export interface HttpMcpServerOptions {
  host?: string | undefined;
  port?: number | undefined;
  resolveContext: (req: IncomingMessage) => McpServerContext | Promise<McpServerContext>;
}

function readBodyLimited(req: IncomingMessage, maxBytes = 1024 * 1024): Promise<string> {
  return new Promise((resolvePromise, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on("data", (chunk: Buffer) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(new Error("Request body exceeds 1 MiB limit"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolvePromise(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function writeJson(res: ServerResponse, status: number, payload: unknown): void {
  if (res.headersSent) return;
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(body),
  });
  res.end(body);
}

const LOCAL_HOSTNAMES = new Set(["localhost", "127.0.0.1", "[::1]"]);

function isLocalUrl(url: string): boolean {
  try {
    return LOCAL_HOSTNAMES.has(new URL(url).hostname);
  } catch {
    return false;
  }
}

/**
 * Binding to loopback does not stop a web page: DNS rebinding reaches the port under the
 * attacker's `Host`, and cross-origin requests carry their `Origin`.
 */
function isLocalRequest({ headers }: IncomingMessage): boolean {
  if (headers.host === undefined || !isLocalUrl(`http://${headers.host}`)) return false;
  return headers.origin === undefined || isLocalUrl(headers.origin);
}

/**
 * Stateless Streamable HTTP MCP Server bound strictly to localhost (127.0.0.1).
 * A single instance safely serves multiple parallel /swarm worktrees without
 * spawning orphan stdio processes or leaking open SQLite file handles.
 */
export function createStatelessMcpHttpServer(options: HttpMcpServerOptions): Server {
  return createServer(async (req, res) => {
    try {
      if (!isLocalRequest(req)) {
        writeJson(res, 403, { error: "Forbidden: Host and Origin must be local." });
        return;
      }

      if (req.method === "GET" && req.url === "/health") {
        writeJson(res, 200, { status: "ok", server: "kolid-mcp", stateless: true });
        return;
      }

      if (req.method !== "POST" || (req.url !== "/mcp" && req.url !== "/")) {
        writeJson(res, 404, { error: "Not Found. Use POST /mcp or GET /health." });
        return;
      }

      let rawBody: string;
      try {
        rawBody = await readBodyLimited(req);
      } catch (err) {
        writeJson(res, 413, {
          jsonrpc: "2.0",
          id: null,
          error: { code: -32600, message: err instanceof Error ? err.message : String(err) },
        });
        return;
      }

      let parsed: JsonRpcRequest;
      try {
        parsed = JSON.parse(rawBody) as JsonRpcRequest;
      } catch (err) {
        writeJson(res, 400, {
          jsonrpc: "2.0",
          id: null,
          error: { code: -32700, message: err instanceof Error ? err.message : String(err) },
        });
        return;
      }

      const rpcResponse = await handleMcpRequest(() => options.resolveContext(req), parsed);
      if (rpcResponse === undefined) {
        res.writeHead(202);
        res.end();
        return;
      }

      writeJson(res, 200, rpcResponse);
    } catch (err) {
      writeJson(res, 500, {
        jsonrpc: "2.0",
        id: null,
        error: { code: -32603, message: err instanceof Error ? err.message : String(err) },
      });
    }
  });
}

export async function startStatelessMcpHttpServer(
  options: HttpMcpServerOptions,
): Promise<{ server: Server; url: string; port: number }> {
  const host = options.host ?? "127.0.0.1";
  const port = options.port ?? 0;
  const server = createStatelessMcpHttpServer(options);

  await new Promise<void>((resolvePromise, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => resolvePromise());
  });

  const addr = server.address();
  const actualPort = typeof addr === "object" && addr !== null ? addr.port : port;
  return {
    server,
    port: actualPort,
    url: `http://${host}:${actualPort}/mcp`,
  };
}
