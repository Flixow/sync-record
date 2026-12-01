// What the page shows before a priced click: the price of the configured model, whether the text leaves this machine, and the estimate of a
// request as it would be sent now. One source for the shorts step and the four other places that can ask the model. Never calls the model.

import { estimateRun, KNOWN_PRICES, type ModelOffer, type ModelPrice } from "../../shared/shorts-proposals.js";
import { ANTHROPIC_THINKING_HEADROOM_TOKENS, llmTransport, type LlmPrompt, type LlmSettings } from "./llm.js";

/** A model name of a hosted vendor: a gateway on a local address in front of one is still a paid cloud service. */
const HOSTED_MODEL = /^(anthropic|openai|google|claude|gpt|gemini|o\d)\b|\/(claude|gpt|gemini)/i;

/** `LLM_PRICE_*` when the host set both, else the table of known models; null when the price is unknown. */
export function modelPrice(llm: LlmSettings | null): ModelPrice | null {
  if (llm === null) return null;
  if (llm.priceInUsdPerMTok !== undefined && llm.priceOutUsdPerMTok !== undefined) return { inUsdPerMTok: llm.priceInUsdPerMTok, outUsdPerMTok: llm.priceOutUsdPerMTok };
  return KNOWN_PRICES[llm.model] ?? null;
}

/** The offer for a request whose estimate is `estimate` (null: nothing to send yet); `replaces` is the kept answer a click would replace. */
export function modelOffer(llm: LlmSettings | null, estimate: ModelOffer["estimate"], replaces: ModelOffer["replaces"]): ModelOffer {
  return {
    available: llm !== null,
    // a loopback address in front of the Anthropic API (a proxy) is still the paid service
    local: llm !== null && llm.provider !== "anthropic" && !HOSTED_MODEL.test(llm.model) && llm.url !== null && llmTransport(llm.url)?.local === true,
    model: llm?.model ?? null,
    estimate: llm === null ? null : estimate,
    replaces,
  };
}

/** The offer for one prompt: its characters, the answer budget it asks for (plus the thinking headroom of provider "anthropic") and the price. */
export function promptOffer(llm: LlmSettings | null, prompt: LlmPrompt | null, replaces: ModelOffer["replaces"]): ModelOffer {
  if (llm === null || prompt === null) return modelOffer(llm, null, replaces);
  const maxOutputTokens = (prompt.maxTokens ?? 1024) + (llm.provider === "anthropic" ? ANTHROPIC_THINKING_HEADROOM_TOKENS : 0);
  return modelOffer(llm, estimateRun({ promptChars: prompt.system.length + prompt.user.length, maxOutputTokens, price: modelPrice(llm) }), replaces);
}
