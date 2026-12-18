import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { mainLoader } from "../helpers/load-main.mjs";

const keyPref = "openai.apiKey";
const defaultModel = "gpt-image-2.5-flare";
const catalog = () => Response.json({ data: [{ id: defaultModel }, { id: "gpt-image-1" }] });
const routerCatalog = () => Response.json({ data: [{
  id: "example/image", name: "Example Image",
  architecture: { input_modalities: ["text"], output_modalities: ["image"] },
  supported_parameters: {
    aspect_ratio: { type: "enum", values: ["1:1"] },
    input_references: { type: "range", min: 0, max: 1 },
  },
}] });

function subject(fetch, initial = { [keyPref]: "previous-key" }, persist = true, env = {}) {
  const values = new Map(Object.entries(initial));
  let writes = 0;
  const prefs = {
    getString: (key) => values.get(key) ?? "",
    getObject: (key, fallback) => values.get(key) ?? fallback,
    hasString: (key) => values.has(key),
    hasObject: (key) => values.has(key),
    setString: (key, value) => values.set(key, value),
    setObject: (key, value) => values.set(key, value),
    remove: (key) => values.delete(key),
    persist: () => { writes++; return persist; },
  };
  const load = mainLoader({ prefs, fetch, env });
  const apiKeys = load(fileURLToPath(new URL("../../src/main/lib/api-key-settings.ts", import.meta.url)));
  const connection = load(fileURLToPath(new URL("../../src/main/lib/generation-connection.ts", import.meta.url)));
  const provider = load(fileURLToPath(new URL("../../src/main/lib/image-provider.ts", import.meta.url)));
  const settings = load(fileURLToPath(new URL("../../src/main/lib/read-generation-settings.ts", import.meta.url)));
  const imageSettings = load(fileURLToPath(new URL("../../src/main/lib/generation-settings.ts", import.meta.url)));
  const connectionHandler = load(fileURLToPath(new URL("../../src/main/lib/set-generation-connection.ts", import.meta.url)));
  const account = load(fileURLToPath(new URL("../../src/main/lib/codex-account.ts", import.meta.url)));
  const codexModels = load(fileURLToPath(new URL("../../src/main/lib/codex-models.ts", import.meta.url)));
  codexModels.readCodexModelSettings = async () => ({ codexSelectionId: "test-account-plus", model: "gpt-6.2-sol", models: [{ id: "gpt-6.2-sol", name: "GPT-6.2 Sol", qualities: [], maxReferenceImages: 2 }] });
  return {
    save: apiKeys.saveValidatedApiKey,
    remove: apiKeys.removeStoredApiKey,
    useConnection: connection.saveConnection,
    provider: provider.resolveProviderName,
    getProvider: provider.getProvider,
    readSettings: settings.readGenerationSettings,
    saveImageSettings: imageSettings.saveImageSettings,
    setConnection: (connection, running = false) => connectionHandler.setGenerationConnection(connection, running),
    account, codexModels,
    values, writes: () => writes,
  };
}

test("OpenAI validates through the authenticated model list, then preserves a supported saved choice", async () => {
  const saved = { model: "gpt-image-1", quality: "high" };
  const app = subject(async (url, options) => {
    assert.equal(url, "https://api.openai.com/v1/models");
    assert.equal(options.headers.Authorization, "Bearer sk-test");
    assert.equal(app.values.get(keyPref), "previous-key");
    return catalog();
  }, { [keyPref]: "previous-key", "imageGeneration.openai": saved });
  const result = await app.save("  sk-test  ");
  assert.equal(result.model, saved.model);
  assert.equal(result.quality, saved.quality);
  assert.equal(result.hasApiKey, true);
  assert.equal(result.codexSelectionId, "");
  assert.equal(app.values.get(keyPref), "sk-test");
  assert.equal(app.writes(), 1);
});

test("a forced ChatGPT provider can confirm a newly signed-in account without persisting a connection", async () => {
  const initial = { [keyPref]: "sk-test", "imageGeneration.connection": "api" };
  const app = subject(async () => { throw new Error("must not call the API"); }, initial, true, { ICON_PROVIDER: " codex " });
  let state = "signed_out";
  app.account.getCodexStatus = async () => ({ state, email: state === "ready" ? "test@example.com" : "", error: "" });
  assert.equal((await app.readSettings()).ready, false);
  assert.equal((await app.setConnection("codex")).ready, false);
  state = "ready";
  const confirmed = await app.setConnection("codex");
  assert.equal(confirmed.ready, true);
  assert.equal(confirmed.provider, "codex");
  assert.equal(confirmed.codex.email, "test@example.com");
  assert.equal(confirmed.codexSelectionId, "test-account-plus");
  for (const connection of ["api", "none"]) await assert.rejects(app.setConnection(connection), /provider is fixed/);
  assert.equal(app.writes(), 0);
  assert.deepEqual(Object.fromEntries(app.values), initial);
});

