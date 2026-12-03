import {
  estimatePromptTokens,
  type PromptTokenRequest,
  type PromptTokenResponse,
} from './prompt-token-estimate.js';

self.addEventListener('message', ({ data }: MessageEvent<PromptTokenRequest>) => {
  let response: PromptTokenResponse;
  try {
    response = { id: data.id, estimate: estimatePromptTokens(data.fields) };
  } catch {
    response = { id: data.id, estimate: null };
  }
  self.postMessage(response);
});
