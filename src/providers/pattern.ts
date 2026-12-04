import type { Finding, Provider } from '../types.ts';
import { hasNameAndDomain } from '../util/names.ts';
import { candidates } from '../util/patterns.ts';
import { gravatarExists, mxHosts, openpgpLookup, reacherCheck } from './signals.ts';
import { smtpCheck } from './smtp.ts';

const MAX_CANDIDATES = 8;

/**
 * Free email finder: guess addresses from name + domain, then confirm with free signals.
 * Order of evidence: Reacher SMTP check (if REACHER_URL set) > OpenPGP verified key > Gravatar > learned domain pattern.
 */
export const patternProvider: Provider = {
  id: 'pattern',
  kind: 'free',
  description: 'Email pattern guess + free checks (MX, OpenPGP, Gravatar, optional self-hosted Reacher)',
  provides: ['email'],
  needs: (q) => hasNameAndDomain(q) && !q.email,
  async run(q, ctx) {
    const domain = q.domain!;
    let info = ctx.store.getDomainInfo(domain);
    if (!info) {
      info = { catchAll: null, mx: await mxHosts(domain) };
      ctx.store.setDomainInfo(domain, info);
    }
    if (info.mx.length === 0) {
      ctx.log(`pattern: ${domain} has no MX records, it cannot receive email`);
      return [];
    }
    const known = ctx.store.knownPattern(domain);
    const cands = candidates(q.firstName!, q.lastName!, domain, known).slice(0, MAX_CANDIDATES);
    const out: Finding[] = [];

    // Free existence signals, in parallel.
    const signals = await Promise.all(
      cands.map(async (c) => {
        const [pgp, grav] = await Promise.all([openpgpLookup(ctx.fetch, c.email), gravatarExists(ctx.fetch, c.email)]);
        return { ...c, pgp, grav };
      }),
    );
    for (const s of signals) {
      if (s.pgp) out.push({ field: 'email', value: s.email, source: 'openpgp', confidence: 0.9, evidence: `verified key: ${s.pgp[0] ?? ''}` });
      if (s.grav) out.push({ field: 'email', value: s.email, source: 'gravatar', confidence: 0.75, evidence: 'gravatar exists for this address' });
    }

    // SMTP verification through the user's own Reacher instance.
    const reacher = ctx.env.REACHER_URL;
    if (reacher && info.catchAll !== true) {
      for (const c of cands) {
        try {
          const r = await reacherCheck(ctx.fetch, reacher, c.email);
          if (r.catchAll !== null && info.catchAll === null) {
            info.catchAll = r.catchAll;
            ctx.store.setDomainInfo(domain, info);
          }
          if (r.catchAll) break; // every address "exists": SMTP cannot tell them apart
          if (r.reachable === 'safe') {
            out.push({ field: 'email', value: c.email, source: 'smtp', confidence: 0.92, evidence: `SMTP accepted (${c.pattern})` });
            break;
          }
        } catch (e) {
          ctx.log(`pattern: reacher failed: ${(e as Error).message}`);
          break;
        }
      }
    } else if (ctx.env.SMTP_CHECK === 'on' && info.catchAll !== true) {
      // Built-in SMTP check against the first MX that answers.
      for (const mx of info.mx.slice(0, 2)) {
        try {
          const r = await smtpCheck(mx, domain, cands.map((c) => c.email), { helo: ctx.env.SMTP_HELO, from: ctx.env.SMTP_FROM });
          info.catchAll = r.catchAll;
          ctx.store.setDomainInfo(domain, info);
          const accepted = cands.filter((c) => r.verdicts.get(c.email) === true);
          // One accepted address is strong evidence; several accepted means the server is lenient.
          const conf = accepted.length === 1 ? 0.92 : 0.6;
          for (const c of accepted.slice(0, 3)) {
            out.push({ field: 'email', value: c.email, source: 'smtp', confidence: conf, evidence: `SMTP RCPT accepted (${c.pattern})` });
          }
          if (r.catchAll) ctx.log(`pattern: ${domain} is catch-all, SMTP cannot confirm a mailbox`);
          break;
        } catch (e) {
          ctx.log(`pattern: smtp ${mx}: ${(e as Error).message}`);
        }
      }
    }

    // Unconfirmed best guess, so the caller always gets something. Low confidence on purpose.
    if (out.length === 0 && cands[0]) {
      const conf = known ? (info.catchAll ? 0.5 : 0.6) : 0.15;
      out.push({
        field: 'email',
        value: cands[0].email,
        source: 'guess',
        confidence: conf,
        evidence: known ? `learned pattern for ${domain}: ${known}` : `most common pattern ${cands[0].pattern}, unverified`,
      });
    }
    return out;
  },
};
