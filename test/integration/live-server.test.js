const { beforeEach, afterEach, it, describe } = require("node:test");
const assert = require("node:assert/strict");
const specDirectory = require("node:path").resolve(__dirname, "../../spec");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { fileURLToPath } = require("url");
const { buildSchema, introspectionFromSchema } = require("graphql");
const legacyCliManifest = require("../../spec/helpers/legacy-cli");
let main = require("../../lib/main");
const {
  LiveLspClient,
  fileUri,
  position,
  positionParams,
  replaceOnce,
} = require("../../spec/helpers/live-lsp-client");

const registerAdapter = () => {
  let adapter;
  const disposable = main.consumeIde({
    registerAdapter(registered) {
      adapter = registered;
      return { dispose() {} };
    },
    getSessions: () => [],
    restart: async () => {},
  });
  return { adapter, disposable };
};

function waitForQueryDiagnostic(client, rootPath, label) {
  const filePath = path.join(rootPath, "query.graphql");
  const uri = fileUri(filePath);
  client.open(uri, "graphql", fs.readFileSync(filePath, "utf8"));
  return client.waitFor(
    () =>
      client
        .messages("textDocument/publishDiagnostics")
        .some(
          ({ params }) =>
            params.uri === uri &&
            params.diagnostics.some(({ message }) => message.includes("unknownField")),
        ),
    label,
  );
}

