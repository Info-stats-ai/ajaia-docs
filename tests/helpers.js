import request from 'supertest';
import { createApp } from '../server/app.js';
import { openDatabase } from '../server/db.js';
import { createLogger } from '../server/observability.js';
import { hashingEmbedder } from '../server/embeddings.js';

const UNLIMITED = { writesPerMinutePerUser: 1_000_000, importsPerMinutePerUser: 1_000_000, signInsPerMinutePerIp: 1_000_000, searchesPerMinutePerUser: 1_000_000 };

export async function startTestApp({ rateLimits = UNLIMITED, embedder = hashingEmbedder(), redis = null } = {}) {
  const db = await openDatabase({});
  const app = createApp({ db, sessionSecret: 'test-secret', logger: createLogger({ silent: true }), rateLimits, embedder, redis });

  // An authenticated client that behaves like the real frontend (sends the client header on writes).
  async function signIn(email) {
    const agent = request.agent(app);
    const response = await agent.post('/api/session').set('x-ajaia-client', '1').send({ email });
    if (response.status !== 200) throw new Error(`sign-in failed for ${email}: ${response.status}`);
    const withHeader = (method) => (url) => agent[method](url).set('x-ajaia-client', '1');
    return {
      user: response.body.user,
      get: (url) => agent.get(url),
      post: withHeader('post'),
      patch: withHeader('patch'),
      put: withHeader('put'),
      delete: withHeader('delete'),
    };
  }

  return { app, db, signIn, anonymous: request(app), drain: () => app.locals.search.drain(), close: () => db.close() };
}
