import { companion } from './companion-worker.js';

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    // The companion's brain
    if (url.pathname === '/api/companion') {
      return companion(request, env);
    }

    // Everything else: serve the companion page from /public
    return env.ASSETS.fetch(request);
  }
};

