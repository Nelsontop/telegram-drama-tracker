/**
 * The single source of the "this command still owes its final reply" predicate
 * (ADR-0002; GLOSSARY: **final-reply**).
 *
 * Plain ESM on purpose, and dependency-free on purpose: two very different
 * runtimes must consume the exact same binding.
 *
 *  - `server/src/services/qq/final-reply.ts` imports it as the eligibility
 *    guard of every state write (a row whose `final_reply_sent` is already 1 is
 *    never rewritten);
 *  - `scripts/dev-finalizer.mjs` imports it for its terminal-notification
 *    UPDATE. The finalizer is launched by `systemd-run` and has to survive a
 *    broken application build, so it cannot import TypeScript — but it can
 *    import this file, which is why the predicate is not duplicated there.
 */
export const FINAL_REPLY_ELIGIBLE = 'final_reply_sent = 0';