function liveServerSpecs(selectAdapter = (adapter) => adapter) {
  let adapter, client, disposable, rootPath;

  beforeEach(
    async () => {
      main = (await lumine.packages.activatePackage("ide-graphql")).mainModule;
      ({ adapter, disposable } = registerAdapter());
      rootPath = fs.mkdtempSync(path.join(os.tmpdir(), "ide-graphql-live-"));
      fs.cpSync(path.join(specDirectory, "fixtures", "drive"), rootPath, {
        recursive: true,
      });
      client = new LiveLspClient(selectAdapter(adapter), rootPath);
    },
    { timeout: 45000 },
  );

  afterEach(
    async () => {
      await client?.stop();
      disposable.dispose();
      await fs.promises.rm(rootPath, {
        recursive: true,
        force: true,
        maxRetries: 10,
        retryDelay: 100,
      });
      await lumine.packages.deactivatePackage("ide-graphql");
    },
    { timeout: 45000 },
  );

  it(
    "advertises every protocol feature and requests both settings sections",
    { timeout: 45000 },
    async () => {
      const { capabilities } = await client.start();
      assert.equal(capabilities.textDocumentSync, 1);
      assert.deepEqual(capabilities.completionProvider, {
        resolveProvider: true,
        triggerCharacters: [" ", ":", "$", "(", "@", "\n"],
      });
      assert.equal(capabilities.hoverProvider, true);
      assert.equal(capabilities.definitionProvider, true);
      assert.equal(capabilities.documentSymbolProvider, true);
      assert.equal(capabilities.workspaceSymbolProvider, true);
      assert.deepEqual(capabilities.workspace.workspaceFolders, {
        supported: true,
        changeNotifications: true,
      });
      assert.ok(
        ["graphql-config", "vscode-graphql"].every((expected) =>
          client.configurationRequests.map(({ section }) => section).includes(expected),
        ),
      );
    },
  );

  it(
    "exercises diagnostics, completion, resolve, hover, definitions and symbols",
    { timeout: 45000 },
    async () => {
      await client.start();
      const filePath = path.join(rootPath, "query.graphql");
      const source = fs.readFileSync(filePath, "utf8");
      const uri = fileUri(filePath);
      client.open(uri, "graphql", source);

      const diagnostics = await client.waitFor(
        () =>
          client
            .messages("textDocument/publishDiagnostics")
            .find(
              ({ params }) =>
                params.uri === uri &&
                params.diagnostics.some(({ message }) => message.includes("unknownField")),
            )?.params.diagnostics,
        "unknown GraphQL field diagnostic",
      );
      assert.equal(diagnostics.length, 1);
      assert.equal(diagnostics[0].severity, 1);
      assert.deepEqual(diagnostics[0].range.start, position(4, 4));

      const completion = await client.request("textDocument/completion", {
        textDocument: { uri },
        position: position(4, 4),
        context: { triggerKind: 1 },
      });
      assert.equal(completion.isIncomplete, false);
      assert.ok(
        ["id", "name", "friends"].every((expected) =>
          completion.items.map(({ label }) => label).includes(expected),
        ),
      );
      const name = completion.items.find(({ label }) => label === "name");
      assert.deepEqual(await client.request("completionItem/resolve", name), name);

      const hover = await client.request("textDocument/hover", positionParams(uri, 1, 3));
      assert.ok(JSON.stringify(hover.contents).includes("Find a person by ID"));
      assert.ok(JSON.stringify(hover.contents).includes("Query.person: Person"));

      const definition = await client.request("textDocument/definition", positionParams(uri, 1, 3));
      assert.ok(definition.length > 0);
      assert.equal(
        fileURLToPath(definition[0].uri).toLowerCase(),
        path.join(rootPath, "schema.graphql").toLowerCase(),
      );
      assert.equal(definition[0].range.start.line, 10);

      const documentSymbols = await client.request("textDocument/documentSymbol", {
        textDocument: { uri },
      });
      assert.ok(
        ["PersonCard", "PersonName"].every((expected) =>
          documentSymbols.map(({ name }) => name).includes(expected),
        ),
      );
      const workspaceSymbols = await client.request("workspace/symbol", {
        query: "Person",
      });
      assert.ok(
        ["PersonCard", "PersonName", "Person"].every((expected) =>
          workspaceSymbols.map(({ name }) => name).includes(expected),
        ),
      );
    },
  );

  it(
    "revalidates full-sync changes and saves before releasing a document",
    { timeout: 45000 },
    async () => {
      await client.start();
      const filePath = path.join(rootPath, "query.graphql");
      const source = fs.readFileSync(filePath, "utf8");
      const uri = fileUri(filePath);
      client.open(uri, "graphql", source);
      await client.waitFor(
        () =>
          client
            .messages("textDocument/publishDiagnostics")
            .some(({ params }) => params.uri === uri && params.diagnostics.length === 1),
        "initial diagnostics",
      );

      const fixed = replaceOnce(source, "    unknownField\n");
      client.change(uri, fixed, 2);
      await client.waitFor(
        () =>
          client
            .messages("textDocument/publishDiagnostics")
            .some(({ params }) => params.uri === uri && params.diagnostics.length === 0),
        "cleared diagnostics",
      );

      const broken = `${fixed}\nquery Broken {`;
      client.change(uri, broken, 3);
      const syntax = await client.waitFor(
        () =>
          client
            .messages("textDocument/publishDiagnostics")
            .find(
              ({ params }) =>
                params.uri === uri &&
                params.diagnostics.some(({ message }) => message.includes("Expected Name")),
            )?.params.diagnostics,
        "syntax diagnostics",
      );
      assert.equal(
        syntax.some(({ source: value }) => value === "GraphQL: Syntax"),
        true,
      );

      client.change(uri, fixed, 4);
      fs.writeFileSync(filePath, fixed);
      client.save(uri);
      await client.waitFor(
        () =>
          client.messages("textDocument/publishDiagnostics").slice(-1)[0]?.params.diagnostics
            .length === 0,
        "saved clean document",
      );
      client.closeDocument(uri);
    },
  );

  it(
    "parses GraphQL template literals inside JavaScript, JSX, TypeScript, TSX, and Vue",
    { timeout: 45000 },
    async () => {
      await client.start();
      const modes = [
        ["embedded.js", "javascript"],
        ["embedded.jsx", "javascriptreact"],
        ["embedded.ts", "typescript"],
        ["embedded.tsx", "typescriptreact"],
        ["embedded.vue", "vue"],
      ];
      for (const [name, languageId] of modes) {
        const filePath = path.join(rootPath, name);
        const source = fs.readFileSync(filePath, "utf8");
        const uri = fileUri(filePath);
        client.open(uri, languageId, source);
        const diagnostics = await client.waitFor(
          () =>
            client
              .messages("textDocument/publishDiagnostics")
              .find(
                ({ params }) =>
                  params.uri === uri &&
                  params.diagnostics.some(({ message }) =>
                    message.includes("unknownEmbeddedField"),
                  ),
              )?.params.diagnostics,
          `${name} GraphQL diagnostics`,
        );
        const diagnostic = diagnostics.find(({ message }) =>
          message.includes("unknownEmbeddedField"),
        );
        const completion = await client.request("textDocument/completion", {
          textDocument: { uri },
          position: diagnostic.range.start,
          context: { triggerKind: 1 },
        });
        assert.ok(completion.items.map(({ label }) => label).includes("friends"));
        const symbols = await client.request("textDocument/documentSymbol", {
          textDocument: { uri },
        });
        assert.ok(symbols.map(({ name }) => name).includes("EmbeddedPerson"));
        client.closeDocument(uri);
      }
    },
  );

  it("loads an explicitly configured GraphQL config file", { timeout: 45000 }, async () => {
    const discovered = path.join(rootPath, ".graphqlrc.json");
    const explicit = path.join(rootPath, "project.graphql.json");
    fs.renameSync(discovered, explicit);
    lumine.config.set("ide-graphql.config.filePath", explicit);
    await client.start();
    const filePath = path.join(rootPath, "query.graphql");
    const source = fs.readFileSync(filePath, "utf8");
    const uri = fileUri(filePath);
    client.open(uri, "graphql", source);
    const diagnostics = await client.waitFor(
      () =>
        client
          .messages("textDocument/publishDiagnostics")
          .find(({ params }) => params.uri === uri && params.diagnostics.length)?.params
          .diagnostics,
      "explicit GraphQL config diagnostics",
    );
    assert.ok(
      diagnostics
        .map(({ message }) => message)
        .join("\n")
        .includes("unknownField"),
    );
  });

  for (const [filename, schemaContents] of [
    ["schema.json", (sdl) => JSON.stringify(introspectionFromSchema(buildSchema(sdl)))],
    ["schema.ts", (sdl) => `export const schema = /* GraphQL */ \`\n${sdl}\`;\n`],
  ]) {
    it(
      `validates operations against the schema loaded from ${filename}`,
      { timeout: 45000 },
      async () => {
        const configPath = path.join(rootPath, ".graphqlrc.json");
        const config = JSON.parse(fs.readFileSync(configPath, "utf8"));
        const sdl = fs.readFileSync(path.join(rootPath, config.schema), "utf8");
        fs.writeFileSync(path.join(rootPath, filename), schemaContents(sdl));
        config.schema = filename;
        fs.writeFileSync(configPath, JSON.stringify(config));

        await client.start();
        await waitForQueryDiagnostic(client, rootPath, `schema validation using ${filename}`);
      },
    );
  }

  it(
    "reloads changed workspace configuration through the nonstandard section split",
    { timeout: 45000 },
    async () => {
      await client.start();
      const previousRequests = client.configurationRequests.length;
      lumine.config.set("ide-graphql.languageService.debug", true);
      client.notify("workspace/didChangeConfiguration", {
        settings: adapter.getSettings(),
      });
      await client.waitFor(
        () => client.configurationRequests.length >= previousRequests + 2,
        "GraphQL configuration reload",
      );
      const latest = client.configurationRequests
        .slice(previousRequests)
        .map(({ section }) => section);
      assert.ok(
        ["graphql-config", "vscode-graphql"].every((expected) => latest.includes(expected)),
      );
      assert.equal(adapter.getSettings()["vscode-graphql"].debug, true);
    },
  );
}

describe("ide-graphql bundled server", () => liveServerSpecs());

describe("ide-graphql managed CLI 4", () => {
  liveServerSpecs((adapter) => {
    const modulePath = legacyCliManifest();
    const { version } = JSON.parse(fs.readFileSync(modulePath, "utf8"));
    assert.equal(version, "4.0.1");
    const managedServer = { modulePath, version };
    return {
      ...adapter,
      async resolveServer(context) {
        const launch = await adapter.resolveServer({
          ...context,
          getManagedServer: () => managedServer,
        });
        assert.ok(launch.args.includes(modulePath));
        assert.equal(launch.version, "4.0.1");
        return launch;
      },
    };
  });
});
