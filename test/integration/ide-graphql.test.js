const { describe, it, beforeEach, afterEach, mock } = require("node:test");
const assert = require("node:assert/strict");
const { isDeepStrictEqual } = require("node:util");
const specDirectory = require("node:path").resolve(__dirname, "../../spec");
const { serverContext } = require("../../spec/helpers/server-context");
const legacyCliManifest = require("../../spec/helpers/legacy-cli");
const fs = require("fs");
const os = require("os");
const path = require("path");
let main = require("../../lib/main");
const { resolveServer: resolveServerWithContext } = require("../../lib/server");
const resolveServer = (configuredPath, rootPath, managedServer = null) =>
  resolveServerWithContext(serverContext({ rootPath, managedServer }), configuredPath);

const FEATURES = ["diagnostics", "autocomplete", "hover", "definition", "symbols"];

const registerAdapter = (overrides = {}) => {
  let adapter;
  const service = {
    registerAdapter(registered) {
      adapter = registered;
      return { dispose() {} };
    },
    getSessions: () => [],
    restart: async () => {},
    ...overrides,
  };
  const disposable = main.consumeIde(service);
  return { adapter, disposable, service };
};

describe("ide-graphql server resolution", () => {
  it("passes the project root and stream transport to a custom executable", async () => {
    const launch = await resolveServer(process.execPath, specDirectory);
    assert.ok(
      ((actual) =>
        actual != null &&
        isDeepStrictEqual(actual.command, process.execPath) &&
        isDeepStrictEqual(actual.args, [
          "server",
          "--method",
          "stream",
          "--configDir",
          specDirectory,
        ]))(launch),
    );
  });

  it("launches the exact bundled CLI through Electron's Node runtime", async () => {
    const launch = await resolveServer("", specDirectory);
    assert.equal(launch.command, process.execPath);
    assert.deepEqual(launch.args, [
      require.resolve("../../lib/start-server"),
      specDirectory,
      require.resolve("graphql-language-service-cli/package.json"),
    ]);
    assert.equal(launch.env.ELECTRON_RUN_AS_NODE, "1");
    assert.equal(require("graphql-language-service-cli/package.json").version, "5.0.0");
    assert.equal(require("graphql").version, "17.1.0");
  });

  it("selects the exact older managed generation through the public server API", async () => {
    const managed = {
      modulePath: legacyCliManifest(),
      version: "4.0.1",
    };
    const launch = await resolveServer("", specDirectory, managed);
    assert.equal(launch.command, process.execPath);
    assert.deepEqual(launch.args, [
      require.resolve("../../lib/start-server"),
      specDirectory,
      managed.modulePath,
    ]);
    assert.equal(launch.version, "4.0.1");
  });

  it("refuses a missing managed CLI instead of running the bundled copy", async () => {
    await assert.rejects(
      resolveServer("", specDirectory, {
        directory: path.join(specDirectory, "missing-managed"),
        modulePath: path.join(specDirectory, "missing-managed", "package.json"),
        version: "9.9.9",
      }),
    );
  });

  it("reports the corrupt managed manifest and retains the parse error", async () => {
    const rootPath = fs.mkdtempSync(path.join(os.tmpdir(), "ide-graphql-manifest-"));
    const modulePath = path.join(rootPath, "package.json");
    try {
      fs.writeFileSync(modulePath, "{");
      await assert.rejects(
        resolveServer("", rootPath, { modulePath, version: "4.0.1" }),
        (error) =>
          error != null &&
          typeof error.message === "string" &&
          error.message.includes(`Cannot read managed GraphQL CLI manifest ${modulePath}`) &&
          error.cause instanceof SyntaxError,
      );
    } finally {
      fs.rmSync(rootPath, { recursive: true, force: true });
    }
  });

  it("cancels validation while the selected managed CLI manifest is still being read", async (t) => {
    const modulePath = legacyCliManifest();
    const controller = new AbortController();
    const reason = new DOMException("GraphQL startup superseded", "AbortError");
    const readStarted = Promise.withResolvers();
    const releaseRead = Promise.withResolvers();
    const readFile = fs.promises.readFile;
    t.mock.method(fs.promises, "readFile", (filename, options) => {
      if (filename !== modulePath) return readFile(filename, options);
      readStarted.resolve(options);
      return releaseRead.promise;
    });
    const context = serverContext({
      rootPath: specDirectory,
      managedServer: { modulePath, version: "4.0.1" },
      signal: controller.signal,
    });
    const outcome = resolveServerWithContext(context, "").catch((error) => error);
    try {
      const options = await Promise.race([
        readStarted.promise,
        outcome.then((result) => {
          throw new Error("GraphQL selection completed before reading the managed manifest", {
            cause: result,
          });
        }),
      ]);
      assert.equal(options?.signal, controller.signal);
      controller.abort(reason);
      const completed = await Promise.race([outcome, new Promise(setImmediate).then(() => null)]);
      assert.equal(completed, reason);
    } finally {
      releaseRead.resolve('{"version":"4.0.1"}');
    }
    assert.equal(await outcome, reason);
  });
});

