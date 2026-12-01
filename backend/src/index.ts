import { loadSettings } from "./config.js";
import { buildDeps, initIndex } from "./container.js";
import { createApp } from "./server.js";

const settings = loadSettings();
const deps = buildDeps(settings);
const app = createApp(deps);

app.listen(settings.port, () => {
  console.log(`Support agent API listening on http://localhost:${settings.port}`);
  if (!deps.llm.configured) console.warn("GEMINI_API_KEY is not set: chat will return graceful fallback responses.");
});

void initIndex(deps);
