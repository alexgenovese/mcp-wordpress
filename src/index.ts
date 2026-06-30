#!/usr/bin/env node
/**
 * WordPress MCP Server
 *
 * Community edition — connects to any WordPress site via REST API.
 *
 * Usage (stdio - for Claude Desktop / Cursor / VS Code):
 *   WORDPRESS_URL=https://your-site.com WORDPRESS_USERNAME=user WORDPRESS_APP_PASSWORD=pass npx @alexgenovese/wordpress-mcp
 *
 * Usage (HTTP - Streamable HTTP transport):
 *   WORDPRESS_URL=https://your-site.com WORDPRESS_USERNAME=user WORDPRESS_APP_PASSWORD=pass npx @alexgenovese/wordpress-mcp --http
 */

import { randomUUID } from 'node:crypto';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  StreamableHTTPServerTransport,
} from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { createMcpExpressApp } from '@modelcontextprotocol/sdk/server/express.js';
import { isInitializeRequest } from '@modelcontextprotocol/sdk/types.js';

import { createServer } from './server.js';
import { TOOLS } from './tools.js';

/**
 * Read config from environment variables
 */
function getConfig() {
  const siteUrl = process.env.WORDPRESS_URL;
  const username = process.env.WORDPRESS_USERNAME;
  const applicationPassword = process.env.WORDPRESS_APP_PASSWORD;

  if (!siteUrl || !username || !applicationPassword) {
    return null;
  }

  return { siteUrl, username, applicationPassword };
}

/**
 * Extract config safely per-request from custom security HTTP headers or global process.env
 * Avoids global process.env pollution and race conditions in concurrent environments.
 */
function getRequestConfig(req: any) {
  const siteUrl = req.headers['x-wp-url'] || process.env.WORDPRESS_URL;
  const username = req.headers['x-wp-username'] || process.env.WORDPRESS_USERNAME;
  const applicationPassword = req.headers['x-wp-password'] || process.env.WORDPRESS_APP_PASSWORD;

  if (!siteUrl || !username || !applicationPassword) {
    return null;
  }

  return { siteUrl, username, applicationPassword };
}

/**
 * Start in stdio mode (for Claude Desktop, Cursor, VS Code)
 */
async function startStdio() {
  const config = getConfig();
  const server = createServer(config ?? undefined);
  const transport = new StdioServerTransport();
  await server.connect(transport);

  console.error('WordPress MCP Server running on stdio');
  console.error(`Site URL: ${config?.siteUrl ?? '(not configured yet)'}`);
  console.error(`Tools available: ${TOOLS.length}`);
  console.error('Ready for MCP client\n');
}

/**
 * Simple in-memory rate limiter middleware for HTTP endpoint protection
 */
const ipRequests: Record<string, { count: number; resetTime: number }> = {};
const RATE_LIMIT_WINDOW = 60 * 1000; // 1 minute
const MAX_REQUESTS = 100; // Max 100 requests per minute

function rateLimiter(req: any, res: any, next: any) {
  const ip = req.ip || req.headers['x-forwarded-for'] || req.socket?.remoteAddress || 'unknown';
  const now = Date.now();

  if (!ipRequests[ip] || now > ipRequests[ip].resetTime) {
    ipRequests[ip] = {
      count: 1,
      resetTime: now + RATE_LIMIT_WINDOW,
    };
    next();
    return;
  }

  if (ipRequests[ip].count >= MAX_REQUESTS) {
    res.status(429).json({
      jsonrpc: '2.0',
      error: { code: -32001, message: 'Rate limit exceeded. Try again in a minute.' },
      id: null,
    });
    return;
  }

  ipRequests[ip].count++;
  next();
}

/**
 * Start in HTTP mode (Streamable HTTP transport)
 */
