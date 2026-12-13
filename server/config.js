export const LIMITS = {
  titleMaxLength: 200,
  contentMaxBytes: 1_000_000,
  uploadMaxBytes: 4_000_000,
  importedHtmlMaxBytes: 1_000_000,
  searchQueryMaxLength: 200,
};

// Server-side p95 budgets in milliseconds. PRODUCTION.md explains where each number comes from;
// scripts/latency-gate.js fails the build when one is exceeded.
export const LATENCY_BUDGETS_MS = {
  'GET /api/documents': 50,
  'GET /api/documents/:id': 50,
  'PATCH /api/documents/:id': 100,
  'POST /api/documents/import': 1500,
  // Server-side, excluding the embedding call (the gate uses a local embedder; the production
  // probe measures the real end-to-end search including the model).
  'GET /api/search': 150,
};

export const RATE_LIMITS = {
  writesPerMinutePerUser: 120,
  importsPerMinutePerUser: 10,
  signInsPerMinutePerIp: 20,
  searchesPerMinutePerUser: 60,
};

export const ROLES = ['viewer', 'editor'];

export const SEED_USERS = [
  { email: 'alice@example.com', name: 'Alice Chen' },
  { email: 'bob@example.com', name: 'Bob Martinez' },
  { email: 'carol@example.com', name: 'Carol Okafor' },
];