describe("ide-graphql adapter", () => {
  let adapter;
  let disposable;

  beforeEach(async () => {
    main = (await lumine.packages.activatePackage("ide-graphql")).mainModule;
    ({ adapter, disposable } = registerAdapter());
  });

  afterEach(async () => {
    disposable.dispose();
    await lumine.packages.deactivatePackage("ide-graphql");
  });

  it("registers every file type parsed by the GraphQL service", async () => {
    assert.equal(adapter.id, "ide-graphql");
    assert.equal(adapter.displayName, "GraphQL Language Server");
    assert.deepEqual(adapter.grammarScopes, [
      "source.graphql",
      "source.js",
      "source.js.jsx",
      "source.ts",
      "source.tsx",
      "text.html.vue",
    ]);
    assert.equal(adapter.sessionScope, "project-root");
    assert.deepEqual(adapter.documentSymbolScopes, ["source.graphql"]);
    assert.deepEqual(adapter.settingsKeyPaths, ["ide-graphql"]);
    assert.deepEqual(adapter.restartKeyPaths, ["ide-graphql.serverPath"]);
    const launch = await adapter.resolveServer(serverContext({ rootPath: specDirectory }));
    assert.equal(launch.cwd, specDirectory);
    assert.equal(launch.transport, "stdio");
    assert.ok(launch.args.includes(specDirectory));
  });

  it("starts from embedded sources only when a project config is discoverable", async () => {
    const directory = await fs.promises.mkdtemp(path.join(os.tmpdir(), "ide-graphql-discovery-"));
    const rootPath = path.join(directory, "workspace");
    const host = { getGrammar: () => ({ scopeName: "source.ts" }) };
    const graphql = { getGrammar: () => ({ scopeName: "source.graphql" }) };
    const shouldStart = (editor = host) => adapter.shouldStartForEditor(editor, { rootPath });
    try {
      await fs.promises.mkdir(rootPath);
      assert.equal(await shouldStart(), false);
      assert.equal(await shouldStart(graphql), true);
      const manifest = path.join(directory, "package.json");
      await fs.promises.writeFile(manifest, '{"name":"fixture"}');
      assert.equal(await shouldStart(), false);
      await fs.promises.writeFile(manifest, '{"graphql":{"schema":"schema.graphql"}}');
      assert.equal(await shouldStart(), true);
      await fs.promises.unlink(manifest);
      await fs.promises.writeFile(path.join(rootPath, ".graphqlconfig.json"), "{}");
      assert.equal(await shouldStart(), true);
      lumine.config.set("ide-graphql.config.legacy", false);
      assert.equal(await shouldStart(), false);
      await fs.promises.writeFile(path.join(rootPath, "graphql.config.ts"), "throw new Error()");
      assert.equal(await shouldStart(), true);
      await fs.promises.unlink(path.join(rootPath, "graphql.config.ts"));
      await fs.promises.writeFile(
        path.join(rootPath, "package.json"),
        '{"cosmiconfig":{"searchPlaces":["custom.yml"]}}',
      );
      assert.equal(await shouldStart(), true);
    } finally {
      lumine.config.unset("ide-graphql.config.legacy");
      await fs.promises.rm(directory, { recursive: true, force: true });
    }
  });

  it("honors explicit server and GraphQL config settings for host files", async () => {
    const host = { getGrammar: () => ({ scopeName: "text.html.vue" }) };
    const rootPath = path.join(os.tmpdir(), "no-graphql-config");
    for (const [key, value] of [
      ["serverPath", "custom-server"],
      ["config.filePath", "nested/custom.yaml"],
      ["config.configName", "platform"],
    ]) {
      lumine.config.set(`ide-graphql.${key}`, value);
      try {
        assert.equal(await adapter.shouldStartForEditor(host, { rootPath }), true);
      } finally {
        lumine.config.unset(`ide-graphql.${key}`);
      }
    }
  });

  it("keeps both native namespaces in the canonical settings tree", () => {
    lumine.config.set("ide-graphql.config.filePath", "graphql.config.json");
    lumine.config.set("ide-graphql.languageService.debug", true);
    const all = adapter.getSettings();
    assert.equal(all["graphql-config"].load.filepath, "graphql.config.json");
    assert.equal(all["vscode-graphql"].debug, true);
    assert.equal(adapter.getWorkspaceConfiguration, undefined);
  });

  it("refuses the server's unsafe multi-root adoption claim", () => {
    const transformed = adapter.transformServerCapabilities({
      hoverProvider: true,
      workspace: { workspaceFolders: { supported: true, changeNotifications: true } },
    });
    assert.equal(transformed.hoverProvider, true);
    assert.deepEqual(transformed.workspace.workspaceFolders, {
      supported: false,
      changeNotifications: false,
    });
  });

  it("maps GraphQL config discovery without replacing empty values", () => {
    lumine.config.set("ide-graphql.config.filePath", "config/project.json");
    lumine.config.set("ide-graphql.config.configName", "platform");
    lumine.config.set("ide-graphql.config.legacy", false);
    lumine.config.set("ide-graphql.config.dotEnvPath", ".env.local");
    const config = adapter.getSettings()["graphql-config"];
    assert.deepEqual(config, {
      load: {
        rootDir: "",
        filepath: "config/project.json",
        configName: "platform",
        legacy: false,
      },
      dotEnvPath: ".env.local",
    });
    lumine.config.set("ide-graphql.config.filePath", "");
    lumine.config.set("ide-graphql.config.dotEnvPath", "");
    assert.equal(config.load.filepath, "config/project.json");
    assert.equal(adapter.getSettings()["graphql-config"].load.filepath, undefined);
    assert.equal(adapter.getSettings()["graphql-config"].dotEnvPath, undefined);
  });

  it("maps all three schema lookup cache modes", () => {
    const read = () => adapter.getSettings()["vscode-graphql"].cacheSchemaFileForLookup;
    assert.equal(read(), undefined);
    lumine.config.set("ide-graphql.languageService.cacheSchemaFileForLookup", "enabled");
    assert.equal(read(), true);
    lumine.config.set("ide-graphql.languageService.cacheSchemaFileForLookup", "disabled");
    assert.equal(read(), false);
  });

  it("maps cache lifetime and debug logging", () => {
    lumine.config.set("ide-graphql.languageService.schemaCacheTTL", 250);
    lumine.config.set("ide-graphql.languageService.debug", true);
    assert.deepEqual(adapter.getSettings()["vscode-graphql"], {
      cacheSchemaFileForLookup: undefined,
      schemaCacheTTL: 250,
      debug: true,
    });
  });
});

