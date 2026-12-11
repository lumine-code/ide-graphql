const { serverContext } = require("./helpers/server-context");
const fs = require("fs");
const os = require("os");
const path = require("path");
let main = require("../lib/main");
const { resolveServer: resolveServerWithContext } = require("../lib/server");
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
    const launch = await resolveServer(process.execPath, __dirname);
    expect(launch).toEqual(
      jasmine.objectContaining({
        command: process.execPath,
        args: ["server", "--method", "stream", "--configDir", __dirname],
      }),
    );
  });

  it("launches the exact bundled CLI through Electron's Node runtime", async () => {
    const launch = await resolveServer("", __dirname);
    expect(launch.command).toBe(process.execPath);
    expect(launch.args).toEqual([
      require.resolve("../lib/start-server"),
      __dirname,
      require.resolve("graphql-language-service-cli/package.json"),
    ]);
    expect(launch.env.ELECTRON_RUN_AS_NODE).toBe("1");
    expect(require("graphql-language-service-cli/package.json").version).toBe("4.0.1");
    expect(require("graphql").version).toBe("17.1.0");
  });

  it("starts the exact managed generation through the public server API", async () => {
    const directory = path.resolve(__dirname, "..");
    const managed = {
      directory,
      modulePath: path.join(
        directory,
        "node_modules",
        "graphql-language-service-cli",
        "package.json",
      ),
      version: "4.0.1",
    };
    const launch = await resolveServer("", __dirname, managed);
    expect(launch.command).toBe(process.execPath);
    expect(launch.args).toEqual([
      require.resolve("../lib/start-server"),
      __dirname,
      managed.modulePath,
    ]);
    expect(launch.version).toBe("4.0.1");
  });

  it("refuses a missing managed CLI instead of running the bundled copy", async () => {
    await expectAsync(
      resolveServer("", __dirname, {
        directory: path.join(__dirname, "missing-managed"),
        modulePath: path.join(__dirname, "missing-managed", "package.json"),
        version: "9.9.9",
      }),
    ).toBeRejected();
  });

  it("reports the corrupt managed manifest and retains the parse error", async () => {
    const rootPath = fs.mkdtempSync(path.join(os.tmpdir(), "ide-graphql-manifest-"));
    const modulePath = path.join(rootPath, "package.json");
    try {
      fs.writeFileSync(modulePath, "{");
      await expectAsync(
        resolveServer("", rootPath, { modulePath, version: "4.0.1" }),
      ).toBeRejectedWith(
        jasmine.objectContaining({
          message: jasmine.stringContaining(
            `Cannot read managed GraphQL CLI manifest ${modulePath}`,
          ),
          cause: jasmine.any(SyntaxError),
        }),
      );
    } finally {
      fs.rmSync(rootPath, { recursive: true, force: true });
    }
  });

  it("cancels validation while the selected managed CLI manifest is still being read", async () => {
    jasmine.useRealClock();
    const modulePath = require.resolve("graphql-language-service-cli/package.json");
    const controller = new AbortController();
    const reason = new DOMException("GraphQL startup superseded", "AbortError");
    const readStarted = Promise.withResolvers();
    const releaseRead = Promise.withResolvers();
    const readFile = fs.promises.readFile;
    spyOn(fs.promises, "readFile").and.callFake((filename, options) => {
      if (filename !== modulePath) return readFile(filename, options);
      readStarted.resolve(options);
      return releaseRead.promise;
    });
    const context = serverContext({
      rootPath: __dirname,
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
      expect(options?.signal).toBe(controller.signal);
      controller.abort(reason);
      const completed = await Promise.race([outcome, new Promise(setImmediate).then(() => null)]);
      expect(completed).toBe(reason);
    } finally {
      releaseRead.resolve('{"version":"4.0.1"}');
    }
    expect(await outcome).toBe(reason);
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
    expect(adapter.id).toBe("ide-graphql");
    expect(adapter.displayName).toBe("GraphQL Language Server");
    expect(adapter.grammarScopes).toEqual([
      "source.graphql",
      "source.js",
      "source.js.jsx",
      "source.ts",
      "source.tsx",
      "text.html.vue",
    ]);
    expect(adapter.sessionScope).toBe("project-root");
    expect(adapter.documentSymbolScopes).toEqual(["source.graphql"]);
    expect(adapter.settingsKeyPaths).toEqual(["ide-graphql"]);
    expect(adapter.restartKeyPaths).toEqual(["ide-graphql.serverPath"]);
    const launch = await adapter.resolveServer(serverContext({ rootPath: __dirname }));
    expect(launch.cwd).toBe(__dirname);
    expect(launch.transport).toBe("stdio");
    expect(launch.args).toContain(__dirname);
  });

  it("starts from embedded sources only when a project config is discoverable", async () => {
    const directory = await fs.promises.mkdtemp(path.join(os.tmpdir(), "ide-graphql-discovery-"));
    const rootPath = path.join(directory, "workspace");
    const host = { getGrammar: () => ({ scopeName: "source.ts" }) };
    const graphql = { getGrammar: () => ({ scopeName: "source.graphql" }) };
    const shouldStart = (editor = host) => adapter.shouldStartForEditor(editor, { rootPath });
    try {
      await fs.promises.mkdir(rootPath);
      expect(await shouldStart()).toBeFalse();
      expect(await shouldStart(graphql)).toBeTrue();
      const manifest = path.join(directory, "package.json");
      await fs.promises.writeFile(manifest, '{"name":"fixture"}');
      expect(await shouldStart()).toBeFalse();
      await fs.promises.writeFile(manifest, '{"graphql":{"schema":"schema.graphql"}}');
      expect(await shouldStart()).toBeTrue();
      await fs.promises.unlink(manifest);
      await fs.promises.writeFile(path.join(rootPath, ".graphqlconfig.json"), "{}");
      expect(await shouldStart()).toBeTrue();
      lumine.config.set("ide-graphql.config.legacy", false);
      expect(await shouldStart()).toBeFalse();
      await fs.promises.writeFile(path.join(rootPath, "graphql.config.ts"), "throw new Error()");
      expect(await shouldStart()).toBeTrue();
      await fs.promises.unlink(path.join(rootPath, "graphql.config.ts"));
      await fs.promises.writeFile(
        path.join(rootPath, "package.json"),
        '{"cosmiconfig":{"searchPlaces":["custom.yml"]}}',
      );
      expect(await shouldStart()).toBeTrue();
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
        expect(await adapter.shouldStartForEditor(host, { rootPath })).toBeTrue();
      } finally {
        lumine.config.unset(`ide-graphql.${key}`);
      }
    }
  });

  it("keeps both native namespaces in the canonical settings tree", () => {
    lumine.config.set("ide-graphql.config.filePath", "graphql.config.json");
    lumine.config.set("ide-graphql.languageService.debug", true);
    const all = adapter.getSettings();
    expect(all["graphql-config"].load.filepath).toBe("graphql.config.json");
    expect(all["vscode-graphql"].debug).toBe(true);
    expect(adapter.getWorkspaceConfiguration).toBeUndefined();
  });

  it("refuses the server's unsafe multi-root adoption claim", () => {
    const transformed = adapter.transformServerCapabilities({
      hoverProvider: true,
      workspace: { workspaceFolders: { supported: true, changeNotifications: true } },
    });
    expect(transformed.hoverProvider).toBe(true);
    expect(transformed.workspace.workspaceFolders).toEqual({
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
    expect(config).toEqual({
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
    expect(config.load.filepath).toBe("config/project.json");
    expect(adapter.getSettings()["graphql-config"].load.filepath).toBeUndefined();
    expect(adapter.getSettings()["graphql-config"].dotEnvPath).toBeUndefined();
  });

  it("maps all three schema lookup cache modes", () => {
    const read = () => adapter.getSettings()["vscode-graphql"].cacheSchemaFileForLookup;
    expect(read()).toBeUndefined();
    lumine.config.set("ide-graphql.languageService.cacheSchemaFileForLookup", "enabled");
    expect(read()).toBe(true);
    lumine.config.set("ide-graphql.languageService.cacheSchemaFileForLookup", "disabled");
    expect(read()).toBe(false);
  });

  it("maps cache lifetime and debug logging", () => {
    lumine.config.set("ide-graphql.languageService.schemaCacheTTL", 250);
    lumine.config.set("ide-graphql.languageService.debug", true);
    expect(adapter.getSettings()["vscode-graphql"]).toEqual({
      cacheSchemaFileForLookup: undefined,
      schemaCacheTTL: 250,
      debug: true,
    });
  });
});

describe("ide-graphql feature contracts", () => {
  const definitions = require("../package.json").configSchema.features.properties;

  beforeEach(async () => {
    await lumine.packages.activatePackage("ide-graphql");
  });

  afterEach(async () => {
    for (const feature of FEATURES) lumine.config.unset(`ide-graphql.features.${feature}`);
    await lumine.packages.deactivatePackage("ide-graphql");
  });

  for (const feature of FEATURES) {
    it(`exposes ${feature} as an independent enabled-by-default switch`, () => {
      expect(definitions[feature].type).toBe("boolean");
      expect(definitions[feature].default).toBe(true);
      const keyPath = `ide-graphql.features.${feature}`;
      expect(lumine.config.get(keyPath)).toBe(true);
      lumine.config.set(keyPath, false);
      expect(lumine.config.get(keyPath)).toBe(false);
    });
  }
});

describe("ide-graphql package assets", () => {
  const root = path.join(__dirname, "..");
  const read = (relativePath) => fs.readFileSync(path.join(root, relativePath), "utf8");
  const pkg = require("../package.json");
  const readme = read("README.md");

  it("uses one canonical short description", () => {
    expect(readme.split(/\r?\n/).slice(0, 3)).toEqual(["# ide-graphql", "", pkg.description]);
    expect(pkg.description).toBe("GraphQL language-server adapter.");
    expect(pkg.description.length).toBeLessThan(80);
  });

  it("publishes under lumine-code with an MIT license", () => {
    expect(pkg.author).toBe("lumine-code");
    expect(pkg.repository).toBe("https://github.com/lumine-code/ide-graphql");
    expect(pkg.bugs.url).toBe("https://github.com/lumine-code/ide-graphql/issues");
    expect(read("LICENSE")).toContain("Copyright (c) 2026 lumine-code");
  });

  it("pins both runtime dependencies exactly", () => {
    expect(pkg.dependencies).toEqual({
      graphql: "17.1.0",
      "graphql-language-service-cli": "4.0.1",
    });
    for (const version of Object.values(pkg.dependencies))
      expect(version).toMatch(/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/);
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
      expect(`${keyPath}: ${Boolean(lookup(keyPath))}`).toBe(`${keyPath}: true`);
  });

  it("has no legacy editor imports or branding", () => {
    for (const file of ["README.md", "package.json", "lib/main.js"])
      expect(read(file)).not.toMatch(/require\(["']atom["']\)|\bPulsar\b|atom-ide/);
  });
});

describe("ide-graphql shared server resolution", () => {
  it("uses the configured server without reading an invalid managed installation", async () => {
    const getManagedServer = jasmine
      .createSpy("getManagedServer")
      .and.throwError("The managed installation is corrupt.");
    const context = serverContext({ rootPath: __dirname, getManagedServer });
    const { resolveServer: resolveWithContext } = require("../lib/server");
    const launch = await resolveWithContext(context, process.execPath);
    expect(launch.command).toBe(process.execPath);
    expect(launch.version).toBeUndefined();
    expect(getManagedServer).not.toHaveBeenCalled();
  });

  it("reports an invalid managed installation before considering the bundled server", async () => {
    const getManagedServer = jasmine
      .createSpy("getManagedServer")
      .and.throwError("The managed installation is corrupt.");
    const context = serverContext({ rootPath: __dirname, getManagedServer });
    const { resolveServer: resolveWithContext } = require("../lib/server");
    await expectAsync(resolveWithContext(context, "")).toBeRejectedWithError(
      "The managed installation is corrupt.",
    );
    expect(getManagedServer).toHaveBeenCalledOnceWith();
  });

  it("preserves an unavailable selection as null", async () => {
    const { resolveServer: resolveWithContext } = require("../lib/server");
    const resolver = { select: jasmine.createSpy("select").and.resolveTo(null) };
    expect(await resolveWithContext({ rootPath: __dirname, resolver }, "")).toBeNull();
  });
});
