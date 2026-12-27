// Vercel serverless entry. The handler lives in src/app.ts so it is identical
// no matter which entry point Vercel resolves.
import handler from '../src/app.js';

export default handler;

// Track the SSE order stream instead of buffering it until the stream ends.
export const config = {
  supportsResponseStreaming: true,
};