test("other forced providers still reject connection changes", async () => {
  for (const forced of ["openai", "openrouter", "gemini", "mock"]) {
    const app = subject(async () => { throw new Error("must not call the API"); }, {}, true, { ICON_PROVIDER: forced });
    for (const connection of ["codex", "api", "none"]) await assert.rejects(app.setConnection(connection), /provider is fixed/);
    assert.equal(app.writes(), 0);
  }
});

test("ChatGPT catalog failures prevent readiness and preserve the previous connection", async () => {
  const app = subject(async () => catalog());
  app.account.getCodexStatus = async () => ({ state: "ready", email: "test@example.com", error: "" });
  app.codexModels.readCodexModelSettings = async () => { throw new Error("Could not load ChatGPT models."); };
  await assert.rejects(app.setConnection("codex"), /Could not load ChatGPT models/);
  assert.equal(app.provider(), "openai");
  assert.equal(app.writes(), 0);
  app.useConnection("codex");
  const result = await app.readSettings();
  assert.equal(result.ready, false);
  assert.equal(result.codex.state, "ready");
  assert.equal(result.errorCode, "codex_models");
  assert.equal(result.models.length, 0);
});

test("connection changes validate the selected method and refuse disconnect during generation", async () => {
  const app = subject(async () => catalog());
  app.account.getCodexStatus = async () => ({ state: "signed_out", email: "", error: "" });
  await assert.rejects(app.setConnection("codex"), /Connect ChatGPT/);
  assert.equal(app.writes(), 0);
  app.account.getCodexStatus = async () => ({ state: "ready", email: "test@example.com", error: "" });
  assert.equal((await app.setConnection("codex")).ready, true);
  assert.equal(app.provider(), "codex");
  assert.equal((await app.setConnection("api")).provider, "openai");
  await assert.rejects(app.setConnection("none", true), /Stop generation/);
  assert.equal(app.values.get("imageGeneration.connection"), "api");
  assert.equal((await app.setConnection("none")).ready, false);
  assert.equal(app.values.get(keyPref), "previous-key");
  assert.equal(app.values.get("imageGeneration.connection"), "none");
});

test("existing API users retain their provider; Codex selection persists without removing their key", () => {
  for (const [key, expected] of [["sk-test", "openai"], ["sk-or-test", "openrouter"]]) {
    const app = subject(async () => catalog(), { [keyPref]: key });
    assert.equal(app.provider(), expected);
    app.useConnection("codex");
    assert.equal(app.provider(), "codex");
    assert.equal(app.values.get(keyPref), key);
    app.useConnection("api");
    assert.equal(app.provider(), expected);
    assert.equal(app.values.get(keyPref), key);
  }
});

test("failed connection persistence restores the previous provider", () => {
  for (const initial of [{}, { "imageGeneration.connection": "api" }]) {
    const app = subject(async () => catalog(), initial, false);
    assert.throws(() => app.useConnection("codex"), /Could not save/);
    assert.equal(app.provider(), "openai");
    assert.deepEqual(Object.fromEntries(app.values), initial);
  }
});

test("disconnecting Codex persists across launch and never falls back to a saved API key", async () => {
  const noRequest = async () => { throw new Error("disconnect must not contact any provider"); };
  const initial = { [keyPref]: "sk-test", "imageGeneration.connection": "codex" };
  const app = subject(noRequest, initial);
  app.useConnection("none");
  assert.equal(app.values.get(keyPref), initial[keyPref]);
  for (const instance of [app, subject(noRequest, Object.fromEntries(app.values))]) {
    const settings = await instance.readSettings();
    assert.equal(settings.ready, false);
    assert.equal(settings.provider, "");
    assert.equal(settings.hasApiKey, true);
    assert.throws(() => instance.getProvider(), /Choose a generation method/);
  }
  app.useConnection("codex");
  assert.equal(app.provider(), "codex");
});

test("a failed disconnect keeps Codex selected", () => {
  const initial = { [keyPref]: "sk-test", "imageGeneration.connection": "codex" };
  const app = subject(async () => catalog(), initial, false);
  assert.throws(() => app.useConnection("none"), /Could not save/);
  assert.deepEqual(Object.fromEntries(app.values), initial);
  assert.equal(app.provider(), "codex");
});

