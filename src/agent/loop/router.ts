/**
 * Small/large model router (page 2, M9). Off unless ROUTER_ENABLED=true.
 * The small model (models.ts routerLight) answers plain questions. The chat
 * model is used for harder turns.
 */
import { modelFor, parseModelId } from '../models.js';
import { chatModelId, DEFAULT_CHAT_MODEL_ID } from './cost.js';

const ESCALATE_WORD = /\b(why|compare|explain|impact|trend)\b/i;
const SYMBOL = /\b[A-Z]{2,5}(?:\.[A-Z]{1,5})?\b/g;
const RANGE =
  /\b(1W|1M|3M|6M|1Y)\b|\b(last|this)\s+(week|month|year)\b|\b\d{4}-\d{2}-\d{2}\b/i;
const CURRENCY = /\b(USD|CAD|INR)\b|₹|\$/;

export function routerEnabled(): boolean {
  const raw = process.env.ROUTER_ENABLED?.trim().toLowerCase();
  return raw === 'true' || raw === '1';
}

export function sonnetModelId(): string {
  const configured = chatModelId();
  if (isHaikuModel(configured)) return DEFAULT_CHAT_MODEL_ID;
  return configured;
}

export function shouldEscalateMessage(message: string): boolean {
  if (ESCALATE_WORD.test(message)) return true;
  const symbols = message.match(SYMBOL) ?? [];
  if (new Set(symbols).size >= 2) return true;
  if (RANGE.test(message) && CURRENCY.test(message)) return true;
  return false;
}

export function selectChatModel(args: {
  enabled: boolean;
  message: string;
  previousEscalated: boolean;
}): string {
  if (!args.enabled) return chatModelId();
  if (args.previousEscalated || shouldEscalateMessage(args.message)) {
    return sonnetModelId();
  }
  return modelFor('routerLight');
}

/** True for the router's small model (any Haiku, or whatever ROUTER_LIGHT_MODEL_ID names). */
export function isHaikuModel(modelId: string): boolean {
  return modelId === modelFor('routerLight') || parseModelId(modelId)?.family === 'haiku';
}