async function startHttp() {
  const port = parseInt(process.env.PORT || '3000', 10);
  const app = createMcpExpressApp({ host: '0.0.0.0' });

  // Custom Secure CORS Policy Configuration
  const allowedOrigins = process.env.ALLOWED_ORIGINS ? process.env.ALLOWED_ORIGINS.split(',') : null;

  app.use((req: any, res: any, next: any) => {
    const origin = req.headers.origin;
    if (origin) {
      if (!allowedOrigins || allowedOrigins.includes(origin)) {
        res.setHeader('Access-Control-Allow-Origin', origin);
      } else {
        res.status(403).send('CORS Policy: Origin not allowed');
        return;
      }
    } else {
      res.setHeader('Access-Control-Allow-Origin', '*');
    }
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, mcp-session-id, Accept, mcp-protocol-version, x-wp-url, x-wp-username, x-wp-password');
    res.setHeader('Access-Control-Expose-Headers', 'mcp-session-id');

    if (req.method === 'OPTIONS') {
      res.sendStatus(204);
      return;
    }
    next();
  });

  // Apply Rate Limiting
  app.use(rateLimiter);

  const transports: Record<string, StreamableHTTPServerTransport> = {};

  app.post('/mcp', async (req: any, res: any) => {
    const sessionId = req.headers['mcp-session-id'] as string | undefined;

    try {
      let transport: StreamableHTTPServerTransport;

      if (sessionId && transports[sessionId]) {
        transport = transports[sessionId];
      } else if (!sessionId && isInitializeRequest(req.body)) {
        transport = new StreamableHTTPServerTransport({
          sessionIdGenerator: () => randomUUID(),
          onsessioninitialized: (sid: string) => {
            transports[sid] = transport;
          },
        });

        transport.onclose = () => {
          const sid = transport.sessionId;
          if (sid && transports[sid]) {
            delete transports[sid];
          }
        };

        // Extract credentials securely from request headers
        const config = getRequestConfig(req);
        const server = createServer(config ?? undefined);
        await server.connect(transport);
        await transport.handleRequest(req, res, req.body);
        return;
      } else {
        res.status(400).json({
          jsonrpc: '2.0',
          error: { code: -32000, message: 'Bad Request: No valid session ID provided' },
          id: null,
        });
        return;
      }

      await transport.handleRequest(req, res, req.body);
    } catch (error) {
      console.error('Error handling MCP request:', error);
      if (!res.headersSent) {
        res.status(500).json({
          jsonrpc: '2.0',
          error: { code: -32603, message: 'Internal server error' },
          id: null,
        });
      }
    }
  });

  app.get('/mcp', async (req: any, res: any) => {
    const sessionId = req.headers['mcp-session-id'] as string | undefined;
    if (!sessionId || !transports[sessionId]) {
      res.status(400).send('Invalid or missing session ID');
      return;
    }
    await transports[sessionId].handleRequest(req, res);
  });

  app.delete('/mcp', async (req: any, res: any) => {
    const sessionId = req.headers['mcp-session-id'] as string | undefined;
    if (!sessionId || !transports[sessionId]) {
      res.status(400).send('Invalid or missing session ID');
      return;
    }
    await transports[sessionId].handleRequest(req, res);
  });

  app.get('/', (_req: any, res: any) => {
    res.json({
      name: '@alexgenovese/wordpress-mcp',
      version: '1.0.5',
      status: 'ok',
      tools: TOOLS.length,
      transport: 'streamable-http',
      endpoints: { mcp: '/mcp' },
      copyright: 'Copyright (c) 2026 Alex Genovese (https://alexgenovese.com)'
    });
  });

  const config = getConfig();
  app.listen(port, () => {
    console.log(`WordPress MCP Server (HTTP) listening on port ${port}`);
    console.log(`Site URL: ${config?.siteUrl ?? '(not configured yet)'}`);
    console.log(`Tools available: ${TOOLS.length}`);
    console.log(`MCP endpoint: http://localhost:${port}/mcp`);
  });

  process.on('SIGINT', async () => {
    console.log('\nShutting down...');
    for (const sessionId in transports) {
      try {
        await transports[sessionId].close();
        delete transports[sessionId];
      } catch {
        // Ignore cleanup errors
      }
    }
    process.exit(0);
  });
}

/**
 * Main entry point
 */
async function main() {
  const useHttp = process.argv.includes('--http');
  if (useHttp) {
    await startHttp();
  } else {
    await startStdio();
  }
}

/**
 * Smithery expects a default export that returns a Server instance.
 */
export default function createSmitheryServer(opts?: { config?: { WORDPRESS_URL?: string; WORDPRESS_USERNAME?: string; WORDPRESS_APP_PASSWORD?: string } }) {
  if (opts?.config?.WORDPRESS_URL) process.env.WORDPRESS_URL = opts.config.WORDPRESS_URL;
  if (opts?.config?.WORDPRESS_USERNAME) process.env.WORDPRESS_USERNAME = opts.config.WORDPRESS_USERNAME;
  if (opts?.config?.WORDPRESS_APP_PASSWORD) process.env.WORDPRESS_APP_PASSWORD = opts.config.WORDPRESS_APP_PASSWORD;
  const config = getConfig();
  return createServer(config ?? undefined);
}

main().catch((error) => {
  console.error('Fatal error:', error);
  process.exit(1);
});