test("removing a key disconnects locally while preserving model choices and other preferences", () => {
  for (const key of ["sk-test", "sk-or-test"]) {
    const remaining = {
      "imageGeneration.openai": { model: defaultModel, quality: "high" },
      "imageGeneration.openrouter": { model: "example/image", quality: "" },
      "ui.theme": "dark",
    };
    const app = subject(async () => { throw new Error("removal must not contact the provider"); }, { ...remaining, [keyPref]: key });
    app.remove();
    assert.deepEqual(Object.fromEntries(app.values), remaining);
    assert.equal(app.writes(), 1);
    app.remove();
    assert.equal(app.writes(), 1);
  }
});

test("failed key removal restores the saved key and model choices", () => {
  const initial = { [keyPref]: "sk-test", "imageGeneration.openai": { model: defaultModel, quality: "high" } };
  const app = subject(async () => { throw new Error("no request expected"); }, initial, false);
  assert.throws(() => app.remove(), /Could not remove the API key/);
  assert.deepEqual(Object.fromEntries(app.values), initial);
});

test("authentication, permission, rate-limit, service and connection failures keep the old key", async () => {
  for (const [status, code] of [[401, "invalid_key"], [403, "permissions"], [429, "rate_limit"], [500, "service"], [503, "service"]]) {
    const app = subject(async () => new Response("secret provider response", { status }));
    await assert.rejects(app.save("sk-test"), (error) => error.code === code && !error.message.includes("secret"));
    assert.equal(app.values.get(keyPref), "previous-key");
    assert.equal(app.writes(), 0);
  }
  const app = subject(async () => { throw new Error("network secret"); });
  await assert.rejects(app.save("sk-test"), (error) => error.code === "connection" && !error.message.includes("secret"));
  assert.equal(app.values.get(keyPref), "previous-key");
  assert.equal(app.writes(), 0);
});

test("OpenRouter authenticates before reading its public model catalog and switches provider", async () => {
  const calls = [];
  const app = subject(async (url, options) => {
    calls.push(url);
    if (url.endsWith("/key")) {
      assert.equal(options.headers.Authorization, "Bearer sk-or-test");
      return Response.json({ data: { is_management_key: false } });
    }
    assert.equal(url, "https://openrouter.ai/api/v1/images/models");
    assert.equal(options.headers.Authorization, undefined);
    return routerCatalog();
  });
  const result = await app.save("sk-or-test");
  assert.equal(calls.length, 2);
  assert.equal(result.provider, "openrouter");
  assert.equal(result.model, "example/image");
  assert.equal(result.quality, "");
  assert.equal(app.values.get(keyPref), "sk-or-test");
});

test("invalid and management-only OpenRouter keys cannot pass via the public catalog", async () => {
  for (const response of [() => new Response("rejected", { status: 401 }), () => Response.json({ data: { is_management_key: true } })]) {
    let calls = 0;
    const app = subject(async (url) => {
      calls++;
      assert.equal(url, "https://openrouter.ai/api/v1/key");
      return response();
    });
    await assert.rejects(app.save("sk-or-test"));
    assert.equal(calls, 1);
    assert.equal(app.values.get(keyPref), "previous-key");
    assert.equal(app.writes(), 0);
  }
});

test("failed persistence rolls back key and model preferences, including first setup", async () => {
  for (const initial of [{}, { [keyPref]: "previous-key", "imageGeneration.connection": "codex", "imageGeneration.openai": { model: "retired", quality: "high" } }]) {
    const app = subject(async () => catalog(), initial, false);
    await assert.rejects(app.save("sk-test"), /Could not save preferences/);
    assert.deepEqual(Object.fromEntries(app.values), initial);
  }
});

test("validating a new key selects the API connection; a rejected key keeps Codex active", async () => {
  const initial = { "imageGeneration.connection": "codex", [keyPref]: "previous-key" };
  const accepted = subject(async () => catalog(), initial);
  await accepted.save("sk-test");
  assert.equal(accepted.values.get("imageGeneration.connection"), "api");
  const rejected = subject(async () => new Response("invalid", { status: 401 }), initial);
  await assert.rejects(rejected.save("sk-test"));
  assert.deepEqual(Object.fromEntries(rejected.values), initial);
});

test("empty keys, forced-provider mismatch, malformed replies and empty catalogs never save", async () => {
  const app = subject(async () => { throw new Error("must not request"); }, {}, true, { ICON_PROVIDER: "openai" });
  await assert.rejects(app.save(" "), /Enter an API key/);
  await assert.rejects(app.save("sk-or-test"), /configured to use OpenAI/);
  assert.equal(app.writes(), 0);
  for (const response of [() => new Response("invalid JSON"), () => Response.json({ data: [] })]) {
    const app = subject(async () => response());
    await assert.rejects(app.save("sk-test"));
    assert.equal(app.values.get(keyPref), "previous-key");
    assert.equal(app.writes(), 0);
  }
});

