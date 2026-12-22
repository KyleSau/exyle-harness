'use strict';
/*
 * How the window counts an allowance: in tokens, as the website does, never in credits.
 *
 * The server keeps a balance in credits and tells a program three things (GET /v1/me): what a typical message costs
 * in the chat (message_credits), how many tokens that message is (message_tokens), and how many times the chat's
 * price a call from this app pays (factor). A balance is shown in whole typical messages, so the window never promises
 * more than there is. What one task used is shown in proportion, to the nearest hundred, with "about".
 *
 * A server that sends none of the three is counted at 3 credits, 3,100 tokens and five times: the smaller number.
 */
(function () {
  const positive = (v, otherwise) => (Number(v) > 0 ? Number(v) : otherwise);

  /** chat: credits a typical message costs in the chat; app: what it costs from this app; size: its tokens. */
  function rate(me) {
    const m = me || {};
    const chat = positive(m.message_credits, 3);
    return { chat, app: chat * positive(m.factor, 5), size: positive(m.message_tokens, 3100) };
  }

  /** Tokens that `credits` still buy from this app, in whole typical messages. */
  function left(credits, me) {
    const r = rate(me);
    return Math.max(0, Math.floor((Number(credits) || 0) / r.app)) * r.size;
  }

  /**
   * Tokens that a cost at the chat's list price (in credits, as the agent engine reckons a task) comes to. The app
   * pays `factor` times that, and a typical message from the app costs `factor` times as much, so the factor drops out.
   */
  function used(listCredits, me) {
    const r = rate(me);
    return Math.max(0, Math.round((((Number(listCredits) || 0) / r.chat) * r.size) / 100) * 100);
  }

  /** Written short and never rounded up, as on the website: 75M, 7.5M, 1.5B, 15,000, 3,100. */
  function short(n) {
    const v = Math.max(0, Math.floor(Number(n) || 0));
    const tenths = (x) => String(Math.floor(x * 10) / 10);
    if (v >= 1e9) return `${tenths(v / 1e9)}B`;
    if (v >= 1e7) return `${Math.floor(v / 1e6)}M`;
    if (v >= 1e6) return `${tenths(v / 1e6)}M`;
    if (v >= 1e4) return (Math.floor(v / 1000) * 1000).toLocaleString('en-US');
    return v.toLocaleString('en-US');
  }

  /** Nearly out: fewer than a dozen typical messages from this app are left. */
  const low = (credits, me) => Math.floor((Number(credits) || 0) / rate(me).app) < 12;

  /** Whether this app's use counts for more than the same use in the website's chat. */
  const countsMore = (me) => rate(me).app > rate(me).chat;

  window.exyleTokens = { left, used, short, low, countsMore };
})();
