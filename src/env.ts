import { existsSync, readFileSync } from 'node:fs';

// Load .env from the current directory (KEY=value lines), without overriding real env vars.
// Imported first by the CLI so every module (e.g. the User-Agent in util/http.ts) sees the values.
if (existsSync('.env')) {
  for (const line of readFileSync('.env', 'utf8').split('\n')) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
    if (m && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
}
