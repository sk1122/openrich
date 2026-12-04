import { createServer } from 'node:http';
import { createHash, randomBytes } from 'node:crypto';

/**
 * OAuth 2.1 login for a remote MCP server (MCP authorization spec): discovery, dynamic client
 * registration, PKCE S256, redirect to 127.0.0.1. You sign in with your own account in your browser;
 * the access token comes back to this machine only.
 */
export async function mcpLogin(
  mcpUrl: string,
  opts: { onUrl: (url: string) => void; clientName?: string; timeoutMs?: number },
): Promise<{ accessToken: string; expiresIn?: number }> {
  const origin = new URL(mcpUrl).origin;
  const prm = await (await fetch(`${origin}/.well-known/oauth-protected-resource`)).json() as any;
  const issuer: string = prm.authorization_servers[0];
  const meta = await (await fetch(`${issuer.replace(/\/$/, '')}/.well-known/oauth-authorization-server`)).json() as any;

  const verifier = randomBytes(32).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  const state = randomBytes(16).toString('base64url');

  // Local callback server on a free port.
  let resolveCode!: (c: string) => void;
  let rejectCode!: (e: Error) => void;
  const gotCode = new Promise<string>((res, rej) => { resolveCode = res; rejectCode = rej; });
  const server = createServer((req, res) => {
    const u = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (u.pathname !== '/callback') { res.writeHead(404).end(); return; }
    const err = u.searchParams.get('error');
    if (err) { res.end(`Sign-in failed: ${err}. You can close this tab.`); rejectCode(new Error(`oauth: ${err}`)); return; }
    if (u.searchParams.get('state') !== state) { res.writeHead(400).end('state mismatch'); return; }
    res.end('Signed in. You can close this tab and go back to the terminal.');
    resolveCode(u.searchParams.get('code') ?? '');
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as any).port as number;
  const redirectUri = `http://127.0.0.1:${port}/callback`;

  try {
    const reg = await fetch(meta.registration_endpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        client_name: opts.clientName ?? 'openrich',
        redirect_uris: [redirectUri],
        grant_types: ['authorization_code'],
        response_types: ['code'],
        token_endpoint_auth_method: 'none',
      }),
    });
    if (!reg.ok) throw new Error(`client registration: HTTP ${reg.status} ${await reg.text()}`);
    const { client_id } = await reg.json() as any;

    const auth = new URL(meta.authorization_endpoint);
    auth.search = new URLSearchParams({
      response_type: 'code',
      client_id,
      redirect_uri: redirectUri,
      code_challenge: challenge,
      code_challenge_method: 'S256',
      state,
      resource: prm.resource ?? mcpUrl,
      ...(meta.scopes_supported?.length ? { scope: meta.scopes_supported.join(' ') } : {}),
    }).toString();
    opts.onUrl(auth.toString());

    const code = await Promise.race([
      gotCode,
      new Promise<string>((_, rej) => setTimeout(() => rej(new Error('login timed out')), opts.timeoutMs ?? 300000)),
    ]);
    const tok = await fetch(meta.token_endpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code,
        redirect_uri: redirectUri,
        client_id,
        code_verifier: verifier,
        resource: prm.resource ?? mcpUrl,
      }),
    });
    if (!tok.ok) throw new Error(`token exchange: HTTP ${tok.status} ${await tok.text()}`);
    const t = await tok.json() as any;
    return { accessToken: t.access_token, expiresIn: t.expires_in };
  } finally {
    server.close();
  }
}