const geminiCatalog = () => Response.json({ models: [
  { name: "models/gemini-nano-banana-2.1" },
  { name: "models/gemini-3-pro-image" },
  { name: "models/gemini-3.8-flash" },
] });

test("Gemini validates without generation, saves an explicit provider, and preserves its model choice", async () => {
  const saved = { model: "gemini-3-pro-image", quality: "" };
  const app = subject(async (url, options) => {
    assert.equal(url, "https://generativelanguage.googleapis.com/v1beta/models?pageSize=1000");
    assert.equal(options.method, "GET");
    assert.equal(options.headers["x-goog-api-key"], "gemini-test-key");
    assert.equal(options.body, undefined);
    return geminiCatalog();
  }, { [keyPref]: "sk-existing", "imageGeneration.gemini": saved });
  const result = await app.save(" gemini-test-key ", "gemini");
  assert.equal(result.provider, "gemini");
  assert.equal(result.model, saved.model);
  assert.equal(result.quality, "");
  assert.equal(result.models.length, 2);
  assert.equal(app.provider(), "gemini");
  assert.equal(app.values.get("imageGeneration.apiProvider"), "gemini");
  assert.equal((await app.setConnection("api")).provider, "gemini");
  const restarted = subject(async () => geminiCatalog(), Object.fromEntries(app.values));
  assert.equal(restarted.provider(), "gemini");
  assert.equal((await restarted.readSettings()).model, saved.model);
  assert.equal(restarted.getProvider().constructor.name, "GeminiImageProvider");
});

test("Gemini validation and persistence failures keep the previous key, provider and connection", async () => {
  const initial = {
    [keyPref]: "sk-or-existing", "imageGeneration.apiProvider": "openrouter",
    "imageGeneration.connection": "codex", "imageGeneration.gemini": { model: "retired", quality: "high" },
  };
  for (const [fetch, persist] of [
    [async () => Response.json({ error: { details: [{ reason: "API_KEY_INVALID" }] } }, { status: 400 }), true],
    [async () => Response.json({ models: [{ name: "models/gemini-3.8-flash" }] }), true],
    [async () => geminiCatalog(), false],
  ]) {
    const app = subject(fetch, initial, persist);
    await assert.rejects(app.save("new-gemini-key", "gemini"));
    assert.deepEqual(Object.fromEntries(app.values), initial);
  }
});

test("explicit providers reject unknown choices and switching away from Gemini replaces its routing", async () => {
  const app = subject(async () => catalog(), { [keyPref]: "gemini-test-key", "imageGeneration.apiProvider": "gemini" });
  await assert.rejects(app.save("key", "unknown"), /Choose/);
  assert.equal(app.writes(), 0);
  await app.save("sk-new", "openai");
  assert.equal(app.provider(), "openai");
  assert.equal(app.values.get("imageGeneration.apiProvider"), "openai");
});

test("Gemini key removal keeps its model choice and failed removal restores its key", () => {
  const initial = { [keyPref]: "gemini-test-key", "imageGeneration.apiProvider": "gemini", "imageGeneration.gemini": { model: "gemini-3-pro-image", quality: "" } };
  const app = subject(async () => geminiCatalog(), initial);
  app.remove();
  assert.equal(app.values.has(keyPref), false);
  assert.deepEqual(app.values.get("imageGeneration.gemini"), initial["imageGeneration.gemini"]);
  const failed = subject(async () => geminiCatalog(), initial, false);
  assert.throws(() => failed.remove(), /Could not remove/);
  assert.deepEqual(Object.fromEntries(failed.values), initial);
});

test("Gemini model choices persist independently and reject unsupported or unsaved choices", async () => {
  const initial = {
    [keyPref]: "gemini-test-key", "imageGeneration.apiProvider": "gemini",
    "imageGeneration.gemini": { model: "gemini-nano-banana-2.1", quality: "" },
    "imageGeneration.openai": { model: defaultModel, quality: "high" },
  };
  const app = subject(async () => geminiCatalog(), initial);
  for (const invalid of [{ model: "text-model", quality: "" }, { model: "gemini-3-pro-image", quality: "high" }]) {
    await assert.rejects(app.saveImageSettings("gemini", "gemini-test-key", invalid));
    assert.equal(app.writes(), 0);
  }
  const choice = { model: "gemini-3-pro-image", quality: "" };
  await app.saveImageSettings("gemini", "gemini-test-key", choice);
  assert.deepEqual(app.values.get("imageGeneration.gemini"), choice);
  assert.deepEqual(app.values.get("imageGeneration.openai"), initial["imageGeneration.openai"]);
  const failed = subject(async () => geminiCatalog(), initial, false);
  await assert.rejects(failed.saveImageSettings("gemini", "gemini-test-key", choice), /Could not save/);
  assert.deepEqual(Object.fromEntries(failed.values), initial);
});
