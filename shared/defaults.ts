/**
 * Runtime defaults shared by the server and the web UI.
 *
 * Dependency-free on purpose (no imports): Node 24 strip-only TS loads it from
 * `server/**`, and the web tree typechecks/bundles it the same way as
 * `shared/wire.ts`. Keep this file to plain `const` declarations — it is a
 * value contract, not a place for logic.
 *
 * Why: the QQ LLM defaults used to be restated in `services/settings.ts`,
 * `services/qq/llm.ts` and the settings form. One binding means a default only
 * changes once, and `server/test/93-wire-contract.test.ts` fails if a local copy
 * reappears.
 */

/** Default OpenAI-compatible chat-completions base URL (no trailing slash). */
export const QQ_LLM_DEFAULT_BASE_URL = 'https://api.deepseek.com/v1';

/** Default intent-classifier model id. */
export const QQ_LLM_DEFAULT_MODEL = 'deepseek-chat';

/** Default request timeout, inside `QQ_LLM_TIMEOUT_MIN_MS..MAX_MS`. */
export const QQ_LLM_DEFAULT_TIMEOUT_MS = 6000;
