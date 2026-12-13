import { createRuntime } from '../server/runtime.js';

// Vercel invokes the default export as a Node request handler; an Express app is one.
const { app } = await createRuntime();

export default app;
