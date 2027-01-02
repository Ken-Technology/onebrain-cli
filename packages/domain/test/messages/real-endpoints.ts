/**
 * The models the trials on a real model ask, with a key of yours: the board's own, and the two that
 * check the access rules, each asked about all of them (docs/measurements.md, "Access rules quality").
 * As entries of MODEL_ENDPOINTS.
 */
const melious = {
  url: 'https://api.melious.ai/v1',
  shape: 'openai',
  keyEnv: 'MELIOUS_API_KEY',
  batch: 'none',
};
export const BOARD_MODEL = {
  ...melious,
  name: 'melious',
  model: 'deepseek-v4.1-flash-1017',
  body: { reasoning_effort: 'none' },
  prices: { input: 0.334, cachedInput: 0.033, output: 1.335 },
};
const rules = {
  ...melious,
  body: { reasoning_effort: 'high', max_tokens: 32_000 },
  timeoutMs: 240_000,
};
export const RULE_CHECKERS = [
  {
    ...rules,
    name: 'melious-rules',
    model: 'deepseek-v4.1-flash-1214',
    prices: { input: 0.321, cachedInput: 0.032, output: 1.283 },
  },
  {
    ...rules,
    name: 'melious-rules-2',
    model: 'glm-5.4',
    prices: { input: 1.39, cachedInput: 0.235, output: 3.743 },
  },
];