describe("ide-graphql feature contracts", () => {
  const definitions = require("../../package.json").configSchema.features.properties;

  beforeEach(async () => {
    await lumine.packages.activatePackage("ide-graphql");
  });

  afterEach(async () => {
    for (const feature of FEATURES) lumine.config.unset(`ide-graphql.features.${feature}`);
    await lumine.packages.deactivatePackage("ide-graphql");
  });

  for (const feature of FEATURES) {
    it(`exposes ${feature} as an independent enabled-by-default switch`, () => {
      assert.equal(definitions[feature].type, "boolean");
      assert.equal(definitions[feature].default, true);
      const keyPath = `ide-graphql.features.${feature}`;
      assert.equal(lumine.config.get(keyPath), true);
      lumine.config.set(keyPath, false);
      assert.equal(lumine.config.get(keyPath), false);
    });
  }
});

describe("ide-graphql package assets", () => {
  const root = path.join(specDirectory, "..");
  const read = (relativePath) => fs.readFileSync(path.join(root, relativePath), "utf8");
  const pkg = require("../../package.json");
  const readme = read("README.md");

  it("uses one canonical short description", () => {
    assert.deepEqual(readme.split(/\r?\n/).slice(0, 3), ["# ide-graphql", "", pkg.description]);
    assert.equal(pkg.description, "GraphQL language-server adapter.");
    assert.ok(pkg.description.length < 80);
  });

  it("publishes under lumine-code with an MIT license", () => {
    assert.equal(pkg.author, "lumine-code");
    assert.equal(pkg.repository, "https://github.com/lumine-code/ide-graphql");
    assert.equal(pkg.bugs.url, "https://github.com/lumine-code/ide-graphql/issues");
    assert.ok(read("LICENSE").includes("Copyright (c) 2026 lumine-code"));
  });

  it("pins both runtime dependencies exactly", () => {
    assert.deepEqual(pkg.dependencies, {
      graphql: "17.1.0",
      "graphql-language-service-cli": "5.0.0",
    });
    for (const version of Object.values(pkg.dependencies))
      assert.match(version, /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/);
  });

  it("declares every setting read by the adapter", () => {
    const lookup = (keyPath) =>
      keyPath
        .split(".")
        .reduce(
          (schema, key) => (schema === pkg.configSchema ? schema : schema?.properties)?.[key],
          pkg.configSchema,
        );
    const used = [...read("lib/main.js").matchAll(/setting\("([A-Za-z.]+)"\)/g)].map(
      (match) => match[1],
    );
    for (const keyPath of new Set(used))
      assert.equal(`${keyPath}: ${Boolean(lookup(keyPath))}`, `${keyPath}: true`);
  });

  it("has no legacy editor imports or branding", () => {
    for (const file of ["README.md", "package.json", "lib/main.js"])
      assert.doesNotMatch(read(file), /require\(["']atom["']\)|\bPulsar\b|atom-ide/);
  });
});

describe("ide-graphql shared server resolution", () => {
  it("uses the configured server without reading an invalid managed installation", async () => {
    const getManagedServer = mock.fn(() => {
      throw new Error("The managed installation is corrupt.");
    });
    const context = serverContext({ rootPath: specDirectory, getManagedServer });
    const { resolveServer: resolveWithContext } = require("../../lib/server");
    const launch = await resolveWithContext(context, process.execPath);
    assert.equal(launch.command, process.execPath);
    assert.equal(launch.version, undefined);
    assert.equal(getManagedServer.mock.callCount(), 0);
  });

  it("reports an invalid managed installation before considering the bundled server", async () => {
    const getManagedServer = mock.fn(() => {
      throw new Error("The managed installation is corrupt.");
    });
    const context = serverContext({ rootPath: specDirectory, getManagedServer });
    const { resolveServer: resolveWithContext } = require("../../lib/server");
    await assert.rejects(resolveWithContext(context, ""), {
      message: "The managed installation is corrupt.",
    });
    assert.deepEqual(
      getManagedServer.mock.calls.map((call) => call.arguments),
      [[]],
    );
  });

  it("preserves an unavailable selection as null", async () => {
    const { resolveServer: resolveWithContext } = require("../../lib/server");
    const resolver = { select: mock.fn(async () => null) };
    assert.equal(await resolveWithContext({ rootPath: specDirectory, resolver }, ""), null);
  });
});
